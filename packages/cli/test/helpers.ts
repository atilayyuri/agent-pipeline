import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  configToYaml,
  createDefaultConfig,
  type PipelineConfig,
} from "../src/config.js";
import type { ProcessResult } from "../src/process.js";
import type { ProcessRequest, ProcessRunner } from "../src/process.js";

export function result(stdout = "", exitCode = 0, stderr = ""): ProcessResult {
  return { exitCode, stdout, stderr, signal: null, timedOut: false };
}

export class RoutingRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];

  constructor(
    private readonly route: (
      request: ProcessRequest,
      index: number,
    ) => ProcessResult | Promise<ProcessResult>,
  ) {}

  run(request: ProcessRequest): Promise<ProcessResult> {
    const index = this.requests.length;
    this.requests.push(request);
    // Response formatting does not change an API endpoint's fixture route.
    const routed =
      request.command === "gh" && request.args?.at(-1) === "--include"
        ? { ...request, args: request.args.slice(0, -1) }
        : request;
    return Promise.resolve(this.route(routed, index));
  }
}

export function testConfig(
  overrides: Partial<PipelineConfig> = {},
): PipelineConfig {
  const base = createDefaultConfig("fixture", "owner/repo");
  return {
    ...base,
    github: {
      requiredChecks: ["test"],
      humanApprovers: ["human"],
    },
    roles: {
      triagers: ["triager"],
      planners: ["planner"],
      planCheckers: ["plan-checker"],
      builders: ["builder"],
      reviewers: ["reviewer"],
      ciHealers: ["ci-healer"],
      shippers: ["shipper"],
      deployers: ["deployer"],
      releasers: ["releaser"],
    },
    issuePolicy: {
      allowAgentClose: false,
      claimTtlSeconds: 900,
      maxClockSkewSeconds: 30,
    },
    reviews: {
      namespaces: [
        { name: "source", paths: ["src/**"], required: true },
        {
          name: "control",
          paths: [".agent-pipeline.yml", ".github/**"],
          required: true,
        },
      ],
    },
    ...overrides,
  };
}

export async function workspace(name: string): Promise<string> {
  const directory = path.resolve("test", ".work", `${name}-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  return directory;
}

export async function cleanup(directory: string): Promise<void> {
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}

export async function writeConfig(
  directory: string,
  config = testConfig(),
): Promise<void> {
  await writeFile(
    path.join(directory, ".agent-pipeline.yml"),
    configToYaml(config),
  );
}
