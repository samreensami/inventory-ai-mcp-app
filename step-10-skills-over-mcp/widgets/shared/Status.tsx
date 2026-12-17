// The states every widget shows before or instead of its data. Every message
// is rendered as React text, so a server message can never become markup.
import "./status.css";

export function Loading({ label }: { label: string }) {
  return (
    <div className="sr-status" role="status" aria-live="polite">
      <span className="sr-skeleton" aria-hidden="true" />
      <span className="sr-skeleton sr-skeleton-short" aria-hidden="true" />
      <span className="sr-visually-hidden">{label}</span>
    </div>
  );
}

export function ErrorMessage({ message }: { message: string }) {
  return (
    <div className="sr-status sr-error" role="alert">
      {message}
    </div>
  );
}

export function Note({ message }: { message: string }) {
  return <div className="sr-status sr-note">{message}</div>;
}
