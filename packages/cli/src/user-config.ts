import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";

const handleSchema = z.string().regex(/^@?[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);

const projectSchema = z
  .object({
    repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    path: z.string().min(1).optional(),
    initiative: z.string().min(1).max(100).optional(),
  })
  .strict();

export const UserConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    orchestrator: handleSchema,
    globalDecisions: z.string().min(1).optional(),
    projects: z.array(projectSchema).default([]),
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
  });

export type UserConfig = z.infer<typeof UserConfigSchema>;
export type UserProject = z.infer<typeof projectSchema>;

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
    });
  } catch (error) {
    throw new OutcomeError("CONFIG_INVALID", `Invalid YAML in ${source}`, {
      detail: error instanceof Error ? error.message : String(error),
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
          message: issue.message,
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
