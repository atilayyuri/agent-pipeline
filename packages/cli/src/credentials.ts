import path from "node:path";
import { isTransientGitHubFailure } from "./github.js";
import { gitHubRateLimit, stripResponseHeaders } from "./rate-limit.js";
import { OutcomeError } from "./outcome.js";
import { retryTransient } from "./transient-retry.js";
import type {
  ProcessRequest,
  ProcessResult,
  ProcessRunner,
} from "./process.js";
import {
  normalizeHandle,
  UserConfigSchema,
  type CredentialRole,
  type UserConfig,
} from "./user-config.js";

export { pipelineRoles } from "./user-config.js";
export type { CredentialRole, PipelineRole } from "./user-config.js";

type Environment = Readonly<Record<string, string | undefined>>;
declare const credentialBrand: unique symbol;

export interface RoleCredential {
  readonly role: CredentialRole;
  readonly actor: string;
  readonly tokenEnv: string;
  readonly mode?: "strict" | "shared-login";
  readonly [credentialBrand]: true;
}

const runtimeEnvironmentNames = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "AGENT_PIPELINE_CONFIG_HOME",
  "AGENT_PIPELINE_DECISIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

/**
 * Only native Claude service authentication and persisted HOME/XDG logins are
 * inherited. Copilot uses its persisted service login, not ambient GitHub PATs.
 * NODE_OPTIONS, Git overrides, SSH agents and arbitrary secrets are excluded.
 */
export const workerEnvironmentNames = [
  ...runtimeEnvironmentNames,
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "COPILOT_HOME",
  "COPILOT_TASK_WAIT_TIMEOUT_SECONDS",
] as const;

const ambientTokenNames = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "COPILOT_GITHUB_TOKEN",
] as const;

const workerRequestEnvironmentNames = [
  "AGENT_PIPELINE_CHANGED_FILES",
  "AGENT_PIPELINE_WORKER_RUN_ID",
  "AGENT_PIPELINE_ISSUE",
  "AGENT_PIPELINE_PR",
  "AGENT_PIPELINE_LANE_NONCE",
  "AGENT_PIPELINE_WORKTREE",
  "AGENT_PIPELINE_STAGE_DIRECTORY",
  "AGENT_PIPELINE_READING_DIRECTORY",
  "AGENT_PIPELINE_BUNDLE_ROOT",
  "AGENT_PIPELINE_REVIEW_DIRECTORY",
  "AGENT_PIPELINE_REVIEW_DIFF",
  "AGENT_PIPELINE_EPIC",
  "AGENT_PIPELINE_BRANCH",
  "AGENT_PIPELINE_RANGE_BASE",
  "AGENT_PIPELINE_RANGE_HEAD",
  "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
] as const;

const gitEnvironmentNames = ["GIT_CONFIG_GLOBAL"] as const;
const gitAuthenticationKeyPattern =
  "^(credential(\\..*)?\\.helper|http(\\..*)?\\.extraheader|url\\..*\\.(insteadof|pushinsteadof))$";
const githubCredentialHelper = [
  "!f() {",
  "protocol=; host=;",
  'while IFS= read -r line && [ -n "$line" ]; do',
  'case "$line" in protocol=*) protocol=${line#protocol=} ;; host=*) host=${line#host=} ;; esac;',
  "done;",
  '[ "$protocol" = https ] && [ "$host" = github.com ] || return 1;',
  'printf "protocol=https\\nhost=github.com\\n\\n" | gh auth git-credential "$@";',
  "}; f",
].join(" ");

interface CredentialSecret {
  token: string;
  tokenNames: ReadonlySet<string>;
  redactions: readonly string[];
  runtimeEnvironment: Environment;
}

const credentialSecrets = new WeakMap<RoleCredential, CredentialSecret>();
const scopedRunners = new WeakMap<ProcessRunner, RoleCredential>();

function rememberServiceCredentials(
  secret: CredentialSecret,
  environment: Environment,
): void {
  secret.redactions = [
    ...new Set([
      ...secret.redactions,
      ...workerEnvironmentNames
        .filter((name) => /KEY|TOKEN|AUTH/.test(name))
        .map((name) => environment[name])
        .filter(
          (value): value is string => value !== undefined && value !== "",
        ),
    ]),
  ].sort((left, right) => right.length - left.length);
}

function secretFor(credential: RoleCredential): CredentialSecret {
  const secret = credentialSecrets.get(credential);
  if (secret === undefined) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Resolve an explicit role credential before using a scoped runner",
    );
  }
  return secret;
}

function selectEnvironment(
  environment: Environment,
  names: readonly string[],
  excluded: ReadonlySet<string> = new Set(),
): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = environment[name];
      return value === undefined || excluded.has(name) ? [] : [[name, value]];
    }),
  );
}

export function resolveRoleCredential(
  role: CredentialRole,
  config: UserConfig | undefined,
  environment: Environment = process.env,
  selection?: {
    reference: { actor: string; tokenEnv: string };
    mode: "shared-login";
  },
): RoleCredential {
  if (config === undefined) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      `Configure credentials.${role}.actor and credentials.${role}.tokenEnv in the user configuration before starting a managed role`,
    );
  }
  const parsed = UserConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      "Invalid user credential configuration; validate the role actors and environment references",
    );
  }
  const reference = selection?.reference ?? parsed.data.credentials?.[role];
  if (reference === undefined) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      `Configure credentials.${role}.actor and credentials.${role}.tokenEnv; ambient GitHub authentication is not used for managed roles`,
    );
  }
  const token = Object.hasOwn(environment, reference.tokenEnv)
    ? environment[reference.tokenEnv]
    : undefined;
  if (
    typeof token !== "string" ||
    token.trim() === "" ||
    token !== token.trim() ||
    /[\r\n\0]/.test(token)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      `Set ${reference.tokenEnv} to the credential for ${reference.actor} before running the ${role} role; no ambient-token fallback is allowed`,
    );
  }
  const references = Object.entries(parsed.data.credentials ?? {});
  for (const [otherRole, other] of references) {
    if (
      selection === undefined &&
      otherRole !== role &&
      other !== undefined &&
      environment[other.tokenEnv] === token
    ) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        `The ${role} and ${otherRole} roles resolve to the same credential; supply distinct role credentials`,
      );
    }
  }
  const tokenNames = new Set<string>([
    ...ambientTokenNames,
    reference.tokenEnv,
    ...Object.values(parsed.data.authProfiles ?? {}).flatMap((profile) =>
      profile.mode === "shared-login"
        ? profile.tokenEnv === undefined
          ? []
          : [profile.tokenEnv]
        : Object.values(profile.credentials).flatMap((value) =>
            value === undefined ? [] : [value.tokenEnv],
          ),
    ),
    ...references.flatMap(([, value]) =>
      value === undefined ? [] : [value.tokenEnv],
    ),
  ]);
  const redactions = [
    ...new Set(
      [
        ...tokenNames,
        ...workerEnvironmentNames.filter((name) => /KEY|TOKEN|AUTH/.test(name)),
      ]
        .map((name) => environment[name])
        .filter(
          (value): value is string => value !== undefined && value !== "",
        ),
    ),
  ].sort((left, right) => right.length - left.length);
  const credential = Object.freeze({
    role,
    actor: normalizeHandle(reference.actor),
    tokenEnv: reference.tokenEnv,
    ...(selection === undefined ? {} : { mode: selection.mode }),
  }) as RoleCredential;
  credentialSecrets.set(credential, {
    token,
    tokenNames,
    redactions,
    runtimeEnvironment: Object.freeze(
      selectEnvironment(
        environment,
        [...workerEnvironmentNames, ...gitEnvironmentNames],
        tokenNames,
      ),
    ),
  });
  return credential;
}

export async function resolveRepositoryCredential(
  role: CredentialRole,
  config: UserConfig | undefined,
  repository: string,
  runner: ProcessRunner,
  cwd: string,
  environment: Environment = process.env,
): Promise<RoleCredential> {
  const project = config?.projects.find(
    (project) => project.repository.toLowerCase() === repository.toLowerCase(),
  );
  if (project?.authProfile === undefined) {
    if (config?.authProfiles !== undefined) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Bind this repository to an explicit authProfile; no cross-profile fallback is allowed",
      );
    }
    return resolveRoleCredential(role, config, environment);
  }
  const profile = config?.authProfiles?.[project.authProfile];
  if (profile === undefined || config === undefined) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      "Repository auth profile does not exist",
    );
  }
  if (profile.mode === "strict") {
    return resolveRoleCredential(
      role,
      { ...config, credentials: profile.credentials },
      environment,
    );
  }
  const tokenEnv = profile.tokenEnv ?? "PIPELINE_SELECTED_LOGIN_TOKEN";
  let token = environment[tokenEnv];
  if (profile.source === "gh-login") {
    if (environment.AGENT_PIPELINE_ROLE !== undefined) {
      if (token === undefined) {
        throw new OutcomeError(
          "UNAUTHORIZED",
          "Managed worker is missing its selected repository credential",
        );
      }
    } else {
      try {
        const result = await runner.run({
          command: "gh",
          args: [
            "auth",
            "token",
            "--hostname",
            "github.com",
            "--user",
            normalizeHandle(profile.actor),
          ],
          cwd,
          env: {
            ...selectEnvironment(environment, runtimeEnvironmentNames),
            GH_PROMPT_DISABLED: "1",
          },
          inheritEnv: [],
          timeoutMs: 10_000,
          maxOutputBytes: 4096,
        });
        if (result.exitCode !== 0 || result.timedOut) {
          throw new Error("unavailable");
        }
        token = result.stdout.trim();
      } catch {
        throw new OutcomeError(
          "UNAUTHORIZED",
          "Selected GitHub login is unavailable; authenticate the expected account without switching profiles",
        );
      }
    }
  }
  return resolveRoleCredential(
    role,
    config,
    { ...environment, [tokenEnv]: token },
    {
      mode: "shared-login",
      reference: { actor: profile.actor, tokenEnv },
    },
  );
}

export function createWorkerEnvironment(
  credential: RoleCredential,
  environment: Environment = secretFor(credential).runtimeEnvironment,
): Record<string, string> {
  const secret = secretFor(credential);
  rememberServiceCredentials(secret, environment);
  return {
    ...selectEnvironment(
      environment,
      workerEnvironmentNames,
      secret.tokenNames,
    ),
    AGENT_PIPELINE_ROLE: credential.role,
    [credential.tokenEnv]: secret.token,
  };
}

export function redactCredentialText(
  text: string,
  credential: RoleCredential,
): string {
  return secretFor(credential).redactions.reduce(
    (value, token) => value.split(token).join("[REDACTED]"),
    text,
  );
}

function redactDiagnostic(
  value: unknown,
  credential: RoleCredential,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") return redactCredentialText(value, credential);
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry: unknown) =>
      redactDiagnostic(entry, credential, seen),
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactCredentialText(key, credential),
      redactDiagnostic(entry, credential, seen),
    ]),
  );
}

export function redactCredentialError(
  error: unknown,
  credential: RoleCredential,
): Error {
  if (error instanceof OutcomeError) {
    return new OutcomeError(
      error.outcome.code,
      redactCredentialText(error.message, credential),
      redactDiagnostic(error.outcome.data, credential),
      error.outcome.retryable,
    );
  }
  if (!(error instanceof Error) && typeof error !== "string") {
    return new OutcomeError(
      "COMMAND_FAILED",
      "Credential-scoped process failed with a non-error rejection",
      { detail: redactDiagnostic(error, credential) },
    );
  }
  const sanitized = new Error(
    error instanceof Error
      ? redactCredentialText(error.message, credential)
      : redactCredentialText(error, credential),
  );
  if (error instanceof Error) {
    sanitized.name = redactCredentialText(error.name, credential);
    if (error.stack !== undefined) {
      sanitized.stack = redactCredentialText(error.stack, credential);
    }
  }
  return sanitized;
}

function scopedRequest(
  request: ProcessRequest,
  credential: RoleCredential,
  authenticationKeys: readonly string[] = [],
): ProcessRequest {
  const secret = secretFor(credential);
  const command = path.basename(request.command);
  const gitOperation = command === "git";
  const githubOperation =
    command === "gh" ||
    (gitOperation &&
      ["fetch", "push", "ls-remote"].includes(
        gitSubcommand(request.args ?? []) ?? "",
      ));
  const snapshotIndexOperation =
    gitOperation &&
    ["read-tree", "add", "write-tree"].includes(
      gitSubcommand(request.args ?? []) ?? "",
    );
  if (githubOperation && request.githubAuth !== true) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "GitHub transport requires an explicit githubAuth request marker; use a deterministic authenticated adapter",
    );
  }
  if (!githubOperation && request.githubAuth === true) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "GitHub credentials cannot be assigned to local Git or verification commands",
    );
  }
  const allowed = gitOperation
    ? [...runtimeEnvironmentNames, ...gitEnvironmentNames]
    : githubOperation
      ? runtimeEnvironmentNames
      : workerEnvironmentNames;
  const inherited = selectEnvironment(
    secret.runtimeEnvironment,
    (request.inheritEnv ?? []).filter((name) =>
      (allowed as readonly string[]).includes(name),
    ),
    secret.tokenNames,
  );
  const env = {
    ...inherited,
    ...selectEnvironment(
      request.env ?? {},
      githubOperation || (gitOperation && !snapshotIndexOperation)
        ? allowed
        : gitOperation
          ? [...allowed, "GIT_INDEX_FILE"]
          : [...allowed, ...workerRequestEnvironmentNames],
      secret.tokenNames,
    ),
  };
  rememberServiceCredentials(secret, env);
  if (gitOperation) env.AGENT_PIPELINE_ROLE = credential.role;
  if (githubOperation) {
    env.GH_TOKEN = secret.token;
    env.GH_HOST = "github.com";
    env.GH_PROMPT_DISABLED = "1";
    env.GIT_TERMINAL_PROMPT = "0";
    if (command === "git") {
      const config: Array<[string, string]> = [
        ["credential.interactive", "false"],
        ["url.https://github.com/.insteadOf", "git@github.com:"],
        ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
      ];
      const helperKeys = new Set([
        "credential.helper",
        "credential.https://github.com.helper",
        ...authenticationKeys.filter((key) => /^credential\./i.test(key)),
      ]);
      const headerKeys = new Set([
        "http.extraheader",
        "http.https://github.com/.extraheader",
        ...authenticationKeys.filter((key) => /^http\./i.test(key)),
      ]);
      for (const url of new Set(request.args ?? [])) {
        if (/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/?$/.test(url)) {
          headerKeys.add(`http.${url.replace(/\/$/, "")}.extraheader`);
        }
      }
      for (const key of helperKeys) {
        config.push([key, ""], [key, githubCredentialHelper]);
      }
      for (const key of headerKeys) config.push([key, ""]);
      env.GIT_ALLOW_PROTOCOL = "https:file";
      env.GIT_CONFIG_COUNT = String(config.length);
      config.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
    }
  } else if (
    !gitOperation &&
    request.env?.[credential.tokenEnv] === secret.token
  ) {
    env[credential.tokenEnv] = secret.token;
    env.AGENT_PIPELINE_ROLE = credential.role;
  }
  return {
    ...request,
    ...(request.outputFiles === undefined
      ? {}
      : {
          outputFiles: {
            ...request.outputFiles,
            redactions: secret.redactions,
          },
        }),
    env,
    inheritEnv: [],
  };
}

function gitCommandIndex(args: readonly string[]): number | undefined {
  const valueOptions = new Set([
    "-c",
    "-C",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
    "--super-prefix",
  ]);
  const flags = new Set([
    "--no-pager",
    "--paginate",
    "--bare",
    "--no-replace-objects",
    "--literal-pathspecs",
    "--no-literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "--no-optional-locks",
    "--no-lazy-fetch",
    "--no-advice",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!argument.startsWith("-")) return index;
    if (valueOptions.has(argument)) {
      if (args[index + 1] === undefined) return undefined;
      index += 1;
    } else if (
      !flags.has(argument) &&
      !/^(?:-[cC].+|--(?:git-dir|work-tree|namespace|config-env|super-prefix)=.+)$/.test(
        argument,
      )
    ) {
      return undefined;
    }
  }
  return undefined;
}

function gitSubcommand(args: readonly string[]): string | undefined {
  const index = gitCommandIndex(args);
  return index === undefined ? undefined : args[index];
}

function assertCredentialFreeKey(
  key: string,
  credential: RoleCredential,
): void {
  if (secretFor(credential).redactions.some((value) => key.includes(value))) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Remove credentials embedded in Git authentication URL keys before using scoped transport",
    );
  }
  if (/^(?:credential\.helper|http\.extraheader)$/i.test(key)) return;
  const urlText = key
    .replace(/^(?:credential|http)\./i, "")
    .replace(/\.(?:helper|extraheader)$/i, "");
  let url: URL;
  let username: string;
  try {
    url = new URL(urlText);
    username = decodeURIComponent(url.username);
  } catch {
    throw new OutcomeError(
      "CONFIG_INVALID",
      "Git authentication URL keys must use valid credential-free URLs",
    );
  }
  if (
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    /^(?:gh[pousr]_|github_pat_|[a-f0-9]{40}$)/i.test(username)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Remove credentials embedded in Git authentication URL keys before using scoped transport",
    );
  }
}

async function scopedTransportRequest(
  runner: ProcessRunner,
  request: ProcessRequest,
  credential: RoleCredential,
): Promise<ProcessRequest> {
  const scoped = scopedRequest(request, credential);
  if (path.basename(request.command) !== "git" || !request.githubAuth) {
    return scoped;
  }
  const started = performance.now();
  const prefix = (request.args ?? []).slice(
    0,
    gitCommandIndex(request.args ?? []),
  );
  const inspectConfig = async (args: readonly string[]): Promise<string[]> => {
    const remaining =
      request.timeoutMs === undefined
        ? 30_000
        : Math.ceil(request.timeoutMs - (performance.now() - started));
    if (remaining <= 0) {
      throw new OutcomeError(
        "TRANSIENT",
        "Git transport deadline expired while inspecting authentication configuration",
      );
    }
    const probe: ProcessRequest = {
      command: request.command,
      args: [...prefix, "config", "--null", ...args],
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.inheritEnv === undefined
        ? {}
        : { inheritEnv: request.inheritEnv }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      timeoutMs: Math.min(remaining, 30_000),
      maxOutputBytes: 256 * 1024,
    };
    const result = await runner.run(scopedRequest(probe, credential));
    if (
      result.timedOut ||
      result.signal !== null ||
      (result.exitCode !== 0 && result.exitCode !== 1) ||
      result.stderr !== "" ||
      (result.exitCode === 1 && result.stdout !== "")
    ) {
      throw new OutcomeError(
        "GIT_FAILURE",
        "Could not inspect Git authentication configuration; check repository permissions and Git configuration",
        {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          signal: result.signal,
        },
      );
    }
    if (result.stdout === "") return [];
    const records = result.stdout.split("\0");
    if (records.pop() !== "") {
      throw new OutcomeError(
        "MALFORMED",
        "Git returned invalid authentication metadata",
      );
    }
    return records;
  };
  const keys = await inspectConfig([
    "--name-only",
    "--get-regexp",
    gitAuthenticationKeyPattern,
  ]);
  const keyPattern =
    /^(?:credential(?:\..*)?\.helper|http(?:\..*)?\.extraheader)$/i;
  for (const key of keys) {
    if (
      !keyPattern.test(key) &&
      !/^url\..*\.(?:insteadof|pushinsteadof)$/i.test(key)
    ) {
      throw new OutcomeError(
        "MALFORMED",
        "Git returned invalid authentication-key metadata",
      );
    }
    if (keyPattern.test(key)) assertCredentialFreeKey(key, credential);
  }
  const transportUrls = (request.args ?? []).filter((argument) =>
    /^(?:https?:\/\/|ssh:\/\/|git@)/i.test(argument),
  );
  const push = gitSubcommand(request.args ?? []) === "push";
  const rewrites = keys.some((key) => /^url\./i.test(key))
    ? await inspectConfig([
        "--get-regexp",
        "^url\\..*\\.(insteadof|pushinsteadof)$",
      ])
    : [];
  for (const rewrite of rewrites) {
    const separator = rewrite.indexOf("\n");
    if (separator <= 0) {
      throw new OutcomeError(
        "MALFORMED",
        "Git returned invalid URL-rewrite metadata",
      );
    }
    const key = rewrite.slice(0, separator);
    const match = rewrite.slice(separator + 1);
    const applies =
      (/\.insteadof$/i.test(key) || push) &&
      (transportUrls.length === 0 ||
        transportUrls.some((url) => url.startsWith(match)));
    if (applies) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Scoped GitHub transport refuses a Git URL rewrite that applies to its destination",
      );
    }
  }
  const remaining =
    request.timeoutMs === undefined
      ? undefined
      : Math.ceil(request.timeoutMs - (performance.now() - started));
  if (remaining !== undefined && remaining <= 0) {
    throw new OutcomeError(
      "TRANSIENT",
      "Git transport deadline expired while inspecting authentication configuration",
    );
  }
  return scopedRequest(
    {
      ...request,
      ...(remaining === undefined ? {} : { timeoutMs: remaining }),
    },
    credential,
    keys,
  );
}

export function withRoleCredentials(
  runner: ProcessRunner,
  credential: RoleCredential,
): ProcessRunner {
  secretFor(credential);
  const existing = scopedRunners.get(runner);
  if (existing !== undefined) {
    if (
      existing.role === credential.role &&
      existing.actor.toLowerCase() === credential.actor.toLowerCase() &&
      existing.tokenEnv === credential.tokenEnv &&
      secretFor(existing).token === secretFor(credential).token
    ) {
      return runner;
    }
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Cannot reassign a credential-scoped runner; create each role runner from the unscoped runner",
    );
  }
  const scoped: ProcessRunner = {
    async run(request): Promise<ProcessResult> {
      try {
        const result = await runner.run(
          await scopedTransportRequest(runner, request, credential),
        );
        return {
          ...result,
          stdout: redactCredentialText(result.stdout, credential),
          stderr: redactCredentialText(result.stderr, credential),
        };
      } catch (error) {
        throw redactCredentialError(error, credential);
      }
    },
  };
  scopedRunners.set(scoped, credential);
  return scoped;
}

export async function validateRoleCredential(
  runner: ProcessRunner,
  credential: RoleCredential,
  cwd?: string,
): Promise<string> {
  return await retryTransient("GitHub credential check", () =>
    validateRoleCredentialOnce(runner, credential, cwd),
  );
}

async function validateRoleCredentialOnce(
  runner: ProcessRunner,
  credential: RoleCredential,
  cwd?: string,
): Promise<string> {
  const result = await withRoleCredentials(runner, credential).run({
    command: "gh",
    args: ["api", "user", "--include"],
    githubAuth: true,
    ...(cwd === undefined ? {} : { cwd }),
    inheritEnv: runtimeEnvironmentNames,
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
  });
  if (result.timedOut) {
    throw new OutcomeError(
      "TRANSIENT",
      "GitHub role identity verification timed out",
    );
  }
  if (result.exitCode !== 0 || result.signal !== null) {
    const detail = result.stderr.trim().slice(0, 2_000);
    const limit =
      result.signal === null
        ? gitHubRateLimit(detail, result.stdout)
        : undefined;
    if (limit !== undefined) {
      throw new OutcomeError(
        "RATE_LIMITED",
        "GitHub rate limit prevents role identity verification",
        { detail, ...limit },
      );
    }
    if (result.signal === null && isTransientGitHubFailure(detail)) {
      throw new OutcomeError(
        "TRANSIENT",
        `Could not reach GitHub to verify the ${credential.role} credential; retry`,
        { detail },
      );
    }
    throw new OutcomeError(
      "UNAUTHORIZED",
      `Could not verify the ${credential.role} credential; check ${credential.tokenEnv} and its GitHub access`,
      { detail },
    );
  }
  let identity: unknown;
  try {
    identity = JSON.parse(stripResponseHeaders(result.stdout));
  } catch {
    throw new OutcomeError(
      "MALFORMED",
      "GitHub returned invalid identity JSON",
    );
  }
  if (
    typeof identity !== "object" ||
    identity === null ||
    !("login" in identity) ||
    typeof identity.login !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(identity.login)
  ) {
    throw new OutcomeError("MALFORMED", "GitHub returned an invalid identity");
  }
  if (identity.login.toLowerCase() !== credential.actor.toLowerCase()) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      `The ${credential.role} credential authenticated as ${identity.login}, not configured actor ${credential.actor}; correct ${credential.tokenEnv}`,
    );
  }
  return identity.login;
}
