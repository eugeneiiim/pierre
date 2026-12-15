export function readReviewPaths(key: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(
      globalThis.localStorage?.getItem(key) ?? '[]'
    );
    if (Array.isArray(saved))
      return new Set(
        saved.filter((path): path is string => typeof path === 'string')
      );
  } catch {
    // Storage may be disabled or the saved value malformed.
  }
  return new Set();
}

export function writeReviewPaths(
  key: string,
  paths: ReadonlySet<string>
): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify([...paths]));
  } catch {
    // Keep the in-memory state when storage is unavailable.
  }
}
