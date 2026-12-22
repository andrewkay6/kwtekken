"""Rebuild a timed highlights library from clean 1080p60 game footage."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-filter_threads", "2",
                    *map(str, args)], check=True)


def probe(path):
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_streams", "-of", "json", path
    ]))["streams"]


def encode(clip, match, options, destination):
    # TVH offsets refer to the start of the exported match, not the whole VOD.
    start = match["start"] + clip["startSeconds"] + options.offset
    duration = clip["durationSeconds"]
    if not (0 < duration <= 15 and start >= 0 and start + duration <= match["end"]):
        raise ValueError(f"Invalid window for {clip['id']}")
    frames = round(duration * 60)
    movie = destination / (clip["id"] + ".mp4")
    poster = movie.with_suffix(".webp")
    # Preserve the already synchronized game audio, never the old video.
    previous = (options.library / clip["mp4"]).resolve()
    if not previous.is_relative_to(options.library.resolve()):
        raise ValueError("Clip outside input library")
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        raw = Path(temp) / "frames.yuv"
        ffmpeg("-ss", start, "-threads", 4, "-i", options.master, "-an",
               "-vf", "crop=1440:810:240:134,scale=1280:720:flags=lanczos,format=yuv420p",
               "-frames:v", frames, "-f", "rawvideo", raw)
        if raw.stat().st_size != frames * 1280 * 720 * 3 // 2:
            raise ValueError("Incomplete source window")
        for number in (1, 2):
            ffmpeg("-f", "rawvideo", "-pixel_format", "yuv420p", "-video_size", "1280x720",
                   "-framerate", 60, "-i", raw, "-i", previous, "-map", "0:v", "-map", "1:a:0",
                   "-map_metadata", -1, "-c:v", "libx264", "-threads", 4, "-preset", "fast",
                   "-b:v", "6000k", "-maxrate", "12000k", "-bufsize", "12000k", "-g", 180,
                   "-pass", number, "-passlogfile", Path(temp) / "stats", "-c:a", "copy",
                   "-movflags", "+faststart", *(["-f", "null", "-"] if number == 1 else [movie]))
        ffmpeg("-ss", min(1.8, duration / 2), "-i", movie, "-frames:v", 1, "-quality", 85, poster)
    video, audio = probe(movie)
    if not (video["codec_name"] == "h264" and video["avg_frame_rate"] == "60/1"
            and (video["width"], video["height"]) == (1280, 720)
            and int(video["nb_frames"]) == frames and 5000000 <= int(video["bit_rate"]) <= 7000000
            and audio["codec_name"] == "aac" and abs(float(audio["duration"]) - duration) < 0.05):
        raise ValueError(f"Unexpected output streams for {movie}")
    clip.update(mp4=str(movie.relative_to(options.out)), poster=str(poster.relative_to(options.out)),
                bytes=movie.stat().st_size)
    print(clip["id"], start, video["bit_rate"], clip["bytes"], flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("master", "library", "matches", "out"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--offset", type=float, default=0, help="Seconds from TVH to clean master")
    parser.add_argument("--frame-offsets", type=Path, help="Optional JSON map of clip IDs to signed 60 fps frame adjustments")
    options = parser.parse_args()
    if not re.fullmatch("[a-z0-9][a-z0-9-]*", options.version) or options.out.exists():
        parser.error("Use a fresh output directory and a lowercase version slug")
    source = next(s for s in probe(options.master) if s["codec_type"] == "video")
    if (source["width"], source["height"], source["r_frame_rate"]) != (1920, 1080, "60/1"):
        parser.error("Expected a clean 1920x1080 60 fps master")
    manifest = json.loads((options.library / "highlights.json").read_text())
    offsets = json.loads(options.frame_offsets.read_text()) if options.frame_offsets else {}
    ids = {clip["id"] for clip in manifest["clips"]}
    if not isinstance(offsets, dict) or offsets.keys() - ids or any(type(v) is not int for v in offsets.values()):
        parser.error("Frame adjustments must be integers keyed by known clip IDs")
    if any(Path(c["mp4"]).parent.name == options.version for c in manifest["clips"]):
        parser.error("Choose a new media version")
    matches = {}
    for path in options.matches.glob("*/match.json"):
        match = json.loads(path.read_text())
        matches[match["upload_id"]] = match
    destination = options.out / "media" / "highlights" / options.version
    destination.mkdir(parents=True)
    for clip in manifest["clips"]:
        if not re.fullmatch("[a-zA-Z0-9_-]+", clip["id"]):
            raise ValueError("Unsafe clip id")
        adjusted = argparse.Namespace(**vars(options))
        adjusted.offset += offsets.get(clip["id"], 0) / 60
        encode(clip, matches[clip["id"]], adjusted, destination)
    omissions = options.library / "omissions.json"
    if omissions.is_file():
        shutil.copyfile(omissions, options.out / "omissions.json")
    (options.out / "highlights.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    sums = {str(p.relative_to(options.out)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(options.out.rglob("*")) if p.is_file()}
    (options.out / "checksums.json").write_text(json.dumps(sums, indent=2) + "\n")


if __name__ == "__main__":
    main()
