#!/usr/bin/env node

import { evaluateBashHook } from "./bash-policy.mjs";

let body = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) body += chunk;

let input;
try {
  input = JSON.parse(body);
} catch {
  process.stderr.write("Blocked: malformed PreToolUse JSON input\n");
  process.exit(2);
}

const decision = evaluateBashHook(input);
if (!decision.allowed) {
  process.stderr.write(`Blocked: ${decision.reason}\n`);
  process.exit(2);
}
