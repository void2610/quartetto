// エラー形式 (6.8): {"error": {"code", "message", "details"}}
export type ErrorCode =
  | "unauthorized"
  | "not_found"
  | "validation_failed"
  | "invalid_transition"
  | "stale_status"
  | "capacity_exceeded"
  | "already_exists"
  | "rate_limited"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  validation_failed: 400,
  invalid_transition: 409,
  stale_status: 409,
  capacity_exceeded: 409,
  already_exists: 409,
  rate_limited: 429,
  internal: 500,
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }

  toBody(): { error: { code: ErrorCode; message: string; details: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export function notFound(what: string): ApiError {
  return new ApiError("not_found", `${what} not found`);
}
