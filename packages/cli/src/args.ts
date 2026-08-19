import { OutcomeError } from "./outcome.js";

export interface ParsedArguments {
  positionals: string[];
  options: Map<string, string[]>;
}

export function parseArguments(args: readonly string[]): ParsedArguments {
  const positionals: string[] = [];
  const options = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (!value.startsWith("--")) {
      positionals.push(value);
      continue;
    }
    const match = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/.exec(value);
    if (match === null)
      throw new OutcomeError("INVALID_INPUT", `Invalid option: ${value}`);
    const name = match[1]!;
    const inline = match[2];
    let optionValue = inline;
    if (optionValue === undefined) {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        optionValue = next;
        index += 1;
      } else {
        optionValue = "true";
      }
    }
    const values = options.get(name) ?? [];
    values.push(optionValue);
    options.set(name, values);
  }
  return { positionals, options };
}

export function rejectUnknownOptions(
  parsed: ParsedArguments,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  const unknown = [...parsed.options.keys()].filter(
    (name) => !allowedSet.has(name),
  );
  if (unknown.length > 0) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Unknown option(s): ${unknown.join(", ")}`,
    );
  }
}

export function option(
  parsed: ParsedArguments,
  name: string,
  fallback?: string,
): string | undefined {
  const values = parsed.options.get(name);
  if (values === undefined) return fallback;
  if (values.length !== 1) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Option --${name} may only be supplied once`,
    );
  }
  return values[0];
}

export function requiredOption(parsed: ParsedArguments, name: string): string {
  const value = option(parsed, name);
  if (value === undefined || value === "true" || value === "") {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Missing required option --${name}`,
    );
  }
  return value;
}

export function booleanOption(parsed: ParsedArguments, name: string): boolean {
  const value = option(parsed, name);
  if (value === undefined) return false;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new OutcomeError(
    "INVALID_INPUT",
    `Option --${name} must be true or false`,
  );
}

export function integerOption(parsed: ParsedArguments, name: string): number {
  const value = requiredOption(parsed, name);
  if (!/^[1-9]\d*$/.test(value)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Option --${name} must be a positive integer`,
    );
  }
  return Number(value);
}

export function listOption(parsed: ParsedArguments, name: string): string[] {
  return (parsed.options.get(name) ?? [])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}
