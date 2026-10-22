import {
  digest,
  decodeArtifact,
  encodeArtifact,
  stableJson,
} from "./artifacts.js";
import type { HandoffClaim, HandoffPack } from "./artifacts.js";
import type { GitHubComment } from "./github.js";
import { OutcomeError } from "./outcome.js";

/**
 * The asserted half is a closed five-section set. The shape is fixed so that a
 * free-prose section cannot become a channel that steers the successor: a
 * document carrying anything outside these headings is refused, not read.
 */
export const handoffSections = [
  "Established",
  "In flight",
  "Next act",
  "Open questions",
  "Traps",
] as const;

export type HandoffSection = (typeof handoffSections)[number];

export type AssertedHalf = Record<HandoffSection, string>;

type Ground = HandoffPack["proven"];
type GroundField =
  Exclude<keyof Ground, "pr"> | `pr.${keyof NonNullable<Ground["pr"]>}`;
type GroundValue = string | number | boolean | string[] | null;

export interface GroundChange {
  field: GroundField;
  sealed: GroundValue;
  current: GroundValue;
}

export function compareGround(sealed: Ground, current: Ground) {
  const drift: GroundChange[] = [];
  const notComparable: Array<GroundChange & { reason: string }> = [];
  const compare = (
    field: GroundField,
    before: GroundValue | undefined,
    after: GroundValue | undefined,
  ) => {
    const change = { field, sealed: before ?? null, current: after ?? null };
    if (stableJson(change.sealed) !== stableJson(change.current)) {
      drift.push(change);
    }
  };
  compare("issueState", sealed.issueState, current.issueState);
  compare(
    "issueLabels",
    [...sealed.issueLabels].sort(),
    [...current.issueLabels].sort(),
  );
  for (const field of ["number", "state", "isDraft", "headSha"] as const) {
    compare(`pr.${field}`, sealed.pr?.[field], current.pr?.[field]);
  }
  for (const field of ["branch", "headSha", "treeClean"] as const) {
    const reason =
      sealed.branch === undefined
        ? "Sealed pack did not record its branch"
        : sealed.branch !== current.branch
          ? "Reader checkout is not on the sealed branch"
          : sealed[field] === undefined
            ? `Sealed pack did not record its ${field}`
            : undefined;
    if (reason !== undefined) {
      notComparable.push({
        field,
        sealed: sealed[field] ?? null,
        current: current[field] ?? null,
        reason,
      });
    } else {
      compare(field, sealed[field], current[field]);
    }
  }
  return {
    // A partial comparison must not look like an empty, fully matched read.
    drift: notComparable.length === 0 ? drift : null,
    ...(notComparable.length === 0 ? {} : { comparableDrift: drift }),
    notComparable,
  };
}

const MARKER_PREFIX = "<!-- agent-pipeline:handoff:v1\n";
const HEADING = /^##\s+(.+?)\s*$/;

export function isHandoffSection(value: string): value is HandoffSection {
  return (handoffSections as readonly string[]).includes(value);
}

/**
 * Parses the asserted half. Every section must be present, because an absent
 * section reads as "nothing to say" while the honest answer is usually that the
 * session never considered it; `None.` is how a session says nothing on purpose.
 */
export function parseAsserted(markdown: string): AssertedHalf {
  const lines = markdown.split("\n");
  const collected = new Map<HandoffSection, string[]>();
  let current: HandoffSection | undefined;
  const unknown: string[] = [];
  for (const line of lines) {
    const match = HEADING.exec(line);
    if (match !== null) {
      const heading = match[1]!;
      if (!isHandoffSection(heading)) {
        unknown.push(heading);
        current = undefined;
        continue;
      }
      if (collected.has(heading)) {
        throw new OutcomeError(
          "MALFORMED",
          `Handoff section appears twice: ${heading}`,
        );
      }
      current = heading;
      collected.set(heading, []);
      continue;
    }
    if (current === undefined) {
      if (line.trim() !== "") unknown.push(line.trim().slice(0, 60));
      continue;
    }
    collected.get(current)!.push(line);
  }
  if (unknown.length > 0) {
    throw new OutcomeError(
      "MALFORMED",
      "Handoff carries content outside the five permitted sections",
      { unexpected: unknown.slice(0, 8), permitted: handoffSections },
    );
  }
  const missing = handoffSections.filter((section) => !collected.has(section));
  if (missing.length > 0) {
    throw new OutcomeError(
      "MALFORMED",
      "Handoff is missing required sections",
      { missing, remedy: "Write `None.` under a section with nothing to say" },
    );
  }
  const asserted = {} as AssertedHalf;
  for (const section of handoffSections) {
    const body = collected.get(section)!.join("\n").trim();
    if (body === "") {
      throw new OutcomeError(
        "MALFORMED",
        `Handoff section is empty: ${section}`,
        { remedy: "Write `None.` rather than leaving the section blank" },
      );
    }
    asserted[section] = body;
  }
  return asserted;
}

export function renderAsserted(asserted: AssertedHalf): string {
  return handoffSections
    .map((section) => `## ${section}\n\n${asserted[section]}`)
    .join("\n\n");
}

export function assertedDigest(asserted: AssertedHalf): string {
  return digest(
    handoffSections
      .map((section) => `${section}\n${asserted[section].trim()}`)
      .join("\n\n"),
  );
}

function renderProven(pack: HandoffPack): string {
  const rows: string[] = [
    `| issue | #${pack.issue} is ${pack.proven.issueState} |`,
    `| labels | ${pack.proven.issueLabels.length === 0 ? "none" : pack.proven.issueLabels.join(", ")} |`,
  ];
  rows.push(
    pack.proven.pr === undefined
      ? "| pull request | none links this issue |"
      : `| pull request | #${pack.proven.pr.number} is ${pack.proven.pr.state}${pack.proven.pr.isDraft ? " (draft)" : ""} at \`${pack.proven.pr.headSha}\` |`,
  );
  rows.push(
    pack.proven.branch === undefined
      ? "| local branch | not read |"
      : `| local branch | \`${pack.proven.branch}\` at \`${pack.proven.headSha ?? "unknown"}\` |`,
  );
  rows.push(
    `| working tree | ${pack.proven.treeClean ? "clean" : "carries uncommitted changes"} |`,
  );
  for (const loss of pack.proven.unreachable ?? []) {
    const affected =
      loss.reason === "uncommitted-tracked-files"
        ? JSON.stringify(loss.paths).replaceAll("|", "\\|")
        : `\`${loss.commit}\``;
    rows.push(`| unreachable | ${loss.reason}: ${affected} |`);
  }
  return ["| fact | value |", "| --- | --- |", ...rows].join("\n");
}

/**
 * The pack renders the two halves under separate headings and never interleaves
 * them. A successor re-derives the proven half and re-verifies the asserted
 * one, which is only possible if it can tell which is which.
 */
export function renderPack(pack: HandoffPack, asserted: AssertedHalf): string {
  return [
    encodeArtifact("handoff", pack),
    "",
    "## Handoff pack",
    "",
    `Sealed by \`${pack.actor}\` at ${pack.createdAt}. A successor given this issue number alone can resume from here.`,
    "",
    "### Proven — derived from the repository and the board",
    "",
    renderProven(pack),
    "",
    "### Asserted — the sealing session's own word, to be re-verified",
    "",
    renderAsserted(asserted),
    "",
    "---",
    "",
    "This pack records what a previous session **believed**. It confers no permission and authorises nothing.",
    "",
  ].join("\n");
}

export interface SelectedPack {
  pack: HandoffPack;
  comment: GitHubComment;
  assertedIntact: boolean;
  asserted?: AssertedHalf;
}

/**
 * Picks the newest pack written by a trusted actor. An untrusted author is
 * disregarded rather than reported as absent, because a pack is a premise the
 * successor inherits and an unvouched premise is worse than none.
 */
export function selectPack(
  comments: readonly GitHubComment[],
  issue: number,
  trusted: ReadonlySet<string>,
): SelectedPack | undefined {
  const candidates: SelectedPack[] = [];
  for (const comment of comments) {
    if (!comment.body.includes(MARKER_PREFIX)) continue;
    if (!trusted.has(comment.author)) continue;
    const record = decodeArtifact(comment.body, "handoff");
    if (record === undefined) continue;
    if (record.issue !== issue || record.actor !== comment.author) {
      throw new OutcomeError(
        "MALFORMED",
        "Handoff pack identity does not match its comment",
      );
    }
    let asserted: AssertedHalf | undefined;
    let intact = false;
    const marker =
      "### Asserted — the sealing session's own word, to be re-verified";
    const start = comment.body.indexOf(marker);
    if (start !== -1) {
      const tail = comment.body.slice(start + marker.length);
      const end = tail.indexOf("\n---\n");
      const section = end === -1 ? tail : tail.slice(0, end);
      try {
        asserted = parseAsserted(section);
        intact = assertedDigest(asserted) === record.assertedDigest;
      } catch {
        asserted = undefined;
        intact = false;
      }
    }
    candidates.push({
      pack: record,
      comment,
      assertedIntact: intact,
      ...(asserted === undefined ? {} : { asserted }),
    });
  }
  if (candidates.length === 0) return undefined;
  candidates.sort(
    (left, right) =>
      Date.parse(right.comment.createdAt) -
        Date.parse(left.comment.createdAt) ||
      right.comment.id - left.comment.id,
  );
  return candidates[0];
}

export function renderHandoffClaim(claim: HandoffClaim): string {
  return [
    encodeArtifact("handoff-claim", claim),
    "",
    "## Handoff claimed",
    "",
    `Pack comment ${claim.packCommentId} is held by \`${claim.actor}\` with nonce \`${claim.nonce}\`, claimed at ${claim.createdAt}.`,
    "",
    "A successor with another nonce must stop and tell the owner before continuing.",
  ].join("\n");
}

export interface SelectedHandoffClaim {
  claim: HandoffClaim;
  comment: GitHubComment;
}

export function selectHandoffClaim(
  comments: readonly GitHubComment[],
  selected: SelectedPack,
  trusted: ReadonlySet<string>,
): SelectedHandoffClaim | undefined {
  const candidates: SelectedHandoffClaim[] = [];
  for (const comment of comments) {
    if (!trusted.has(comment.author)) continue;
    const claim = decodeArtifact(comment.body, "handoff-claim");
    if (claim === undefined) continue;
    if (claim.issue !== selected.pack.issue || claim.actor !== comment.author) {
      throw new OutcomeError(
        "MALFORMED",
        "Handoff claim identity does not match its comment",
      );
    }
    if (claim.packCommentId !== selected.comment.id) continue;
    if (comment.id <= selected.comment.id) continue;
    candidates.push({ claim, comment });
  }
  // The first trusted claim holds the pack, even if a later session races it.
  candidates.sort(
    (left, right) =>
      Date.parse(left.comment.createdAt) -
        Date.parse(right.comment.createdAt) ||
      left.comment.id - right.comment.id,
  );
  return candidates[0];
}

export function handoffHolder(selected: SelectedHandoffClaim) {
  return {
    actor: selected.claim.actor,
    nonce: selected.claim.nonce,
    createdAt: selected.claim.createdAt,
    commentId: selected.comment.id,
  };
}
