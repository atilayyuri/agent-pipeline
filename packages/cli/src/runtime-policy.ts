import { z } from "zod";
import { OutcomeError } from "./outcome.js";

export const workerRoles = [
  "triager",
  "planner",
  "plan-checker",
  "builder",
  "reviewer",
  "ci-healer",
  "shipper",
] as const;
export type WorkerRole = (typeof workerRoles)[number];
export type RuntimeName = "claude" | "copilot";

export const ModelSelectionSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^-\s\0][^\s\0]*$/)
      .optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  })
  .strict();
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

const runtimePolicy = z
  .object({
    defaults: ModelSelectionSchema.optional(),
    roles: z
      .partialRecord(z.enum(workerRoles), ModelSelectionSchema)
      .optional(),
  })
  .strict();

export const RuntimePolicySchema = z
  .object({
    claude: runtimePolicy.optional(),
    copilot: runtimePolicy.optional(),
  })
  .strict();
export type RuntimePolicy = z.infer<typeof RuntimePolicySchema>;

export function selectWorkerModel(
  runtime: RuntimeName,
  role: WorkerRole,
  policy?: RuntimePolicy,
  override?: unknown,
): ModelSelection {
  const explicit = ModelSelectionSchema.safeParse(override ?? {});
  if (!explicit.success) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Invalid worker model override; use --model IDENTIFIER and --effort low|medium|high|xhigh|max",
    );
  }
  const selection = ModelSelectionSchema.safeParse({
    ...policy?.[runtime]?.defaults,
    ...policy?.[runtime]?.roles?.[role],
    ...explicit.data,
  });
  if (!selection.success) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Invalid worker model selection; supply a model identifier and effort low, medium, high, xhigh, or max",
    );
  }
  return selection.data;
}

export const workerEfficiencyInstructions = [
  "Apply token and credit efficiency automatically without reducing correctness, security, or required verification.",
  "Start with the narrowest useful scope. Batch independent targeted reads, reuse established evidence, and do not repeat searches or read unrelated files.",
  "Use deterministic pipeline commands for routing, inventories, and evidence checks. Load only relevant references and the CLI-selected review namespaces; never reduce required review coverage.",
  "Do not delegate: this worker already owns one bounded stage. If the task exceeds your model's capability, report the limitation and stop for explicit escalation rather than looping or silently weakening the task.",
  "Use targeted tests before broad suites. Keep outputs and handoffs concise, preserving decisions, evidence, changes, blockers, and remaining verification.",
  "Report only runtime-observed token, cache, and cost data. Missing usage is unknown, not zero; shorter prompts do not prove lower billed cost.",
].join("\n");
