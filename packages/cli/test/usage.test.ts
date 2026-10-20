import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCopilotCredits } from "../src/usage.js";
import { cleanup, workspace } from "./helpers.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

function event(totalNanoAiu: unknown, id?: string) {
  return JSON.stringify({
    type: "session.usage_record",
    id,
    data: { totalNanoAiu, totalPremiumRequestCost: 999 },
  });
}

describe("runtime-billed AI credit accounting", () => {
  it("sums nano AIU events across the entire runtime output and deduplicates event IDs", async () => {
    const root = await workspace("usage");
    directories.push(root);
    const file = path.join(root, "output.jsonl");
    await writeFile(
      file,
      [
        event(12_500_000_000, "first"),
        ...Array.from({ length: 100 }, () =>
          JSON.stringify({
            type: "assistant.message",
            data: { content: "x".repeat(1000) },
          }),
        ),
        event(500_000_001, "second"),
        event(500_000_001, "second"),
      ].join("\n"),
    );
    expect(
      await readCopilotCredits(file, event(500_000_001, "second")),
    ).toEqual({
      state: "present",
      value: 13.000000001,
    });
  });

  it("distinguishes measured zero from missing accounting and never substitutes premium requests, USD or tokens", async () => {
    const root = await workspace("usage");
    directories.push(root);
    const file = path.join(root, "missing");
    expect(await readCopilotCredits(file, event(0))).toEqual({
      state: "present",
      value: 0,
    });
    expect(
      await readCopilotCredits(
        file,
        JSON.stringify({
          type: "result",
          totalPremiumRequestCost: 5,
          total_cost_usd: 99,
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      ),
    ).toMatchObject({ state: "absent" });
  });

  it.each([-1, "100", null, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "reports malformed nano accounting as unreadable: %j",
    async (value) => {
      expect(
        await readCopilotCredits("/nonexistent/usage.jsonl", event(value)),
      ).toMatchObject({
        state: "unreadable",
      });
    },
  );

  it("does not return a partial total when an event is invalid or conflicts with its duplicate", async () => {
    for (const lines of [
      [event(1e9), event(-1)],
      [event(1e9, "same"), event(2e9, "same")],
      [event(1e9), '{"type":"session.usage_record"'],
    ]) {
      expect(
        await readCopilotCredits("/nonexistent/usage.jsonl", lines.join("\n")),
      ).toMatchObject({ state: "unreadable" });
    }
  });

  it("reports unreadable full output instead of claiming a truncated tail is the total", async () => {
    expect(
      await readCopilotCredits(
        "/nonexistent/usage.jsonl",
        "x".repeat(64 * 1024),
      ),
    ).toMatchObject({
      state: "unreadable",
    });
  });
});
