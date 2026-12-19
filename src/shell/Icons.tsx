export type IconName = "discord" | "youtube" | "twitch";

export function Icon({ name }: { name: IconName }) {
  if (name === "discord") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M7.2 7.1c1.3-.8 3-1.2 4.8-1.2s3.5.4 4.8 1.2c1.4 2.5 1.9 5.3 1.6 8.1-1 .9-2.1 1.5-3.4 1.9l-.9-1.6c-1.4.4-2.8.4-4.2 0L9 17.1c-1.3-.4-2.4-1-3.4-1.9-.3-2.8.2-5.6 1.6-8.1Z" fill="none" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.8" />
        <path d="M9.4 11.5a1 1 0 1 1 2 0 1 1 0 0 1-2 0Zm3.2 0a1 1 0 1 1 2 0 1 1 0 0 1-2 0Z" fill="currentColor" />
        <path d="M9.6 14.4c1.6.7 3.2.7 4.8 0" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.4" />
      </svg>
    );
  }

  if (name === "youtube") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M4.4 8.2c.2-1.4 1.1-2.3 2.5-2.5 3.4-.3 6.8-.3 10.2 0 1.4.2 2.3 1.1 2.5 2.5.3 2.5.3 5.1 0 7.6-.2 1.4-1.1 2.3-2.5 2.5-3.4.3-6.8.3-10.2 0-1.4-.2-2.3-1.1-2.5-2.5-.3-2.5-.3-5.1 0-7.6Z" fill="none" stroke="currentColor" strokeWidth="1.8" />
        <path d="m10.2 8.8 5 3.2-5 3.2V8.8Z" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M6.4 4.5h12.1v8.4l-3.4 3.4h-3l-2.6 2.6v-2.6H5.4V7.1l1-2.6Z" fill="none" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.8" />
      <path d="M10.2 8.4v4.1M14.4 8.4v4.1" stroke="currentColor" strokeLinecap="square" strokeWidth="1.8" />
    </svg>
  );
}