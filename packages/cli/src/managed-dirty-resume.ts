import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

export type ManagedDirtyResumeAction = "sync" | "prepare";

export interface ManagedDirtyResumeScope {
  action: ManagedDirtyResumeAction;
  issue: number;
  laneNonce: string;
  worktree: string;
  role: "builder";
  workerRunId: string;
  stageDirectory: string;
  signal: AbortSignal;
}

interface ActiveScope {
  active: boolean;
  claims: ManagedDirtyResumeScope;
}

const scopes = new AsyncLocalStorage<ActiveScope>();

export async function withManagedDirtyResumeScope<T>(
  claims: ManagedDirtyResumeScope,
  callback: () => Promise<T>,
): Promise<T> {
  const scope: ActiveScope = { active: true, claims };
  try {
    return await scopes.run(scope, callback);
  } finally {
    scope.active = false;
  }
}

export function authorizeManagedDirtyResume(
  expected: Pick<
    ManagedDirtyResumeScope,
    "action" | "issue" | "laneNonce" | "worktree" | "role"
  >,
): boolean {
  const scope = scopes.getStore();
  if (scope === undefined || !scope.active || scope.claims.signal.aborted) {
    return false;
  }
  const claims = scope.claims;
  return (
    claims.action === expected.action &&
    claims.issue === expected.issue &&
    claims.laneNonce === expected.laneNonce &&
    claims.worktree === expected.worktree &&
    claims.role === expected.role &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
      claims.workerRunId,
    ) &&
    claims.stageDirectory !== "" &&
    claims.worktree !== "" &&
    path.isAbsolute(claims.stageDirectory) &&
    path.isAbsolute(claims.worktree)
  );
}
