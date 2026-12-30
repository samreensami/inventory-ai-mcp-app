// Types for page-send.js, which stays plain JavaScript because browsers run its text as it is.
export function send(path: string, body: unknown, onRetry?: () => void): Promise<Response>;
