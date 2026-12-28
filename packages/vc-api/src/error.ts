/** An error whose message and HTTP status the caller may see. */
export class VcApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
