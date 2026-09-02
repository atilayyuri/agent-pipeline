import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import type { UserConfig } from "./user-config.js";

export const decisionStatuses = [
  "proposed",
  "accepted",
  "implemented",
  "superseded",
] as const;

export type DecisionStatus = (typeof decisionStatuses)[number];

export const decisionTiers = ["global", "project"] as const;

export type DecisionTier = (typeof decisionTiers)[number];

export const DECISION_DIRECTORY = ".decisions";

const ID_PATTERN = /^\d{4}$/;
const FILENAME_PATTERN = /^(\d{4})-([a-z0-9][a-z0-9-]*)\.md$/;

const FrontmatterSchema = z
  .object({
    id: z.union([z.string(), z.number()]),
    title: z.string().min(1).max(200),
    status: z.enum(decisionStatuses),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    tags: z.array(z.string().min(1)).default([]),
    supersededBy: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

export interface DecisionRecord {
  id: string;
  title: string;
  status: DecisionStatus;
  date: string;
  tags: string[];
  slug: string;
  path: string;
  tier: DecisionTier;
  supersededBy?: string;
}

export function normalizeId(value: string | number): string {
  const raw = typeof value === "number" ? String(value) : value.trim();
  if (!/^\d{1,4}$/.test(raw)) {
    throw new OutcomeError("MALFORMED", `Decision id is not numeric: ${raw}`);
  }
  return raw.padStart(4, "0");
}

/**
 * Turkish letters that NFKD does not decompose to ASCII. `ı` (U+0131) is its own
 * letter rather than a decorated `i`, so without this map a Turkish title loses
 * characters instead of transliterating them.
 */
const TRANSLITERATIONS: ReadonlyMap<string, string> = new Map([
  ["ı", "i"],
  ["İ", "i"],
  ["ş", "s"],
  ["ğ", "g"],
  ["ç", "c"],
  ["ö", "o"],
  ["ü", "u"],
  ["ß", "ss"],
  ["ø", "o"],
  ["æ", "ae"],
  ["ð", "d"],
  ["þ", "th"],
  ["ł", "l"],
]);

export function slugify(title: string): string {
  const slug = [...title]
    .map((character) => TRANSLITERATIONS.get(character) ?? character)
    .join("")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72)
    .replace(/-+$/g, "");
  if (slug === "") {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Title produces an empty slug; give the decision a title with letters or digits",
    );
  }
  return slug;
}

/**
 * Splits the leading `---` fenced block. A file without one is a defect rather
 * than an untagged decision: discovery reads frontmatter, so a record nothing
 * can index is invisible to every later reader.
 */
export function splitFrontmatter(text: string): {
  frontmatter: string;
  body: string;
} {
  if (!text.startsWith("---\n")) {
    throw new OutcomeError("MALFORMED", "Decision has no frontmatter block");
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) {
    throw new OutcomeError(
      "MALFORMED",
      "Decision frontmatter block is unterminated",
    );
  }
  return {
    frontmatter: text.slice(4, end),
    body: text.slice(end + 4).replace(/^\n+/, ""),
  };
}

export function parseDecision(
  text: string,
  filePath: string,
  tier: DecisionTier,
): DecisionRecord {
  const filename = path.basename(filePath);
  const nameMatch = FILENAME_PATTERN.exec(filename);
  if (nameMatch === null) {
    throw new OutcomeError(
      "MALFORMED",
      `Decision filename must be NNNN-slug.md: ${filename}`,
    );
  }
  const { frontmatter } = splitFrontmatter(text);
  let document: unknown;
  try {
    document = YAML.parse(frontmatter, { strict: true, uniqueKeys: true });
  } catch (error) {
    throw new OutcomeError(
      "MALFORMED",
      `Decision frontmatter is not valid YAML: ${filename}`,
      { detail: error instanceof Error ? error.message : String(error) },
    );
  }
  const parsed = FrontmatterSchema.safeParse(document);
  if (!parsed.success) {
    throw new OutcomeError(
      "MALFORMED",
      `Decision frontmatter failed validation: ${filename}`,
      {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    );
  }
  const id = normalizeId(parsed.data.id);
  if (id !== nameMatch[1]) {
    throw new OutcomeError(
      "MALFORMED",
      `Decision id ${id} does not match filename ${filename}`,
    );
  }
  return {
    id,
    title: parsed.data.title,
    status: parsed.data.status,
    date: parsed.data.date,
    tags: parsed.data.tags,
    slug: nameMatch[2]!,
    path: filePath,
    tier,
    ...(parsed.data.supersededBy === undefined
      ? {}
      : { supersededBy: normalizeId(parsed.data.supersededBy) }),
  };
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads a corpus directory. An absent directory is a proven negative (an empty
 * corpus), while a directory that cannot be listed is UNKNOWN, because a
 * governing corpus that failed to load must never read as "no rules apply".
 */
export async function readCorpus(
  directory: string,
  tier: DecisionTier,
): Promise<DecisionRecord[]> {
  if (!(await directoryExists(directory))) return [];
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    throw new OutcomeError(
      "UNKNOWN",
      `Decision corpus could not be listed: ${directory}`,
      { detail: error instanceof Error ? error.message : String(error) },
    );
  }
  const records: DecisionRecord[] = [];
  for (const entry of entries.sort()) {
    if (!FILENAME_PATTERN.test(entry)) continue;
    const filePath = path.join(directory, entry);
    const text = await readFile(filePath, "utf8");
    records.push(parseDecision(text, filePath, tier));
  }
  const seen = new Map<string, string>();
  for (const record of records) {
    const previous = seen.get(record.id);
    if (previous !== undefined) {
      throw new OutcomeError(
        "CONFLICT",
        `Duplicate decision id ${record.id} in ${directory}`,
        { first: previous, second: record.path },
      );
    }
    seen.set(record.id, record.path);
  }
  return records;
}

export function nextDecisionId(records: readonly DecisionRecord[]): string {
  const highest = records.reduce(
    (accumulator, record) => Math.max(accumulator, Number(record.id)),
    0,
  );
  const next = highest + 1;
  if (next > 9999) {
    throw new OutcomeError(
      "CONFLICT",
      "Decision corpus has exhausted the four-digit id space",
    );
  }
  return String(next).padStart(4, "0");
}

/**
 * Walks up from this module looking for the pipeline's own corpus, which is what
 * makes the global corpus discoverable from inside any project without
 * configuration (ADR 0001).
 *
 * The walk STOPS at a `node_modules` boundary. When the CLI is installed as a
 * dependency its module path is `<project>/node_modules/@scope/cli/dist`, and
 * walking past that boundary would find the HOST PROJECT's `.decisions/` and
 * serve it as the global corpus — silently governing the pipeline by whichever
 * project it happened to be invoked from. Stopping means an installed copy finds
 * nothing and refuses, naming the env var and config key that answer properly.
 */
async function discoverBundledCorpus(
  from: string,
): Promise<string | undefined> {
  let current = from;
  for (let depth = 0; depth < 12; depth += 1) {
    if (path.basename(current) === "node_modules") return undefined;
    const candidate = path.join(current, DECISION_DIRECTORY);
    if (await directoryExists(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export interface CorpusLocations {
  global: string;
  globalSource: "environment" | "user-config" | "bundled";
  project?: string;
}

export async function resolveCorpusLocations(options: {
  repoRoot?: string;
  userConfig?: UserConfig;
  environment?: Readonly<Record<string, string | undefined>>;
  moduleDirectory?: string;
}): Promise<CorpusLocations> {
  const environment = options.environment ?? process.env;
  const override = environment.AGENT_PIPELINE_DECISIONS;
  const projectCandidate =
    options.repoRoot === undefined
      ? undefined
      : path.join(options.repoRoot, DECISION_DIRECTORY);

  /**
   * In the pipeline's OWN repository the project corpus and the global corpus
   * are one directory, so carrying both would read every decision twice and
   * report a corpus of double the size. One directory is one corpus, and here it
   * is the global one.
   */
  const answer = (
    global: string,
    globalSource: CorpusLocations["globalSource"],
  ): CorpusLocations => {
    const resolved = path.resolve(global);
    return {
      global: resolved,
      globalSource,
      ...(projectCandidate === undefined ||
      path.resolve(projectCandidate) === resolved
        ? {}
        : { project: projectCandidate }),
    };
  };

  if (override !== undefined && override !== "") {
    return answer(override, "environment");
  }
  const configured = options.userConfig?.globalDecisions;
  if (configured !== undefined && configured !== "") {
    return answer(configured, "user-config");
  }
  const moduleDirectory =
    options.moduleDirectory ?? path.dirname(fileURLToPath(import.meta.url));
  const bundled = await discoverBundledCorpus(moduleDirectory);
  if (bundled === undefined) {
    throw new OutcomeError(
      "NOT_FOUND",
      "Global decision corpus could not be located",
      {
        searchedFrom: moduleDirectory,
        remedy:
          "Set AGENT_PIPELINE_DECISIONS, or declare globalDecisions in the user configuration",
      },
    );
  }
  return answer(bundled, "bundled");
}

export interface ScopeAnswer {
  tier: DecisionTier;
  reason: string;
}

/**
 * The routing test from ADR 0001, mechanised: a decision that would still hold
 * on a different project governs the pipeline and belongs to the global tier.
 * Deliberately a relay of the caller's own answer rather than a classifier of
 * the prose, because guessing the tier from wording is how a governing ruling
 * ends up filed in one project and lost.
 */
export function scopeDecision(portable: boolean): ScopeAnswer {
  return portable
    ? {
        tier: "global",
        reason:
          "The decision holds on any project, so it governs the pipeline and lands in the global corpus",
      }
    : {
        tier: "project",
        reason:
          "The decision is true only for this project, so it lands in the project corpus",
      };
}

export interface RenderDecisionInput {
  id: string;
  title: string;
  status: DecisionStatus;
  date: string;
  tags: readonly string[];
  decides: string;
  context: string;
  decision: string;
  consequences: string;
}

export function renderDecision(input: RenderDecisionInput): string {
  if (!ID_PATTERN.test(input.id)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Decision id must be NNNN: ${input.id}`,
    );
  }
  const tags =
    input.tags.length === 0 ? "" : `\ntags: [${input.tags.join(", ")}]`;
  return [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    `status: ${input.status}`,
    `date: ${input.date}`.concat(tags),
    "---",
    "",
    `# ${input.id} — ${input.title}`,
    "",
    `**What this decides:** ${input.decides}`,
    "",
    "## Context",
    "",
    input.context,
    "",
    "## Decision",
    "",
    input.decision,
    "",
    "## Consequences",
    "",
    input.consequences,
    "",
  ].join("\n");
}

export function decisionFilename(id: string, title: string): string {
  return `${id}-${slugify(title)}.md`;
}
