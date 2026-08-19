import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";

export const PlanSchema = z
  .object({
    version: z.literal(1),
    epic: z.number().int().positive(),
    tasks: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
            title: z.string().min(1),
            owner: z.string().min(1),
            dependsOn: z.array(z.string()).default([]),
            acceptanceCriteria: z.array(z.string().min(1)).min(1),
            commands: z.array(z.string().min(1)).default([]),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type Plan = z.infer<typeof PlanSchema>;

export function validatePlan(value: unknown): Plan {
  const parsed = PlanSchema.safeParse(value);
  if (!parsed.success) {
    throw new OutcomeError("MALFORMED", "Plan failed schema validation", {
      issues: parsed.error.issues,
    });
  }
  const plan = parsed.data;
  const ids = new Set<string>();
  for (const task of plan.tasks) {
    if (ids.has(task.id))
      throw new OutcomeError("MALFORMED", `Duplicate task id: ${task.id}`);
    ids.add(task.id);
  }
  for (const task of plan.tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        throw new OutcomeError(
          "MALFORMED",
          `Unknown dependency ${dependency} for ${task.id}`,
        );
      }
      if (dependency === task.id) {
        throw new OutcomeError(
          "MALFORMED",
          `Task ${task.id} depends on itself`,
        );
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(plan.tasks.map((task) => [task.id, task]));
  const visit = (id: string): void => {
    if (visiting.has(id))
      throw new OutcomeError("MALFORMED", `Plan contains a cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of plan.tasks) visit(task.id);
  return plan;
}

export async function loadPlan(filePath: string): Promise<Plan> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new OutcomeError("NOT_FOUND", `Plan file not found: ${filePath}`);
  }
  let value: unknown;
  try {
    value = filePath.endsWith(".json") ? JSON.parse(text) : YAML.parse(text);
  } catch (error) {
    throw new OutcomeError("MALFORMED", "Plan is not valid JSON or YAML", {
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  return validatePlan(value);
}
