// Shared error base and formatting helpers. Zero external dependencies.

/** Extracts a concise human-readable message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Domain error carrying an HTTP status code so the daemon control API maps failures
 * consistently without brittle `instanceof` chains.
 */
export class PimonError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "pimon_error", options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}
