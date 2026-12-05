/** An error whose message is safe to show a user, with the HTTP status to send. */
export class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
