import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";

const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const ledgerEventTypes = [
  "claim-acquired",
  "claim-released",
  "verification-written",
  "ci-rerun",
  "operation",
] as const;

export const LedgerEventSchema = z
  .object({
    version: z.literal(1),
    id: z.string().uuid(),
    at: z.string().datetime({ offset: true }),
    type: z.enum(ledgerEventTypes),
    repository: z
      .string()
      .regex(/^[^/\s]+\/[^/\s]+$/)
      .optional(),
    issue: z.number().int().positive().optional(),
    pr: z.number().int().positive().optional(),
    sha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
    payload: z.record(z.string(), jsonValueSchema).default({}),
  })
  .strict();

export type LedgerEvent = z.infer<typeof LedgerEventSchema>;
export type NewLedgerEvent = Omit<LedgerEvent, "version" | "id" | "at">;

const MAX_LEDGER_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

export class Ledger {
  readonly filePath: string;

  constructor(root: string) {
    this.filePath = path.join(root, ".agent-pipeline", "ledger.jsonl");
  }

  async read(): Promise<LedgerEvent[]> {
    try {
      const fileStat = await lstat(this.filePath);
      if (
        fileStat.isSymbolicLink() ||
        !fileStat.isFile() ||
        fileStat.size > MAX_LEDGER_BYTES
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Ledger is not a valid bounded regular file",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      if (error instanceof OutcomeError) throw error;
      throw new OutcomeError("MALFORMED", "Unable to inspect ledger");
    }
    const text = await readFile(this.filePath, "utf8");
    const events: LedgerEvent[] = [];
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line === "" && index === lines.length - 1) continue;
      if (line === "" || Buffer.byteLength(line) > MAX_LINE_BYTES) {
        throw new OutcomeError("MALFORMED", `Invalid ledger line ${index + 1}`);
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new OutcomeError(
          "MALFORMED",
          `Ledger line ${index + 1} is not valid JSON`,
        );
      }
      const parsed = LedgerEventSchema.safeParse(value);
      if (!parsed.success) {
        throw new OutcomeError(
          "MALFORMED",
          `Ledger line ${index + 1} failed validation`,
          {
            issues: parsed.error.issues,
          },
        );
      }
      events.push(parsed.data);
    }
    return events;
  }

  async append(event: NewLedgerEvent): Promise<LedgerEvent> {
    await this.read();
    const complete = LedgerEventSchema.parse({
      version: 1,
      id: randomUUID(),
      at: new Date().toISOString(),
      ...event,
    });
    const line = `${JSON.stringify(complete)}\n`;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      throw new OutcomeError("MALFORMED", "Ledger event exceeds maximum size");
    }
    let existingBytes = 0;
    try {
      existingBytes = (await lstat(this.filePath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (existingBytes + Buffer.byteLength(line) > MAX_LEDGER_BYTES) {
      throw new OutcomeError("BLOCKED", "Ledger size limit has been reached");
    }
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(path.dirname(this.filePath));
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new OutcomeError(
        "MALFORMED",
        "Ledger directory must be a real directory",
      );
    }
    const handle = await open(
      this.filePath,
      constants.O_APPEND |
        constants.O_CREAT |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.write(line, null, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(this.filePath, 0o600);
    return complete;
  }
}
