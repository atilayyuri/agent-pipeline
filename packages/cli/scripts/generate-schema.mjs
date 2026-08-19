import { writeFile } from "node:fs/promises";
import { pipelineConfigJsonSchema } from "../dist/config.js";

await writeFile(
  new URL("../config.schema.json", import.meta.url),
  `${JSON.stringify(pipelineConfigJsonSchema, null, 2)}\n`,
  "utf8",
);
