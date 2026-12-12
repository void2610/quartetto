import type { ConsoleEventItem } from "@quartetto/core/pure/console";
import { parseJson } from "./db/helpers.js";

export interface EventRow {
  seq: number;
  task_id: string | null;
  lease_id: string | null;
  type: string;
  payload: string;
  created_at: string;
}

export const eventOut = (r: EventRow): ConsoleEventItem => ({
  ...r,
  payload: parseJson(r.payload, {}),
});
