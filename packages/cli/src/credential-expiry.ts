import { withRoleCredentials, type RoleCredential } from "./credentials.js";
import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import { absent, present, unreadable, type Reading } from "./reading.js";
import type { CredentialRole } from "./user-config.js";

export interface CredentialExpiration {
  roles: readonly CredentialRole[];
  actor: string;
  expiry: Reading<string>;
}

function readExpirationHeaders(response: string): Reading<string> {
  const separator = /\r?\n\r?\n/.exec(response);
  if (separator === null)
    return unreadable("GitHub did not return a complete HTTP header block");
  const lines = response.slice(0, separator.index).split(/\r?\n/);
  const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})(?: |$)/.exec(lines[0] ?? "");
  if (status === null)
    return unreadable("GitHub returned an invalid HTTP status line");
  const headers = lines
    .slice(1)
    .filter((line) => /^github-authentication-token-expiration:/i.test(line));
  if (headers.length === 0) {
    return Number(status[1]) >= 200 && Number(status[1]) < 300
      ? absent("GitHub reports no token expiry")
      : unreadable("GitHub did not return a successful token expiry response");
  }
  if (headers.length !== 1)
    return unreadable("GitHub returned conflicting token expiry headers");
  const value = headers[0]!.slice(headers[0]!.indexOf(":") + 1).trim();
  const date = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/.exec(value);
  if (date === null)
    return unreadable("GitHub returned an invalid token expiry date");
  const canonical = `${date[1]}T${date[2]}.000Z`;
  const milliseconds = Date.parse(canonical);
  if (
    !Number.isFinite(milliseconds) ||
    new Date(milliseconds).toISOString() !== canonical
  )
    return unreadable("GitHub returned an invalid token expiry date");
  return present(canonical);
}

export async function readCredentialExpiration(
  runner: ProcessRunner,
  credential: RoleCredential,
  cwd: string,
): Promise<Reading<string>> {
  try {
    const result = await withRoleCredentials(runner, credential).run({
      command: "gh",
      args: ["api", "--include", "user"],
      githubAuth: true,
      cwd,
      inheritEnv: [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "XDG_CONFIG_HOME",
        "NO_COLOR",
      ],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
    });
    if (result.timedOut)
      return unreadable("GitHub token expiry request timed out");
    if (result.signal !== null)
      return unreadable("GitHub token expiry request was interrupted");
    const expiry = readExpirationHeaders(result.stdout);
    // An expired credential can still have a dated header on an HTTP error.
    if (result.exitCode !== 0 && expiry.state !== "present")
      return unreadable("GitHub token expiry request failed");
    return expiry;
  } catch (error) {
    return unreadable(
      error instanceof OutcomeError
        ? `GitHub token expiry request failed (${error.outcome.code})`
        : "GitHub token expiry request could not be completed",
    );
  }
}

export function credentialExpirationReport(
  credentialExpirations: CredentialExpiration[],
  now = new Date(),
): {
  credentialExpirations: CredentialExpiration[];
  warnings: string[];
  expired: boolean;
} {
  const warnings: string[] = [];
  let expired = false;
  for (const credential of credentialExpirations) {
    const name = `${credential.roles.join(", ")} credential for ${credential.actor}`;
    if (credential.expiry.state === "unreadable") {
      warnings.push(
        `${name}: expiry is unreadable (${credential.expiry.reason}).`,
      );
    } else if (credential.expiry.state === "present") {
      const remaining = Date.parse(credential.expiry.value) - now.getTime();
      if (remaining <= 0) {
        expired = true;
        warnings.push(
          `${name} expired at ${credential.expiry.value}; renew it.`,
        );
      } else if (remaining <= 30 * 24 * 60 * 60_000) {
        warnings.push(
          `${name} expires within 30 days at ${credential.expiry.value}; renew it.`,
        );
      }
    }
  }
  return { credentialExpirations, warnings, expired };
}
