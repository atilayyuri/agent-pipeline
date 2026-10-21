import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  booleanOption,
  integerOption,
  option,
  rejectUnknownOptions,
  type ParsedArguments,
} from "./args.js";
import { claimBearing, classifyLane, type BoardUnreachable } from "./board.js";
import {
  readLaneClaims,
  reasonOf,
  resolveProjectTargets,
  type BoardAccess,
  type OrchestratorContext,
  type ProjectTarget,
} from "./orchestrator.js";
import { OutcomeError, success, type Outcome } from "./outcome.js";
import type { TrustedPolicy } from "./policy.js";
import { loadUserConfig } from "./user-config.js";
import { statusLabel } from "./lifecycle.js";

export const DEFAULT_PARKED_AFTER_DAYS = 7;
const MAXIMUM_PARKED_AFTER_DAYS = 365;
const DAY_MS = 86_400_000;

export interface StrandedLane {
  /** Identifies one stranding, so a lane stranded again later is new. */
  key: string;
  repository: string;
  initiative?: string;
  number: number;
  title: string;
  kind: "issue" | "pull-request";
  url?: string;
  reason: "lapsed-claim" | "parked";
  claimant?: string;
  lapsedAt?: string;
  /** Absent on a parked lane means its parking time could not be found. */
  parkedSince?: string;
  parkedDays?: number;
  announcedAt: string;
  new: boolean;
}

export interface SweepReport {
  announcements: StrandedLane[];
  stranded: StrandedLane[];
  unreachable: BoardUnreachable[];
  swept: string[];
  parkedAfterDays: number;
  stateFile: string;
  dryRun: boolean;
}

type Finding = Omit<StrandedLane, "announcedAt" | "new">;

const SweepStateSchema = z
  .object({
    version: z.literal(1),
    announced: z.record(
      z.string().min(1),
      z
        .object({
          repository: z.string().min(1),
          announcedAt: z.string().min(1),
        })
        .strict(),
    ),
  })
  .strict();

type SweepState = z.infer<typeof SweepStateSchema>;

/** Same resolution order as the user configuration, under the state home. */
export function sweepStatePath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = environment.AGENT_PIPELINE_STATE_HOME;
  if (override !== undefined && override !== "") {
    return path.join(override, "sweep.json");
  }
  const xdg = environment.XDG_STATE_HOME;
  if (xdg !== undefined && xdg !== "") {
    return path.join(xdg, "agent-pipeline", "sweep.json");
  }
  return path.join(
    homedir(),
    ".local",
    "state",
    "agent-pipeline",
    "sweep.json",
  );
}

async function readSweepState(file: string): Promise<SweepState> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, announced: {} };
    }
    throw new OutcomeError("UNKNOWN", `Cannot read sweep state at ${file}`, {
      detail: reasonOf(error),
    });
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    document = undefined;
  }
  const parsed = SweepStateSchema.safeParse(document);
  if (!parsed.success) {
    throw new OutcomeError("MALFORMED", `Invalid sweep state at ${file}`, {
      remedy:
        "Inspect the file. Removing it makes the next sweep announce every currently stranded lane once more.",
    });
  }
  return parsed.data;
}

const SweepLockSchema = z
  .object({ pid: z.number().int().positive(), token: z.string().uuid() })
  .strict();

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type HeldFile = { text: string; pid?: number; token?: string };

async function readHeld(file: string): Promise<HeldFile | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    document = undefined;
  }
  const parsed = SweepLockSchema.safeParse(document);
  return parsed.success ? { text, ...parsed.data } : { text };
}

function abandoned(held: HeldFile): boolean {
  return held.pid === undefined || !processAlive(held.pid);
}

/**
 * Removes `file` only while it still holds the abandoned `text`. Breaking is
 * itself claimed: a breaker file named for that exact content is linked from
 * the caller's `claim`, so of several sweeps that saw the same abandoned lock
 * only one removes it, and none can remove a lock that replaced it. A breaker
 * left by a process that exited is broken the same way, one level down.
 * Answers whether `file` was removed.
 */
export async function breakAbandoned(
  file: string,
  text: string,
  claim: string,
): Promise<boolean> {
  const name = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const breaker = `${file}.${name}.break`;
  try {
    await link(claim, breaker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const other = await readHeld(breaker);
    if (
      other !== undefined &&
      abandoned(other) &&
      (await breakAbandoned(breaker, other.text, claim))
    ) {
      return await breakAbandoned(file, text, claim);
    }
    return false;
  }
  try {
    if ((await readHeld(file))?.text !== text) return false;
    await rm(file, { force: true });
    return true;
  } finally {
    await rm(breaker, { force: true });
  }
}

/**
 * Serializes the read-merge-write of the sweep state. Two sweeps that read
 * the same state and each write their own merge would both announce one
 * stranding; under the lock the second re-reads the first's write. A lock left
 * by a process that no longer exists is broken rather than waited on.
 */
export async function withSweepStateLock<T>(
  file: string,
  work: () => Promise<T>,
  { waitMs = 15_000, pollMs = 50 } = {},
): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  // Linking a fully written file into place makes the lock appear with its
  // owner already recorded, so a reader never mistakes a lock being created
  // for an abandoned one.
  const pending = `${lock}.${token}.pending`;
  await writeFile(pending, JSON.stringify({ pid: process.pid, token }), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    for (;;) {
      try {
        await link(pending, lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = await readHeld(lock);
      if (holder === undefined) continue;
      if (
        abandoned(holder) &&
        (await breakAbandoned(lock, holder.text, pending))
      ) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new OutcomeError(
          "CONFLICT",
          "Another sweep is recording its announcements",
          { lock, pid: holder.pid ?? null },
          true,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    await rm(pending, { force: true });
  }
  try {
    return await work();
  } finally {
    if ((await readHeld(lock))?.token === token) {
      await rm(lock, { force: true });
    }
  }
}

async function writeSweepState(file: string, state: SweepState) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = `${file}.${randomUUID()}.pending`;
  try {
    await writeFile(pending, `${JSON.stringify(state, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(pending, file);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
}

function parkedAfterDaysOption(
  parsed: ParsedArguments,
  configured: number | undefined,
): number {
  if (!parsed.options.has("parked-days")) {
    return configured ?? DEFAULT_PARKED_AFTER_DAYS;
  }
  const days = integerOption(parsed, "parked-days");
  if (days > MAXIMUM_PARKED_AFTER_DAYS) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Option --parked-days must be at most ${MAXIMUM_PARKED_AFTER_DAYS}`,
    );
  }
  return days;
}

async function sweepProject(
  target: ProjectTarget,
  access: BoardAccess,
  now: Date,
  parkedAfterDays: number,
): Promise<Finding[]> {
  const { adapter, policy } = access;
  const repositoryKey = target.repository.toLowerCase();
  const resources = await adapter.listOpenIssueResources();
  let resolvedPolicy: TrustedPolicy | undefined;
  const findings: Finding[] = [];
  for (const resource of resources) {
    let classification = classifyLane(resource.labels);
    if (
      classification.kind === "malformed" &&
      resource.labels.filter((label) => label.startsWith("status:")).length ===
        1
    ) {
      resolvedPolicy ??= await policy();
      classification = classifyLane(
        resource.labels,
        resolvedPolicy.config.lifecycle?.statusAliases,
      );
    }
    const lane = {
      repository: target.repository,
      ...(target.initiative === undefined
        ? {}
        : { initiative: target.initiative }),
      number: resource.number,
      title: resource.title,
      kind: resource.isPullRequest
        ? ("pull-request" as const)
        : ("issue" as const),
      ...(resource.url === undefined ? {} : { url: resource.url }),
    };
    const prefix = `${repositoryKey}#${resource.number}`;
    if (claimBearing(classification)) {
      resolvedPolicy ??= await policy();
      const claims = await readLaneClaims(
        adapter,
        resource.number,
        resolvedPolicy,
        now,
      );
      if (claims.live.length > 0 || claims.lapsed.length === 0) continue;
      const latest = claims.lapsed.reduce((current, candidate) =>
        Date.parse(candidate.expiresAt) > Date.parse(current.expiresAt)
          ? candidate
          : current,
      );
      findings.push({
        key: `${prefix}:lapsed-claim:${latest.tokenNonce}`,
        ...lane,
        reason: "lapsed-claim",
        claimant: latest.actor,
        lapsedAt: latest.expiresAt,
      });
    } else if (
      classification.kind === "state" &&
      classification.state === "parked"
    ) {
      const parkedSince = (await adapter.listIssueLabelEvents(resource.number))
        .filter(
          (event) =>
            event.action === "labeled" &&
            (event.label === "status:parked" ||
              event.label ===
                statusLabel(
                  "parked",
                  resolvedPolicy?.config.lifecycle?.statusAliases,
                )),
        )
        .at(-1)?.createdAt;
      const parkedMs =
        parkedSince === undefined ? Number.NaN : Date.parse(parkedSince);
      if (Number.isNaN(parkedMs)) {
        // An unknown age is reported rather than assumed fresh.
        findings.push({
          key: `${prefix}:parked:unknown`,
          ...lane,
          reason: "parked",
        });
        continue;
      }
      const age = now.getTime() - parkedMs;
      if (age < parkedAfterDays * DAY_MS) continue;
      findings.push({
        key: `${prefix}:parked:${parkedSince!}`,
        ...lane,
        reason: "parked",
        parkedSince: parkedSince!,
        parkedDays: Math.floor(age / DAY_MS),
      });
    }
  }
  return findings;
}

function headline(report: SweepReport): string {
  const parts: string[] = [];
  if (report.unreachable.length > 0) {
    parts.push(`${report.unreachable.length} unreachable`);
  }
  parts.push(`${report.announcements.length} newly stranded`);
  parts.push(`${report.stranded.length} stranded`);
  parts.push(`${report.swept.length} swept`);
  return parts.join(", ");
}

/**
 * Reports lanes stranded by a lapsed claim or a long parking, once each.
 *
 * It only reads GitHub. The one write is the local record of what was already
 * announced, which is what lets a scheduled run stay quiet about old news.
 */
export async function commandSweep(
  commandContext: OrchestratorContext,
  parsed: ParsedArguments,
  resolveProject: (repository: string) => Promise<BoardAccess>,
  lockOptions?: { waitMs?: number; pollMs?: number },
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["project", "parked-days", "dry-run"]);
  const dryRun = booleanOption(parsed, "dry-run");
  const userConfig = (await loadUserConfig(commandContext.environment))?.config;
  const parkedAfterDays = parkedAfterDaysOption(
    parsed,
    userConfig?.sweep?.parkedAfterDays,
  );
  const targets = await resolveProjectTargets(
    commandContext,
    option(parsed, "project"),
    userConfig,
  );
  const stateFile = sweepStatePath(commandContext.environment);
  // Read up front so an unreadable state file fails before any GitHub reads.
  const initial = await readSweepState(stateFile);
  const now = commandContext.clock.now();

  const findings: Finding[] = [];
  const unreachable: BoardUnreachable[] = [];
  const swept: string[] = [];
  for (const target of targets) {
    try {
      findings.push(
        ...(await sweepProject(
          target,
          await resolveProject(target.repository),
          now,
          parkedAfterDays,
        )),
      );
      swept.push(target.repository);
    } catch (error) {
      // A project that could not be read is never reported as clean, and its
      // earlier announcements are kept so recovery does not repeat them.
      unreachable.push({
        repository: target.repository,
        ...(target.initiative === undefined
          ? {}
          : { initiative: target.initiative }),
        reason: reasonOf(error),
      });
    }
  }

  const announce = (state: SweepState) => {
    const announcedAt = now.toISOString();
    const announced: SweepState["announced"] = { ...state.announced };
    const stranded = findings.map((finding): StrandedLane => {
      const earlier = state.announced[finding.key];
      if (earlier === undefined) {
        announced[finding.key] = {
          repository: finding.repository.toLowerCase(),
          announcedAt,
        };
      }
      return {
        ...finding,
        announcedAt: earlier?.announcedAt ?? announcedAt,
        new: earlier === undefined,
      };
    });
    const current = new Set(findings.map((finding) => finding.key));
    const sweptKeys = new Set(
      swept.map((repository) => repository.toLowerCase()),
    );
    for (const [key, entry] of Object.entries(announced)) {
      if (sweptKeys.has(entry.repository) && !current.has(key)) {
        delete announced[key];
      }
    }
    const report: SweepReport = {
      announcements: stranded.filter((lane) => lane.new),
      stranded,
      unreachable,
      swept,
      parkedAfterDays,
      stateFile,
      dryRun,
    };
    const next: SweepState = { version: 1, announced };
    return { report, next };
  };

  let report = announce(initial).report;
  if (!dryRun) {
    try {
      report = await withSweepStateLock(
        stateFile,
        async () => {
          const state = await readSweepState(stateFile);
          const merged = announce(state);
          report = merged.report;
          if (JSON.stringify(merged.next) !== JSON.stringify(state)) {
            await writeSweepState(stateFile, merged.next);
          }
          return merged.report;
        },
        lockOptions,
      );
    } catch (error) {
      if (error instanceof OutcomeError && error.outcome.code === "CONFLICT") {
        // Nothing was recorded, so the findings are reported as a dry run would.
        throw new OutcomeError(
          "CONFLICT",
          error.message,
          {
            ...(error.outcome.data as object),
            report: { ...report, dryRun: true },
          },
          error.outcome.retryable,
        );
      }
      if (error instanceof OutcomeError) throw error;
      throw new OutcomeError(
        "UNKNOWN",
        "Could not record sweep announcements; the next run may repeat them",
        { detail: reasonOf(error), report },
      );
    }
  }
  const message = headline(report);
  return success(dryRun ? `${message} (dry run)` : message, report);
}
