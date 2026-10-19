import { describe, expect, it } from "vitest";
import {
  classifyProbe,
  readBranchRules,
  readProtection,
  readRulesets,
  summariseEnforcement,
  upToDateRequirement,
} from "../src/enforcement.js";
import { OutcomeError } from "../src/outcome.js";
import {
  absent,
  describe as render,
  present,
  unreadable,
} from "../src/reading.js";

function ghError(
  code: "NOT_FOUND" | "UNAUTHORIZED" | "GITHUB_FAILURE",
  detail: string,
) {
  return new OutcomeError(code, "GitHub CLI request failed", { detail });
}

describe("classifying an enforcement probe", () => {
  it("reads a 404 as a proven absence", () => {
    const reading = classifyProbe(
      ghError("NOT_FOUND", "gh: Not Found (HTTP 404)"),
      "branch protection",
      "no branch protection is configured on main",
    );
    expect(reading.state).toBe("absent");
    if (reading.state === "absent") {
      expect(reading.reason).toContain("no branch protection is configured");
    }
  });

  it("reads a plan-limited 403 as a proven absence, not a failure to look", () => {
    // GitHub has told us the feature is not there. That is knowledge.
    const reading = classifyProbe(
      ghError(
        "UNAUTHORIZED",
        "Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
      ),
      "branch protection",
      "not configured",
    );
    expect(reading.state).toBe("absent");
    if (reading.state === "absent") {
      expect(reading.reason).toContain("plan does not offer");
    }
  });

  it("reads a permission 403 as unreadable, never as absent", () => {
    // The gate may well be in force; we simply cannot see it. Calling this
    // absent would claim a branch is unguarded when it may be guarded.
    const reading = classifyProbe(
      ghError(
        "UNAUTHORIZED",
        "You must have admin rights to Repository. (HTTP 403)",
      ),
      "branch protection",
      "not configured",
    );
    expect(reading.state).toBe("unreadable");
    if (reading.state === "unreadable") {
      expect(reading.reason).toContain("lacks the rights");
    }
  });

  it("reads an unclassified 403 as unreadable and says so", () => {
    const reading = classifyProbe(
      ghError("UNAUTHORIZED", "Forbidden for reasons unstated (HTTP 403)"),
      "rulesets",
      "not configured",
    );
    expect(reading.state).toBe("unreadable");
    if (reading.state === "unreadable") {
      expect(reading.reason).toContain("not classified");
    }
  });

  it("reads any other failure as unreadable, carrying the code", () => {
    const reading = classifyProbe(
      ghError("GITHUB_FAILURE", "something broke"),
      "rulesets",
      "not configured",
    );
    expect(reading.state).toBe("unreadable");
    if (reading.state === "unreadable") {
      expect(reading.reason).toContain("GITHUB_FAILURE");
    }
  });

  it("reads a non-Outcome throw as unreadable", () => {
    const reading = classifyProbe(new Error("socket hang up"), "rulesets", "x");
    expect(reading.state).toBe("unreadable");
  });
});

describe("reading branch protection", () => {
  it("extracts reviews, code-owner review, checks and admin enforcement", () => {
    const reading = readProtection({
      required_status_checks: { contexts: ["ci", "lint"], strict: true },
      required_pull_request_reviews: {
        required_approving_review_count: 2,
        require_code_owner_reviews: true,
      },
      enforce_admins: { enabled: true },
    });
    expect(reading.state).toBe("present");
    if (reading.state !== "present") return;
    expect(reading.value.requiresReview).toBe(true);
    expect(reading.value.requiredApprovals).toBe(2);
    expect(reading.value.requiresCodeOwnerReview).toBe(true);
    expect(reading.value.requiredChecks).toEqual(["ci", "lint"]);
    expect(reading.value.requiresUpToDateBranch).toBe(true);
    expect(reading.value.enforcesAdmins).toBe(true);
  });

  it("reports protection with no review block as requiring no review", () => {
    const reading = readProtection({ enforce_admins: { enabled: false } });
    expect(reading.state).toBe("present");
    if (reading.state !== "present") return;
    expect(reading.value.requiresReview).toBe(false);
    expect(reading.value.requiredApprovals).toBe(0);
    expect(reading.value.requiredChecks).toEqual([]);
    expect(reading.value.requiresUpToDateBranch).toBe(false);
  });

  it("reads an unrecognised shape as unreadable rather than empty protection", () => {
    expect(readProtection(null).state).toBe("unreadable");
    expect(readProtection("nope").state).toBe("unreadable");
    expect(
      readProtection({ required_status_checks: { contexts: ["ci"] } }).state,
    ).toBe("unreadable");
  });
});

describe("effective branch freshness rules", () => {
  it("requires strict checks to actually name checks", () => {
    expect(
      readProtection({
        required_status_checks: { strict: true, contexts: [] },
      }),
    ).toMatchObject({
      state: "present",
      value: { requiresUpToDateBranch: false },
    });
    expect(
      readBranchRules([
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [],
          },
        },
      ]),
    ).toMatchObject({
      state: "present",
      value: { requiresUpToDateBranch: false },
    });
  });

  it.each([null, {}, [null], [{}], [{ type: "required_status_checks" }]])(
    "keeps malformed effective rules unreadable: %j",
    (raw) => {
      expect(readBranchRules(raw).state).toBe("unreadable");
    },
  );

  it("does not let a queue rule mask malformed status checks", () => {
    expect(
      readBranchRules([
        { type: "merge_queue" },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: 42 }] },
        },
      ]).state,
    ).toBe("unreadable");
  });

  it("combines independently proven enforcement without flattening unknown sources", () => {
    const strict = readProtection({
      required_status_checks: { strict: true, contexts: ["ci"] },
    });
    expect(upToDateRequirement(strict, unreadable("no rights"))).toEqual(
      present(true),
    );
    expect(
      upToDateRequirement(absent("no protection"), unreadable("no rights")),
    ).toEqual(unreadable("no rights"));
    expect(
      upToDateRequirement(unreadable("no rights"), absent("no rules")).state,
    ).toBe("unreadable");
    expect(
      upToDateRequirement(absent("no protection"), absent("no rules")).state,
    ).toBe("absent");
  });
});

describe("reading rulesets", () => {
  it("collects required checks and notices a merge queue", () => {
    const reading = readRulesets([
      {
        rules: [
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "Required CI" },
                { context: "Validate" },
              ],
            },
          },
          { type: "merge_queue" },
        ],
      },
    ]);
    expect(reading.state).toBe("present");
    if (reading.state !== "present") return;
    expect(reading.value.count).toBe(1);
    expect(reading.value.requiredChecks).toEqual(["Required CI", "Validate"]);
    expect(reading.value.mergeQueue).toBe(true);
  });

  it("reads an empty list as a proven absence", () => {
    const reading = readRulesets([]);
    expect(reading.state).toBe("absent");
  });

  it("reads a non-list as unreadable", () => {
    expect(readRulesets({}).state).toBe("unreadable");
  });

  it("tolerates a ruleset with no rules without inventing checks", () => {
    const reading = readRulesets([{}, { rules: "nope" }]);
    expect(reading.state).toBe("present");
    if (reading.state !== "present") return;
    expect(reading.value.requiredChecks).toEqual([]);
    expect(reading.value.mergeQueue).toBe(false);
  });
});

describe("the human summary", () => {
  it("shows UNKNOWN for an unreadable field and never none", () => {
    const line = summariseEnforcement({
      repository: "owner/repo",
      defaultBranch: "main",
      branchProtection: unreadable("token lacks rights"),
      rulesets: absent("no ruleset is configured"),
      codeownersFile: absent("no file"),
      codeownersEnforced: unreadable("protection unreadable"),
      mergeQueue: absent("no ruleset is configured"),
      upToDateBranch: unreadable("protection unreadable"),
    });
    expect(line).toContain("UNKNOWN");
    expect(line).toContain("protection: UNKNOWN");
    expect(line).toContain("merge queue: none");
    expect(line).toContain("up-to-date branch: UNKNOWN");
  });

  it("renders a fully readable repository", () => {
    const line = summariseEnforcement({
      repository: "owner/repo",
      defaultBranch: "main",
      branchProtection: present({
        requiresReview: true,
        requiredApprovals: 1,
        requiresCodeOwnerReview: true,
        requiredChecks: ["ci"],
        requiresUpToDateBranch: true,
        enforcesAdmins: true,
      }),
      rulesets: present({ count: 1, requiredChecks: ["ci"], mergeQueue: true }),
      codeownersFile: present({ path: ".github/CODEOWNERS" }),
      codeownersEnforced: present(true),
      mergeQueue: present(true),
      upToDateBranch: present(true),
    });
    expect(line).toContain("1 approval(s)");
    expect(line).toContain("merge queue: available");
    expect(line).toContain("up-to-date branch: required");
    expect(line).toContain("CODEOWNERS: enforced");
    expect(line).not.toContain("UNKNOWN");
  });

  it("never flattens unreadable to absent when rendering one reading", () => {
    expect(render(unreadable<string>("why"), (v) => v)).toContain("UNKNOWN");
    expect(render(absent<string>("why"), (v) => v)).toContain("none");
  });
});
