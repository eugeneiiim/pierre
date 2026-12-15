import type { ScrollAnchor } from '@pierre/diffs';

function isAnchor(value: unknown): value is ScrollAnchor {
  if (value == null || typeof value !== 'object' || !('type' in value))
    return false;
  if (value.type === 'position')
    return 'position' in value && Number.isFinite(value.position);
  if (
    !('id' in value) ||
    typeof value.id !== 'string' ||
    !('viewportOffset' in value) ||
    !Number.isFinite(value.viewportOffset)
  )
    return false;
  return (
    value.type === 'item' ||
    (value.type === 'line' &&
      'lineNumber' in value &&
      Number.isInteger(value.lineNumber) &&
      (!('side' in value) ||
        value.side === 'additions' ||
        value.side === 'deletions'))
  );
}

export function readPosition(key: string) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof saved === 'number' && Number.isFinite(saved)) return saved;
    if (
      saved != null &&
      typeof saved === 'object' &&
      'hash' in saved &&
      typeof saved.hash === 'string' &&
      'anchor' in saved &&
      isAnchor(saved.anchor)
    )
      return { hash: saved.hash, anchor: saved.anchor };
    return null;
  } catch {
    return null;
  }
}

export function writePosition(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Scroll restoration requires tab storage.
  }
}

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
