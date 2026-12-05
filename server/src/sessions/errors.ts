/** A failed edit of a settings file. `status` is the HTTP status that a route maps it to. */
export class SettingsError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    message: string,
  ) {
    super(message);
    this.name = "SettingsError";
  }
}
