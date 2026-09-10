import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export interface ManagedDirtyResumeClaims {
  version: 1;
  issue: number;
  laneNonce: string;
  worktree: string;
  role: "builder";
  workerRunId: string;
  lockId: string;
  stageDirectory: string;
}

export interface ManagedDirtyResumeCapability {
  claims: ManagedDirtyResumeClaims;
  signature: string;
}

function encoded(claims: ManagedDirtyResumeClaims): Buffer {
  return Buffer.from(
    JSON.stringify({
      version: claims.version,
      issue: claims.issue,
      laneNonce: claims.laneNonce,
      worktree: claims.worktree,
      role: claims.role,
      workerRunId: claims.workerRunId,
      lockId: claims.lockId,
      stageDirectory: claims.stageDirectory,
    }),
  );
}

export function createManagedDirtyResumeSigner(): {
  privateKey: KeyObject;
  publicKey: string;
} {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
  };
}

export function issueManagedDirtyResumeCapability(
  claims: ManagedDirtyResumeClaims,
  privateKey: KeyObject,
): ManagedDirtyResumeCapability {
  return {
    claims,
    signature: sign(null, encoded(claims), privateKey).toString("base64"),
  };
}

export function verifyManagedDirtyResumeCapability(
  value: unknown,
  publicKey: string,
  expected: ManagedDirtyResumeClaims,
): boolean {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("claims" in value) ||
    !("signature" in value) ||
    value.claims === null ||
    typeof value.claims !== "object" ||
    Array.isArray(value.claims) ||
    typeof value.signature !== "string"
  ) {
    return false;
  }
  const claims = value.claims as Record<string, unknown>;
  if (
    claims.version !== expected.version ||
    claims.issue !== expected.issue ||
    claims.laneNonce !== expected.laneNonce ||
    claims.worktree !== expected.worktree ||
    claims.role !== expected.role ||
    claims.workerRunId !== expected.workerRunId ||
    claims.lockId !== expected.lockId ||
    claims.stageDirectory !== expected.stageDirectory ||
    Object.keys(claims).length !== 8
  ) {
    return false;
  }
  try {
    return verify(
      null,
      encoded(expected),
      createPublicKey(publicKey),
      Buffer.from(value.signature, "base64"),
    );
  } catch {
    return false;
  }
}
