/**
 * A fact that may not be knowable.
 *
 * Three states, never two. "It was read and holds nothing" and "it could not be
 * read" take opposite remedies, and a reader that cannot tell them apart cannot
 * pick either. Collapsing them is how a gate that never ran reports all-clear.
 */
export type Reading<T> =
  | { state: "present"; value: T }
  | { state: "absent"; reason: string }
  | { state: "unreadable"; reason: string };

export function present<T>(value: T): Reading<T> {
  return { state: "present", value };
}

export function absent<T>(reason: string): Reading<T> {
  return { state: "absent", reason };
}

export function unreadable<T>(reason: string): Reading<T> {
  return { state: "unreadable", reason };
}

/**
 * True only for a proven negative. An unreadable source is NOT absent, which is
 * the whole reason this helper exists rather than a `!present` check.
 */
export function isProvenAbsent<T>(reading: Reading<T>): boolean {
  return reading.state === "absent";
}

export function isKnown<T>(reading: Reading<T>): boolean {
  return reading.state !== "unreadable";
}

export function valueOr<T>(reading: Reading<T>, fallback: T): T {
  return reading.state === "present" ? reading.value : fallback;
}

/** Renders one reading for a person, never flattening unreadable to absent. */
export function describe<T>(
  reading: Reading<T>,
  render: (value: T) => string,
): string {
  switch (reading.state) {
    case "present":
      return render(reading.value);
    case "absent":
      return `none (${reading.reason})`;
    case "unreadable":
      return `UNKNOWN (${reading.reason})`;
  }
}
