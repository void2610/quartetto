// エラー形式 (6.8): {"error": {"code", "message", "details"}}
export type ErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "validation_failed"
  | "requirements_unmet"
  | "executor_disabled"
  | "host_disabled"
  | "agent_disabled"
  | "provider_disabled"
  | "capacity_exceeded"
  | "pool_paused"
  | "project_busy"
  | "project_archived"
  | "app_not_installed"
  | "no_executor_available"
  | "lease_released"
  | "already_exists"
  | "stale_base"
  | "rate_limited"
  | "agent_offline"
  | "ca_not_configured"
  | "payload_too_large"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 400,
  requirements_unmet: 409,
  executor_disabled: 409,
  host_disabled: 409,
  agent_disabled: 409,
  provider_disabled: 409,
  capacity_exceeded: 409,
  pool_paused: 409,
  project_busy: 409,
  project_archived: 409,
  app_not_installed: 422,
  no_executor_available: 409,
  lease_released: 409,
  already_exists: 409,
  stale_base: 409,
  rate_limited: 429,
  agent_offline: 503,
  ca_not_configured: 503,
  payload_too_large: 413,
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
