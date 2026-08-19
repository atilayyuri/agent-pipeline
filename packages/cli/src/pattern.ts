import picomatch from "picomatch";

export function globMatches(pattern: string, filePath: string): boolean {
  const normalizedPattern = pattern.replaceAll("\\", "/");
  const normalizedPath = filePath.replaceAll("\\", "/");
  return picomatch.isMatch(normalizedPath, normalizedPattern, {
    dot: true,
    nonegate: true,
    noext: false,
    posixSlashes: true,
  });
}

export function matchesAny(
  patterns: readonly string[],
  filePath: string,
): boolean {
  return patterns.some((pattern) => globMatches(pattern, filePath));
}
