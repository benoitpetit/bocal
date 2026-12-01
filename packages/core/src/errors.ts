import type { ErrorCode, ErrorInfo } from "@bocal/protocol";

export function isRetryableError(error: unknown): boolean {
  return error instanceof CoreError && error.retryable;
}

export class CoreError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: ErrorInfo["details"];

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; details?: ErrorInfo["details"] } = {},
  ) {
    super(message);
    this.name = "CoreError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.details !== undefined) this.details = options.details;
  }

  toInfo(): ErrorInfo {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}
