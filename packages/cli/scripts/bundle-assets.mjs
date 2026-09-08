import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const destination = fileURLToPath(new URL("../dist/bundle/", import.meta.url));

await mkdir(destination, { recursive: true });
for (const resource of [
  "AGENTS.md",
  "OPERATOR.md",
  "README.md",
  "ROADMAP.md",
  ".decisions",
  "docs",
  "plugin",
  "integrations",
  "templates",
]) {
  await cp(path.join(root, resource), path.join(destination, resource), {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
}
