import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import { CLI_VERSION } from "./version.js";
import { COPILOT_MIN_AI_CREDITS } from "./runtime-policy.js";
import { aliasableLifecycleStates, lifecycleStates } from "./lifecycle.js";
import { matchesAny } from "./pattern.js";

const statusAliasesSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(43)
      .refine(
        (suffix) => suffix.trim() === suffix && !/\p{Cc}/u.test(suffix),
        "Status alias must be a nonempty label suffix without surrounding whitespace or control characters",
      )
      .refine(
        (suffix) =>
          !(lifecycleStates as readonly string[]).includes(
            suffix.toLowerCase(),
          ),
        "Status alias must not equal a canonical lifecycle state",
      ),
    z.enum(aliasableLifecycleStates),
  )
  .superRefine((aliases, refinement) => {
    const names = new Set<string>();
    const targets = new Set<string>();
    for (const [alias, target] of Object.entries(aliases)) {
      const name = alias.toLowerCase();
      if (names.has(name)) {
        refinement.addIssue({
          code: "custom",
          path: [alias],
          message: "Status alias names must be unique ignoring case",
        });
      }
      names.add(name);
      if (targets.has(target)) {
        refinement.addIssue({
          code: "custom",
          path: [alias],
          message: `Only one status alias may target ${target}`,
        });
      }
      targets.add(target);
    }
  });

const commandSchema = z
  .object({
    run: z.array(z.string().min(1)).min(1),
    timeoutSeconds: z.number().int().positive().max(86_400).default(900),
    when: z.enum(["always", "changed", "manual"]).default("always"),
    paths: z.array(z.string().min(1)).min(1).default(["**"]),
    required: z.boolean().default(true),
  })
  .strict();

const worktreeSetupSchema = z
  .object({
    run: z.array(z.string().min(1)).min(1),
    paths: z.array(z.string().min(1)).min(1),
    timeoutSeconds: z.number().int().positive().max(86_400).default(900),
  })
  .strict();

const formatOnCommitSchema = z
  .object({
    run: z.array(z.string().min(1)).min(1),
    timeoutSeconds: z.number().int().positive().max(86_400).default(900),
  })
  .strict();

const reviewNamespaceSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    paths: z.array(z.string().min(1)).min(1),
    required: z.boolean().default(true),
  })
  .strict();

const actorListSchema = z.array(z.string().min(1)).default([]);

const readingPathSchema = z
  .string()
  .min(1)
  .regex(/^(?!\/|[A-Za-z]:)(?!.*[\\\0\r\n?#])[^/]+(?:\/[^/]+)*$/)
  .refine(
    (value) =>
      !value.split("/").some((part) => [".", "..", ".git"].includes(part)),
    "Reading paths must be repository-relative files outside .git",
  );

const readingPathsSchema = z
  .array(readingPathSchema)
  .min(1)
  .refine(
    (paths) => new Set(paths).size === paths.length,
    "Duplicate reading paths",
  );

const rolesSchema = z
  .object({
    triagers: actorListSchema,
    planners: actorListSchema,
    planCheckers: actorListSchema,
    builders: actorListSchema,
    reviewers: actorListSchema,
    ciHealers: actorListSchema,
    shippers: actorListSchema,
    deployers: actorListSchema,
    releasers: actorListSchema,
  })
  .strict();

export const PipelineConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    pipelineVersion: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    project: z
      .object({
        name: z.string().min(1).max(100),
        defaultBranch: z.string().min(1).default("main"),
        repository: z
          .string()
          .regex(/^[^/\s]+\/[^/\s]+$/)
          .optional(),
      })
      .strict(),
    lifecycle: z
      .object({ statusAliases: statusAliasesSchema.optional() })
      .strict()
      .optional(),
    commands: z
      .record(z.string().regex(/^[a-z][a-z0-9:-]*$/), commandSchema)
      .default({}),
    worktreeSetup: worktreeSetupSchema.optional(),
    formatOnCommit: formatOnCommitSchema.optional(),
    readFirst: readingPathsSchema.optional(),
    externalSpecifications: z
      .array(
        z
          .object({
            repository: z
              .string()
              .regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/),
            ref: z
              .string()
              .min(1)
              .regex(/^[^\s\0?#]+$/)
              .default("main"),
            paths: readingPathsSchema,
          })
          .strict(),
      )
      .min(1)
      .refine(
        (sources) =>
          new Set(sources.map((source) => source.repository.toLowerCase()))
            .size === sources.length,
        "Duplicate external specification repositories",
      )
      .optional(),
    reviews: z
      .object({
        namespaces: z.array(reviewNamespaceSchema).min(1),
        governedRoots: z
          .array(z.string().min(1))
          .min(1, "Governed roots must not be empty")
          .refine(
            (roots) => matchesAny(roots, ".agent-pipeline.yml"),
            "Governed roots must match .agent-pipeline.yml",
          )
          .optional(),
      })
      .strict(),
    github: z
      .object({
        requiredChecks: z.array(z.string().min(1)).default([]),
        humanApprovers: z.array(z.string().min(1)).default([]),
      })
      .strict(),
    roles: rolesSchema,
    authentication: z
      .object({
        mode: z.enum(["strict", "shared-login"]),
      })
      .strict()
      .optional(),
    issuePolicy: z
      .object({
        allowAgentClose: z.boolean().default(false),
        claimTtlSeconds: z.number().int().min(60).max(86_400).default(900),
        maxClockSkewSeconds: z.number().int().min(0).max(300).default(30),
      })
      .strict()
      .default({
        allowAgentClose: false,
        claimTtlSeconds: 900,
        maxClockSkewSeconds: 30,
      }),
    spendLimits: z
      .object({
        laneAiCredits: z.number().positive().default(2_000),
        builderAiCredits: z.number().min(COPILOT_MIN_AI_CREDITS).optional(),
        reviewerAiCredits: z.number().min(COPILOT_MIN_AI_CREDITS).optional(),
      })
      .strict()
      .default({ laneAiCredits: 2_000 }),
    retryBudgets: z
      .object({
        repairRounds: z
          .number()
          .int()
          .min(1)
          .max(Number.MAX_SAFE_INTEGER)
          .default(3),
        machineryLaps: z
          .number()
          .int()
          .min(1)
          .max(Number.MAX_SAFE_INTEGER)
          .default(3),
      })
      .strict()
      .default({ repairRounds: 3, machineryLaps: 3 }),
    pullRequestPolicy: z
      .object({
        requireIndependentReview: z.literal(true).default(true),
        requireResolvedConversations: z.boolean().default(true),
      })
      .strict()
      .default({
        requireIndependentReview: true,
        requireResolvedConversations: true,
      }),
    /**
     * Routes a small, low-risk diff to a reduced review. `enabled` defaults to
     * FALSE: a gate is never lightened by upgrading the CLI, only by a
     * repository saying so out loud.
     */
    trivialTier: z
      .object({
        enabled: z.boolean().default(false),
        namespace: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,62}$/)
          .optional(),
        maxFiles: z.number().int().min(1).max(100).default(3),
        maxLines: z.number().int().min(1).max(10_000).default(40),
        neverTrivial: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .default({
        enabled: false,
        maxFiles: 3,
        maxLines: 40,
        neverTrivial: [],
      }),
    controlPlanePaths: z.array(z.string().min(1)).min(1),
    highRiskPaths: z.array(z.string().min(1)).default([]),
    merge: z
      .object({
        strategy: z.enum(["merge", "squash", "rebase"]).default("squash"),
        requireQueue: z.boolean().default(false),
      })
      .strict(),
    ciHealing: z
      .object({
        flakyChecks: z.array(z.string().min(1)).default([]),
        optionalGatingChecks: z.array(z.string().min(1)).default([]),
        maxReruns: z.number().int().min(0).max(10).default(1),
      })
      .strict()
      .default({
        flakyChecks: [],
        optionalGatingChecks: [],
        maxReruns: 1,
      }),
    deployment: z
      .object({
        evidenceChecks: z.array(z.string().min(1)).default([]),
        healthChecks: z.array(z.string().min(1)).default([]),
        environment: z.string().min(1).default("production"),
        trustedActors: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .default({
        evidenceChecks: [],
        healthChecks: [],
        environment: "production",
        trustedActors: [],
      }),
    release: z
      .object({
        requireHumanAuthorization: z.literal(true).default(true),
        authorizationLabel: z.string().min(1).default("release:authorized"),
      })
      .strict()
      .default({
        requireHumanAuthorization: true,
        authorizationLabel: "release:authorized",
      }),
  })
  .strict()
  .superRefine((config, refinement) => {
    const knownChecks = new Set([
      ...config.github.requiredChecks,
      ...config.ciHealing.optionalGatingChecks,
    ]);
    for (const check of config.ciHealing.flakyChecks) {
      if (!knownChecks.has(check)) {
        refinement.addIssue({
          code: "custom",
          path: ["ciHealing", "flakyChecks"],
          message: `Flaky check is not gating: ${check}`,
        });
      }
    }
    if (config.trivialTier.enabled) {
      const declared = config.trivialTier.namespace;
      if (declared === undefined) {
        refinement.addIssue({
          code: "custom",
          path: ["trivialTier", "namespace"],
          message: "An enabled trivial tier must name its review namespace",
        });
      } else if (
        !config.reviews.namespaces.some(
          (namespace) => namespace.name === declared,
        )
      ) {
        refinement.addIssue({
          code: "custom",
          path: ["trivialTier", "namespace"],
          message: `Trivial-tier namespace is not a declared review namespace: ${declared}`,
        });
      }
    }
    const actorRoles = Object.values(config.roles).flat();
    if (
      config.authentication?.mode !== "shared-login" &&
      new Set(actorRoles).size !== actorRoles.length
    ) {
      refinement.addIssue({
        code: "custom",
        path: ["roles"],
        message: "An actor may hold only one autonomous role",
      });
    }
    if (
      config.authentication?.mode !== "shared-login" &&
      config.github.humanApprovers.some((actor) => actorRoles.includes(actor))
    ) {
      refinement.addIssue({
        code: "custom",
        path: ["github", "humanApprovers"],
        message: "Human approvers must be distinct from autonomous role actors",
      });
    }
    if (!config.reviews.namespaces.some((namespace) => namespace.required)) {
      refinement.addIssue({
        code: "custom",
        path: ["reviews", "namespaces"],
        message: "At least one independent review namespace must be required",
      });
    }
  });

export type PipelineConfig = z.infer<typeof PipelineConfigSchema>;

/**
 * The published contract schema. `$id` is a URN rather than a URL on purpose:
 * this package is private, so an `https://` id would promise a document nobody
 * can fetch. The trailing segment is the adapter's `schemaVersion`, so the
 * identity changes when the contract's shape does.
 *
 * The integrity workflow requires `$id` and `$schema` on every published
 * schema, and it is declared here rather than in the generator so the runtime
 * export and the committed file cannot disagree.
 */
export const pipelineConfigJsonSchema = {
  $id: "urn:ai-native-pipeline:pipeline-config:1",
  ...z.toJSONSchema(PipelineConfigSchema, {
    target: "draft-2020-12",
    io: "input",
  }),
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

export function configDigest(config: PipelineConfig): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(config)))
    .digest("hex");
}

export interface LoadedConfig {
  path: string;
  config: PipelineConfig;
}

export function parseConfigText(
  text: string,
  source = ".agent-pipeline.yml",
): PipelineConfig {
  let document: unknown;
  try {
    document = YAML.parse(text, {
      maxAliasCount: 20,
      strict: true,
      uniqueKeys: true,
    });
  } catch (error) {
    throw new OutcomeError("CONFIG_INVALID", `Invalid YAML in ${source}`, {
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  const result = PipelineConfigSchema.safeParse(document);
  if (!result.success) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      `Configuration failed validation: ${source}`,
      {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    );
  }
  return result.data;
}

export async function loadConfig(
  cwd: string,
  configPath = ".agent-pipeline.yml",
): Promise<LoadedConfig> {
  const absolutePath = path.resolve(cwd, configPath);
  let text: string;
  try {
    text = await readFile(absolutePath, "utf8");
  } catch (error) {
    throw new OutcomeError(
      "NOT_FOUND",
      `Configuration not found: ${absolutePath}`,
      {
        detail: error instanceof Error ? error.message : String(error),
      },
    );
  }
  return { path: absolutePath, config: parseConfigText(text, absolutePath) };
}

export function createDefaultConfig(
  projectName: string,
  repository?: string,
): PipelineConfig {
  return PipelineConfigSchema.parse({
    schemaVersion: 1,
    pipelineVersion: CLI_VERSION,
    project: {
      name: projectName,
      defaultBranch: "main",
      ...(repository ? { repository } : {}),
    },
    commands: {},
    reviews: {
      namespaces: [{ name: "general", paths: ["**"], required: true }],
    },
    github: { requiredChecks: [], humanApprovers: [] },
    roles: {
      triagers: [],
      planners: [],
      planCheckers: [],
      builders: [],
      reviewers: [],
      ciHealers: [],
      shippers: [],
      deployers: [],
      releasers: [],
    },
    issuePolicy: {
      allowAgentClose: false,
      claimTtlSeconds: 900,
      maxClockSkewSeconds: 30,
    },
    pullRequestPolicy: {
      requireIndependentReview: true,
      requireResolvedConversations: true,
    },
    trivialTier: {
      enabled: false,
      maxFiles: 3,
      maxLines: 40,
      neverTrivial: [],
    },
    controlPlanePaths: [
      ".agent-pipeline.yml",
      ".github/**",
      "CLAUDE.md",
      "docs/adr/**",
    ],
    highRiskPaths: [],
    merge: { strategy: "squash", requireQueue: false },
    ciHealing: { flakyChecks: [], optionalGatingChecks: [], maxReruns: 1 },
    deployment: {
      evidenceChecks: [],
      healthChecks: [],
      environment: "production",
      trustedActors: [],
    },
    release: {
      requireHumanAuthorization: true,
      authorizationLabel: "release:authorized",
    },
  });
}

export function configToYaml(config: PipelineConfig): string {
  return YAML.stringify(config, { lineWidth: 0 });
}
