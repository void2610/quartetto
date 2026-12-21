import { workerBriefRefusal } from "@quartetto/core/pure/worker-guard";
import { ApiError } from "./errors.js";

export function checkBrief(acceptance: readonly string[]) {
  const message = workerBriefRefusal(acceptance);
  if (message) throw new ApiError("validation_failed", message);
}
