'use client';

import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY_PREFIX = 'diffshub-viewed:';
const NOTHING_VIEWED: ReadonlySet<string> = new Set();

// Module-level store of the files marked viewed, per diff path. Each diff's
// set is read from localStorage on its first client snapshot and written back
// on every change, so a reload keeps the reviewer's progress. Item ids come
// from the patch's file paths, so they match across loads.
const snapshots = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getViewedItemIds(path: string): ReadonlySet<string> {
  let viewed = snapshots.get(path);
  if (viewed == null) {
    viewed = readStoredViewedItemIds(path);
    snapshots.set(path, viewed);
  }
  return viewed;
}

function setViewedItem(path: string, itemId: string, viewed: boolean): void {
  const previous = getViewedItemIds(path);
  if (previous.has(itemId) === viewed) {
    return;
  }
  const next = new Set(previous);
  if (viewed) {
    next.add(itemId);
  } else {
    next.delete(itemId);
  }
  snapshots.set(path, next);
  writeStoredViewedItemIds(path, next);
  for (const listener of listeners) {
    listener();
  }
}

export function useViewedItems(path: string) {
  const viewedItemIds = useSyncExternalStore(
    subscribe,
    () => getViewedItemIds(path),
    () => NOTHING_VIEWED
  );
  const setViewed = useCallback(
    (itemId: string, viewed: boolean) => setViewedItem(path, itemId, viewed),
    [path]
  );
  return { viewedItemIds, setViewed };
}

// A missing or malformed entry, or disabled storage, reads as nothing viewed
// rather than breaking the review.
function readStoredViewedItemIds(path: string): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(
      globalThis.localStorage?.getItem(STORAGE_KEY_PREFIX + path) ?? '[]'
    );
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === 'string')
        : []
    );
  } catch {
    return NOTHING_VIEWED;
  }
}

// With storage disabled, viewed marks still last for the page.
function writeStoredViewedItemIds(
  path: string,
  viewed: ReadonlySet<string>
): void {
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY_PREFIX + path,
      JSON.stringify([...viewed])
    );
  } catch {
    // Keep the in-memory marks.
  }
}
