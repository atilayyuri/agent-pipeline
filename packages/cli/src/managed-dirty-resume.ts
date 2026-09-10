import { randomBytes } from "node:crypto";
import { createServer, createConnection, type Socket } from "node:net";

export interface ManagedDirtyResumeClaims {
  version: 1;
  issue: number;
  laneNonce: string;
  worktree: string;
  role: "builder";
  workerRunId: string;
  stageDirectory: string;
}

export interface ManagedDirtyResumeAuthorization {
  endpoint: string;
  token: string;
}

export interface ManagedDirtyResumeBroker {
  authorization: ManagedDirtyResumeAuthorization;
  close: () => Promise<void>;
}

const maximumMessageBytes = 16 * 1024;
const authorizationTimeoutMs = 2_000;

function matchesClaims(
  value: unknown,
  expected: ManagedDirtyResumeClaims,
): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const claims = value as Record<string, unknown>;
  return (
    claims.version === expected.version &&
    claims.issue === expected.issue &&
    claims.laneNonce === expected.laneNonce &&
    claims.worktree === expected.worktree &&
    claims.role === expected.role &&
    claims.workerRunId === expected.workerRunId &&
    claims.stageDirectory === expected.stageDirectory &&
    Object.keys(claims).length === 7
  );
}

function parseEndpoint(endpoint: string): number | undefined {
  const match = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(endpoint);
  if (match === null) return undefined;
  const port = Number(match[1]);
  return port <= 65_535 ? port : undefined;
}

export async function startManagedDirtyResumeBroker(
  claims: ManagedDirtyResumeClaims,
): Promise<ManagedDirtyResumeBroker> {
  const token = randomBytes(32).toString("base64url");
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(authorizationTimeoutMs);
    let input = "";
    const reject = () => {
      socket.end('{"authorized":false}\n');
    };
    socket.on("data", (chunk: Buffer) => {
      input += chunk.toString("utf8");
      if (Buffer.byteLength(input) > maximumMessageBytes) {
        reject();
        return;
      }
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      socket.pause();
      try {
        const request = JSON.parse(input.slice(0, newline)) as unknown;
        const authorized =
          request !== null &&
          typeof request === "object" &&
          !Array.isArray(request) &&
          Object.keys(request).length === 3 &&
          "version" in request &&
          request.version === 1 &&
          "token" in request &&
          request.token === token &&
          "claims" in request &&
          matchesClaims(request.claims, claims);
        socket.end(JSON.stringify({ authorized }) + "\n");
      } catch {
        reject();
      }
    });
    socket.on("timeout", () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => {
      server.off("listening", listening);
      reject(error);
    };
    const listening = () => {
      server.off("error", failed);
      resolve();
    };
    server.once("error", failed);
    server.once("listening", listening);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Managed dirty resume broker did not bind to TCP");
  }
  return {
    authorization: {
      endpoint: `127.0.0.1:${address.port}`,
      token,
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    },
  };
}

export async function authorizeManagedDirtyResume(
  authorization: ManagedDirtyResumeAuthorization,
  claims: ManagedDirtyResumeClaims,
): Promise<boolean> {
  const port = parseEndpoint(authorization.endpoint);
  if (
    port === undefined ||
    !/^[A-Za-z0-9_-]{43}$/.test(authorization.token)
  ) {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    let output = "";
    const finish = (authorized: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(authorized);
    };
    socket.setTimeout(authorizationTimeoutMs);
    socket.on("connect", () => {
      socket.write(
        JSON.stringify({
          version: 1,
          token: authorization.token,
          claims,
        }) + "\n",
      );
    });
    socket.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (Buffer.byteLength(output) > maximumMessageBytes) {
        finish(false);
        return;
      }
      const newline = output.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(output.slice(0, newline)) as unknown;
        finish(
          response !== null &&
            typeof response === "object" &&
            !Array.isArray(response) &&
            Object.keys(response).length === 1 &&
            "authorized" in response &&
            response.authorized === true,
        );
      } catch {
        finish(false);
      }
    });
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}
