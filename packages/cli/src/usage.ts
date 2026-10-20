import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { absent, present, unreadable, type Reading } from "./reading.js";

export const AiCreditsSchema = z.discriminatedUnion("state", [
  z
    .object({ state: z.literal("present"), value: z.number().nonnegative() })
    .strict(),
  z.object({ state: z.literal("absent"), reason: z.string().min(1) }).strict(),
  z
    .object({ state: z.literal("unreadable"), reason: z.string().min(1) })
    .strict(),
]);

export const WorkerUsageSchema = z
  .object({
    source: z.literal("runtime"),
    aiCredits: AiCreditsSchema,
    inputTokens: z.number().nonnegative().optional(),
    outputTokens: z.number().nonnegative().optional(),
    cacheReadInputTokens: z.number().nonnegative().optional(),
    cacheCreationInputTokens: z.number().nonnegative().optional(),
    reportedCostUsd: z.number().nonnegative().optional(),
    reportFile: z.string().min(1).optional(),
  })
  .strict();

export type WorkerUsage = z.infer<typeof WorkerUsageSchema>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readCopilotCredits(
  file: string,
  tail: string,
): Promise<Reading<number>> {
  let nanoAiu = 0n;
  let found = false;
  let invalid = false;
  const seen = new Map<string, number>();
  const inspect = (line: string) => {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      if (line.includes("session.usage_record")) invalid = true;
      return;
    }
    if (!record(event) || event.type !== "session.usage_record") return;
    const amount = record(event.data) ? event.data.totalNanoAiu : undefined;
    if (
      typeof amount !== "number" ||
      !Number.isSafeInteger(amount) ||
      amount < 0
    ) {
      invalid = true;
      return;
    }
    if (typeof event.id === "string") {
      const prior = seen.get(event.id);
      if (prior !== undefined) {
        if (prior !== amount) invalid = true;
        return;
      }
      seen.set(event.id, amount);
    }
    found = true;
    nanoAiu += BigInt(amount);
  };
  try {
    const lines = createInterface({
      input: createReadStream(file, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of lines) inspect(line);
    } finally {
      lines.close();
    }
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      Buffer.byteLength(tail) < 64 * 1024
    ) {
      for (const line of tail.split("\n")) inspect(line);
    } else {
      return unreadable(
        `Runtime credit accounting could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (invalid)
    return unreadable("Runtime reported malformed AI credit accounting");
  return found
    ? present(Number(nanoAiu) / 1e9)
    : absent("Runtime did not report session.usage_record AI credits");
}
