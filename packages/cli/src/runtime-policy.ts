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

export const COPILOT_MIN_AI_CREDITS = 30;

export const ModelSelectionSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^-\s\0][^\s\0]*$/)
      .refine((model) => !/gemini.*flash|flash.*gemini/i.test(model), {
        message:
          "Gemini Flash models are not permitted for managed pipeline workers",
      })
      .optional(),
    effort: z.enum(["high", "xhigh", "max"]).optional(),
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

const managedDefaults: Record<RuntimeName, ModelSelection> = {
  claude: { model: "sonnet", effort: "high" },
  copilot: { model: "gpt-5.6-terra", effort: "high" },
};

export function parseWorkerModelOverride(override?: unknown): ModelSelection {
  const explicit = ModelSelectionSchema.safeParse(override ?? {});
  if (!explicit.success) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Invalid worker model override; managed workers require --effort high|xhigh|max",
    );
  }
  return explicit.data;
}

export function selectWorkerModel(
  runtime: RuntimeName,
  role: WorkerRole,
  policy?: RuntimePolicy,
  override?: unknown,
): ModelSelection {
  const explicit = parseWorkerModelOverride(override);
  const selection = ModelSelectionSchema.safeParse({
    ...managedDefaults[runtime],
    ...policy?.[runtime]?.defaults,
    ...policy?.[runtime]?.roles?.[role],
    ...explicit,
  });
  if (!selection.success) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Invalid worker model selection; managed workers require effort high, xhigh, or max",
    );
  }
  return selection.data;
}

export const workerEfficiencyInstructions = [
  "Apply token and credit efficiency automatically without reducing correctness, security, or required verification.",
  "Start with the narrowest useful scope. Batch independent targeted reads, reuse established evidence, and do not repeat searches or read unrelated files.",
  "Use deterministic pipeline commands or permitted scripts for routing, inventories, links, citation checks, formatting, and evidence checks. Do not delegate mechanical work to a weaker model. Load only relevant references and the CLI-selected review namespaces; never reduce required review coverage.",
  "For substantial bounded discovery, implementation, debugging, and tests, use GPT-5.6 Terra, Claude Sonnet 5, or an equivalent capable model with high reasoning. For ambiguous, complex, architectural, security, safety, or irreversible work, use GPT-5.6 Sol, Claude Opus 5, or an equivalent flagship with high reasoning.",
  "Never use a Gemini Flash model for substantial managed work. If the selected model is unavailable or inadequate, stop for explicit escalation; do not silently fall back to Gemini Flash.",
  "Do not delegate: this worker already owns one bounded stage. If the task exceeds your model's capability, report the limitation and stop for explicit escalation rather than looping or silently weakening the task.",
  "Use targeted tests before broad suites. Keep outputs and handoffs concise, preserving decisions, evidence, changes, blockers, and remaining verification.",
  "Report only runtime-observed token, cache, and cost data. Missing usage is unknown, not zero; shorter prompts do not prove lower billed cost.",
].join("\n");
