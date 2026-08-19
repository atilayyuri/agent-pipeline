import { describe, expect, it } from "vitest";
import { globMatches } from "../src/pattern.js";

describe("picomatch path policy", () => {
  it("matches direct and nested security TypeScript paths", () => {
    expect(globMatches("security/**/*.ts", "security/index.ts")).toBe(true);
    expect(globMatches("security/**/*.ts", "security/auth/token.ts")).toBe(
      true,
    );
    expect(globMatches("security/**/*.ts", "security/index.js")).toBe(false);
  });

  it("normalizes Windows separators to POSIX paths", () => {
    expect(globMatches("security/**/*.ts", "security\\auth\\token.ts")).toBe(
      true,
    );
  });
});
