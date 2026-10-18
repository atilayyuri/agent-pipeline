import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import { RuntimePolicySchema } from "./runtime-policy.js";

const handleSchema = z.string().regex(/^@?[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);

export const pipelineRoles = [
  "triager",
  "planner",
  "plan-checker",
  "builder",
  "reviewer",
  "ci-healer",
  "shipper",
  "deployer",
  "releaser",
] as const;

export type PipelineRole = (typeof pipelineRoles)[number];
export type CredentialRole = PipelineRole | "operator" | "orchestrator";

const reservedTokenEnvironment =
  /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_HOST|GH_CONFIG_DIR|GIT_.*|COPILOT_.*|CLAUDE_.*|ANTHROPIC_.*|OPENAI_.*|AWS_.*|AZURE_.*|GOOGLE_.*|VERTEX_.*|NODE_.*|PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|TMP|TEMP|XDG_.*|LANG|LC_.*|TERM|COLORTERM|NO_COLOR|CI|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|AGENT_PIPELINE_(?:ROLE|CONFIG_HOME|DECISIONS|ISSUE|PR|LANE_NONCE|WORKTREE|STAGE_DIRECTORY|READING_DIRECTORY|BUNDLE_ROOT|REVIEW_DIRECTORY|REVIEW_DIFF|EPIC|BRANCH|RANGE_.*|MANAGED.*|WORKER.*))$/i;

const credentialReferenceSchema = z
  .object({
    actor: handleSchema,
    tokenEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .refine((name) => !/^(?:gh[pousr]_|github_pat_)/i.test(name), {
        message:
          "Reference an environment variable name; do not place a token in user configuration",
      })
      .refine((name) => !reservedTokenEnvironment.test(name), {
        message:
          "Use a role-specific environment variable, not a runtime or service authentication variable",
      }),
  })
  .strict();

const credentialsSchema = z
  .object({
    triager: credentialReferenceSchema.optional(),
    planner: credentialReferenceSchema.optional(),
    "plan-checker": credentialReferenceSchema.optional(),
    builder: credentialReferenceSchema.optional(),
    reviewer: credentialReferenceSchema.optional(),
    "ci-healer": credentialReferenceSchema.optional(),
    shipper: credentialReferenceSchema.optional(),
    deployer: credentialReferenceSchema.optional(),
    releaser: credentialReferenceSchema.optional(),
    operator: credentialReferenceSchema.optional(),
    orchestrator: credentialReferenceSchema.optional(),
  })
  .strict();

const projectSchema = z
  .object({
    repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    path: z.string().min(1).optional(),
    initiative: z.string().min(1).max(100).optional(),
    authProfile: z.string().min(1).optional(),
  })
  .strict();

export const UserConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    orchestrator: handleSchema,
    globalDecisions: z.string().min(1).optional(),
    projects: z.array(projectSchema).default([]),
    credentials: credentialsSchema.optional(),
    runtimePolicy: RuntimePolicySchema.optional(),
    sweep: z
      .object({
        parkedAfterDays: z.number().int().min(1).max(365).optional(),
      })
      .strict()
      .optional(),
    authProfiles: z
      .record(
        z.string().min(1),
        z.discriminatedUnion("mode", [
          z
            .object({
              mode: z.literal("strict"),
              credentials: credentialsSchema,
            })
            .strict(),
          z
            .object({
              mode: z.literal("shared-login"),
              actor: handleSchema,
              source: z.enum(["gh-login", "token-env"]),
              tokenEnv: credentialReferenceSchema.shape.tokenEnv.optional(),
            })
            .strict(),
        ]),
      )
      .optional(),
  })
  .strict()
  .superRefine((value, refinement) => {
    const repositories = value.projects.map((project) => project.repository);
    if (new Set(repositories).size !== repositories.length) {
      refinement.addIssue({
        code: "custom",
        path: ["projects"],
        message: "A repository may appear only once in the project registry",
      });
    }
    const actors = new Set<string>();
    const bindings = new Set<string>();
    for (const [role, credential] of Object.entries(value.credentials ?? {})) {
      if (credential === undefined) continue;
      const actor = normalizeHandle(credential.actor).toLowerCase();
      if (
        actors.has(actor) ||
        (role !== "operator" &&
          role !== "orchestrator" &&
          actor === normalizeHandle(value.orchestrator).toLowerCase())
      ) {
        refinement.addIssue({
          code: "custom",
          path: ["credentials", role, "actor"],
          message:
            "Autonomous roles and the human orchestrator must use distinct GitHub actors",
        });
      }
      if (bindings.has(credential.tokenEnv)) {
        refinement.addIssue({
          code: "custom",
          path: ["credentials", role, "tokenEnv"],
          message:
            "Each role must use a distinct credential environment binding",
        });
      }
      actors.add(actor);
      bindings.add(credential.tokenEnv);
    }
    for (const [name, profile] of Object.entries(value.authProfiles ?? {})) {
      if (profile.mode === "shared-login") {
        if (
          (profile.source === "token-env") !==
          (profile.tokenEnv !== undefined)
        ) {
          refinement.addIssue({
            code: "custom",
            path: ["authProfiles", name],
            message:
              "token-env requires tokenEnv; gh-login must not specify tokenEnv",
          });
        }
      } else {
        const references = Object.values(profile.credentials).filter(
          (value) => value !== undefined,
        );
        const handles = references.map((reference) =>
          normalizeHandle(reference.actor).toLowerCase(),
        );
        const tokens = references.map((reference) => reference.tokenEnv);
        if (
          new Set(handles).size !== handles.length ||
          new Set(tokens).size !== tokens.length ||
          Object.entries(profile.credentials).some(
            ([role, reference]) =>
              role !== "operator" &&
              role !== "orchestrator" &&
              reference !== undefined &&
              normalizeHandle(reference.actor).toLowerCase() ===
                normalizeHandle(value.orchestrator).toLowerCase(),
          )
        ) {
          refinement.addIssue({
            code: "custom",
            path: ["authProfiles", name],
            message:
              "Strict profiles require distinct role actors, token bindings, and operator identity",
          });
        }
      }
    }
    for (const [index, project] of value.projects.entries()) {
      if (
        project.authProfile !== undefined &&
        value.authProfiles?.[project.authProfile] === undefined
      ) {
        refinement.addIssue({
          code: "custom",
          path: ["projects", index, "authProfile"],
          message: "Project references an unknown auth profile",
        });
      }
    }
  });

export type UserConfig = z.infer<typeof UserConfigSchema>;
export type UserProject = z.infer<typeof projectSchema>;
export type RoleCredentialReference = z.infer<typeof credentialReferenceSchema>;

export const userConfigJsonSchema = z.toJSONSchema(UserConfigSchema, {
  target: "draft-2020-12",
  io: "input",
});

export interface LoadedUserConfig {
  path: string;
  config: UserConfig;
}

/**
 * Resolution order is explicit so that a machine with two homes cannot silently
 * pick the wrong one: the env override wins, then XDG, then the POSIX default.
 */
export function userConfigPath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = environment.AGENT_PIPELINE_CONFIG_HOME;
  if (override !== undefined && override !== "") {
    return path.join(override, "config.yml");
  }
  const xdg = environment.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg !== "") {
    return path.join(xdg, "agent-pipeline", "config.yml");
  }
  return path.join(homedir(), ".config", "agent-pipeline", "config.yml");
}

export function parseUserConfigText(text: string, source: string): UserConfig {
  let document: unknown;
  try {
    document = YAML.parse(text, {
      maxAliasCount: 20,
      strict: true,
      uniqueKeys: true,
      prettyErrors: false,
    });
  } catch (error) {
    throw new OutcomeError("CONFIG_INVALID", `Invalid YAML in ${source}`, {
      detail:
        error instanceof YAML.YAMLParseError
          ? { code: error.code, position: error.pos }
          : "Could not parse user configuration",
    });
  }
  const result = UserConfigSchema.safeParse(document);
  if (!result.success) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      `User configuration failed validation: ${source}`,
      {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message:
            issue.code === "unrecognized_keys"
              ? "Unrecognized configuration field"
              : issue.message,
        })),
      },
    );
  }
  return result.data;
}

/**
 * Absent user configuration is a proven negative, never a failure: the pipeline
 * runs per-repository without it. A file that exists and does not parse IS a
 * failure, because a misconfigured orchestrator identity must not read as none.
 */
export async function loadUserConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LoadedUserConfig | undefined> {
  const target = userConfigPath(environment);
  let text: string;
  try {
    text = await readFile(target, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new OutcomeError(
      "UNKNOWN",
      `User configuration could not be read: ${target}`,
      { detail: error instanceof Error ? error.message : String(error) },
    );
  }
  return { path: target, config: parseUserConfigText(text, target) };
}

export function normalizeHandle(handle: string): string {
  return handle.startsWith("@") ? handle.slice(1) : handle;
}

export function createDefaultUserConfig(orchestrator: string): UserConfig {
  return UserConfigSchema.parse({
    schemaVersion: 1,
    orchestrator: normalizeHandle(orchestrator),
    projects: [],
  });
}

export function userConfigToYaml(config: UserConfig): string {
  return YAML.stringify(config, { lineWidth: 0 });
}

export function findProject(
  config: UserConfig,
  repository: string,
): UserProject | undefined {
  return config.projects.find((project) => project.repository === repository);
}
