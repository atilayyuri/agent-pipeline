import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function commitSha(value, label) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{40}$/i.test(value) ||
    /^0+$/.test(value)
  ) {
    throw new Error(`Secret scan requires a nonzero ${label} commit SHA`);
  }
  return value.toLowerCase();
}

export function resolveSecretScanRange(eventName, event, cwd = process.cwd()) {
  let base;
  let head;
  switch (eventName) {
    case "pull_request":
      base = event?.pull_request?.base?.sha;
      head = event?.pull_request?.head?.sha;
      break;
    case "merge_group":
      base = event?.merge_group?.base_sha;
      head = event?.merge_group?.head_sha;
      break;
    case "push":
      if (event?.ref !== "refs/heads/main") {
        throw new Error("Secret scan push must target main");
      }
      base = event?.before;
      head = event?.after;
      break;
    default:
      throw new Error("Unsupported secret scan event");
  }
  base = commitSha(base, "base");
  head = commitSha(head, "head");

  function git(args, failure) {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      }).trim();
    } catch {
      // Git output can contain repository-controlled data; emit only our diagnostic.
      throw new Error(failure);
    }
  }

  for (const sha of [base, head]) {
    git(
      ["rev-parse", "--verify", `${sha}^{commit}`],
      "Cannot resolve secret scan base or head commit",
    );
  }
  const checkedOut = git(
    ["rev-parse", "--verify", "HEAD^{commit}"],
    "Cannot resolve checked-out secret scan head",
  );
  if (checkedOut !== head) {
    throw new Error("Secret scan checkout does not match the event head");
  }
  if (eventName !== "push") {
    base = commitSha(
      git(
        ["merge-base", base, head],
        "Cannot resolve merge base for secret scan",
      ),
      "merge base",
    );
  }
  const range = `${base}..${head}`;
  const count = git(
    ["rev-list", "--count", range],
    "Cannot enumerate secret scan commit range",
  );
  if (!/^[1-9][0-9]*$/.test(count)) {
    throw new Error("Secret scan commit range is empty or unreadable");
  }
  return range;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    let event;
    try {
      event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    } catch {
      throw new Error("Cannot read or parse the secret scan event payload");
    }
    console.log(resolveSecretScanRange(process.env.GITHUB_EVENT_NAME, event));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
