import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { toolInputSchemas } from "../src/pure/json-schemas.js";
import {
  agentPutSchema,
  artifactPutSchema,
  eventCreateSchema,
  executorPutSchema,
  hostPutSchema,
  journalPutSchema,
  leaseCreateSchema,
  poolPutSchema,
  projectPutSchema,
  providerPutSchema,
  taskCreateSchema,
  taskPatchSchema,
  utteranceCreateSchema,
} from "../src/schemas.js";

// 道具の入力は additionalProperties: false なので、Hub が受ける鍵が抜けると Conductor はその鍵を送れない
const PAIRS: [keyof typeof toolInputSchemas, z.ZodObject<z.ZodRawShape>][] = [
  ["projectPut", projectPutSchema],
  ["poolPut", poolPutSchema],
  ["executorPut", executorPutSchema],
  ["agentPut", agentPutSchema],
  ["hostPut", hostPutSchema],
  ["providerPut", providerPutSchema],
  ["taskCreate", taskCreateSchema],
  ["taskPatch", taskPatchSchema],
  ["leaseCreate", leaseCreateSchema],
  ["eventCreate", eventCreateSchema],
  ["artifactPut", artifactPutSchema],
  ["utteranceCreate", utteranceCreateSchema],
  ["journalPut", journalPutSchema],
];

describe("道具の入力の形", () => {
  it.each(PAIRS)("%s は Hub が受けるすべての鍵を通す", (name, hubSchema) => {
    const toolKeys = Object.keys(toolInputSchemas[name].properties ?? {});
    const missing = Object.keys(hubSchema.shape).filter((k) => !toolKeys.includes(k));
    expect(missing).toEqual([]);
  });
});
