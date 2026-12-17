import { z } from "zod";

// Keep the same literal Git ref validation for initial start and later control.
export const workerBranch = z
  .string()
  .max(240)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]*$/)
  .refine(
    (b) =>
      b.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) &&
      !b.includes("..") &&
      !b.endsWith("."),
  );
