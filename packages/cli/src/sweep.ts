import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

export const DEFAULT_PARKED_AFTER_DAYS = 7;
const MAXIMUM_PARKED_AFTER_DAYS = 365;
const DAY_MS = 86_400_000;
const PARKED_LABEL = "status:parked";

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
    const classification = classifyLane(resource.labels);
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
          (event) => event.action === "labeled" && event.label === PARKED_LABEL,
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
  const state = await readSweepState(stateFile);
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
  if (!dryRun && JSON.stringify(next) !== JSON.stringify(state)) {
    try {
      await writeSweepState(stateFile, next);
    } catch (error) {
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
