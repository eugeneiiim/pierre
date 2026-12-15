'use client';

import {
  areSelectionsEqual,
  type CodeViewItem,
  type CodeViewLineSelection,
  processFile,
} from '@pierre/diffs';
import { type CodeViewHandle, useStableCallback } from '@pierre/diffs/react';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { useLatestValueRef } from './useLatestValueRef';
import { CODE_VIEW_BATCH_COUNT, getInitialBatchSize } from '@/lib/constants';
import {
  appendFileDiffToDiffsHubData,
  buildDiffsHubData,
  createDiffsHubDataAccumulator,
  type DiffsHubItemIdRename,
  snapshotDiffsHubTreeSource,
  takePendingDiffsHubItems,
} from '@/lib/diffsHubDataAccumulator';
import { getPatchTreePathPrefix } from '@/lib/gitPatchMetadata';
import {
  type DiffsHubLineHashTarget,
  formatDiffsHubLineHash,
  parseDiffsHubLineHash,
} from '@/lib/lineHash';
import { readPosition, writePosition } from '@/lib/reviewStorage';
import {
  getStreamedPatchMetadata,
  streamGitPatchFiles,
} from '@/lib/streamGitPatchFiles';
import type {
  CommentMetadata,
  DiffsHubCommentFileByItemId,
  DiffsHubDiffStats,
  DiffsHubFileTreeSource,
  DiffsHubSavedCommentItem,
  ViewerLoadState,
} from '@/lib/types';

const STREAM_PUBLISH_INTERVAL_MS = 100;
const STREAM_INITIAL_PUBLISH_INTERVAL_MS = 500;
const STREAM_WORK_BUDGET_MS = 8;
const STREAM_TREE_PUBLISH_FILE_BATCH_SIZE = 1_000;
const STREAM_TREE_PUBLISH_INTERVAL_MS = 1_000;
const GENERIC_PATCH_LOAD_ERROR_MESSAGE =
  'We couldn’t load that diff. Check the URL and try again.';
const MAX_PATCH_LOAD_ERROR_MESSAGE_LENGTH = 500;

interface UsePatchLoaderOptions {
  collapseMode: 'expanded' | 'collapsed';
  domain?: string;
  getGitHubToken?(): string | undefined;
  githubTokenVersion?: number | string;
  hideViewed: boolean;
  onLoadStart(): void;
  path: string;
  viewedItemIds: ReadonlySet<string>;
  viewerRef: RefObject<CodeViewHandle<CommentMetadata, undefined> | null>;
}

interface UsePatchLoaderResult {
  applyCollapseModeToLoaded(mode: 'expanded' | 'collapsed'): void;
  commentFileByItemId: DiffsHubCommentFileByItemId | null;
  commentSections: DiffsHubSavedCommentItem[];
  diffStats: DiffsHubDiffStats | null;
  errorMessage: string | null;
  initialItems: CodeViewItem<CommentMetadata>[];
  loadState: ViewerLoadState;
  onLineLinkChange(selection: CodeViewLineSelection | null): void;
  onViewerReady(): void;
  retryLoad(): void;
  setCommentSections: Dispatch<SetStateAction<DiffsHubSavedCommentItem[]>>;
  treeSource: DiffsHubFileTreeSource | null;
  viewerKey: number;
}

export function usePatchLoader({
  collapseMode,
  domain,
  getGitHubToken,
  githubTokenVersion = 0,
  hideViewed,
  onLoadStart,
  path,
  viewedItemIds,
  viewerRef,
}: UsePatchLoaderOptions): UsePatchLoaderResult {
  const [initialItems, setInitialItems] = useState<
    CodeViewItem<CommentMetadata>[]
  >([]);
  // Tree data is intentionally stored separately from items so annotation
  // updates do not cascade into the file tree and trigger needless rebuilds.
  // It is updated by fetch/stream batches in this viewer route.
  const [treeSource, setTreeSource] = useState<DiffsHubFileTreeSource | null>(
    null
  );
  const [diffStats, setDiffStats] = useState<DiffsHubDiffStats | null>(null);
  const [commentFileByItemId, setCommentFileByItemId] =
    useState<DiffsHubCommentFileByItemId | null>(null);
  const [commentSections, setCommentSections] = useState<
    DiffsHubSavedCommentItem[]
  >([]);
  const [loadState, setLoadState] = useState<ViewerLoadState>('fetching');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [viewerKey, setViewerKey] = useState(0);
  const requestIdRef = useRef(0);
  const appliedLineHashKeyRef = useRef<string | null>(null);
  const viewerKeyRef = useRef(0);
  // Tracks the ids of every item that has been handed to the viewer so we can
  // walk the full set when the user toggles collapse mode. The viewer handle
  // does not expose an enumeration API, so we maintain our own index.
  const loadedItemIdsRef = useRef<Set<string>>(new Set());
  // Mirrors the latest collapse mode so the streaming code path (which lives
  // inside a long-lived effect/closure) can read the live value without us
  // having to re-bind it on every change.
  const collapseModeRef = useLatestValueRef(collapseMode);
  const viewedItemIdsRef = useLatestValueRef(viewedItemIds);
  const hideViewedRef = useLatestValueRef(hideViewed);
  // Every loaded item in patch order, including viewed items hidden from the
  // viewer, so showing them again can restore their place.
  const allItemsRef = useRef<CodeViewItem<CommentMetadata>[]>([]);

  // Pre-mutates fresh items so they arrive in the viewer matching the current
  // collapse mode, then records their ids for later bulk updates. Diff items
  // are normalized in both directions because the accumulator initializes
  // deleted-file diffs as collapsed by default — without an unconditional
  // overwrite, those would stay collapsed even when the user is in expanded
  // mode. Viewed files arrive collapsed, and are left out while hidden.
  const prepareItemsForViewer = useCallback(
    (
      items: readonly CodeViewItem<CommentMetadata>[]
    ): CodeViewItem<CommentMetadata>[] => {
      const targetCollapsed = collapseModeRef.current === 'collapsed';
      const viewed = viewedItemIdsRef.current;
      for (const item of items) {
        loadedItemIdsRef.current.add(item.id);
        allItemsRef.current.push(item);
        if (item.type === 'diff') {
          item.collapsed = targetCollapsed || viewed.has(item.id);
        }
      }
      return hideViewedRef.current
        ? items.filter((item) => !viewed.has(item.id))
        : [...items];
    },
    [collapseModeRef, hideViewedRef, viewedItemIdsRef]
  );

  const applyCollapseModeToLoaded = useStableCallback(
    (mode: 'expanded' | 'collapsed') => {
      const viewed = viewedItemIdsRef.current;
      const viewer = viewerRef.current;
      if (viewer == null) {
        // The viewer hasn't mounted yet (e.g. persisted themes are still
        // hydrating while the header is already interactive). Rewrite any items
        // already buffered in initialItems so they arrive in the right state
        // once the viewer mounts. New items still streaming in pick up the
        // live collapse mode through prepareItemsForViewer.
        setInitialItems((prev) => {
          let changed = false;
          const next = prev.map((item) => {
            const targetCollapsed = mode === 'collapsed' || viewed.has(item.id);
            if (
              item.type !== 'diff' ||
              (item.collapsed === true) === targetCollapsed
            ) {
              return item;
            }
            changed = true;
            return { ...item, collapsed: targetCollapsed };
          });
          return changed ? next : prev;
        });
        return;
      }

      for (const itemId of loadedItemIdsRef.current) {
        const item = viewer.getItem(itemId);
        if (item == null || item.type !== 'diff') {
          continue;
        }
        const targetCollapsed = mode === 'collapsed' || viewed.has(itemId);
        const current = item.collapsed === true;
        if (current === targetCollapsed) {
          continue;
        }
        item.collapsed = targetCollapsed;
        item.version = getNextItemVersion(item);
        viewer.updateItem(item);
      }
    }
  );

  // Applies a change to the viewed set or the hide-viewed switch to the loaded
  // items: a newly viewed file collapses, an unviewed one returns to the
  // collapse mode, and while hiding, the viewer holds only unviewed files.
  const previousViewedRef = useRef<ReadonlySet<string>>(viewedItemIds);
  const previousHideViewedRef = useRef(hideViewed);
  const syncViewedItems = useStableCallback(() => {
    const previousViewed = previousViewedRef.current;
    const previousHideViewed = previousHideViewedRef.current;
    previousViewedRef.current = viewedItemIds;
    previousHideViewedRef.current = hideViewed;
    const viewer = viewerRef.current;
    if (viewer == null) {
      return;
    }

    allItemsRef.current = allItemsRef.current.map((item) => {
      const viewed = viewedItemIds.has(item.id);
      if (item.type !== 'diff' || viewed === previousViewed.has(item.id)) {
        return item;
      }
      const collapsed = viewed || collapseModeRef.current === 'collapsed';
      const shown = viewer.getItem(item.id);
      if (shown == null) {
        return { ...item, collapsed, version: getNextItemVersion(item) };
      }
      shown.collapsed = collapsed;
      shown.version = getNextItemVersion(shown);
      viewer.updateItem(shown);
      return shown;
    });

    if (hideViewed || previousHideViewed) {
      // Keep the viewer's latest copy of each item, with its comments, before
      // dropping it from the viewer.
      allItemsRef.current = allItemsRef.current.map(
        (item) => viewer.getItem(item.id) ?? item
      );
      viewer
        .getInstance()
        ?.setItems(
          allItemsRef.current.filter(
            (item) => !hideViewed || !viewedItemIds.has(item.id)
          )
        );
    }
  });
  useEffect(syncViewedItems, [hideViewed, syncViewedItems, viewedItemIds]);

  const tryApplyLineHashTarget = useStableCallback(() => {
    const { hash } = window.location;
    const target = parseDiffsHubLineHash(hash);
    if (target == null || viewedItemIdsRef.current.has(target.itemId)) {
      return;
    }

    const applyKey = getLineHashApplyKey(viewerKeyRef.current, hash);
    if (appliedLineHashKeyRef.current === applyKey) {
      return;
    }

    const viewer = viewerRef.current;
    if (viewer == null) {
      return;
    }

    if (applyDiffsHubLineHashTarget(viewer, target)) {
      appliedLineHashKeyRef.current = applyKey;
    }
  });

  const handleLineLinkChange = useStableCallback(
    (selection: CodeViewLineSelection | null) => {
      const nextHash =
        selection == null ? null : formatDiffsHubLineHash(selection);
      appliedLineHashKeyRef.current =
        nextHash == null
          ? null
          : getLineHashApplyKey(viewerKeyRef.current, nextHash);
      replaceLocationHash(nextHash);
    }
  );

  useEffect(() => {
    const patchRequestKey =
      domain == null || domain === '' ? path : `${domain}${path}`;
    const patchSearchParams = new URLSearchParams({ path });
    if (domain != null && domain !== '') {
      patchSearchParams.set('domain', domain);
    }

    const controller = new AbortController();
    const requestId = ++requestIdRef.current;
    const isCurrentRequest = () =>
      requestIdRef.current === requestId && !controller.signal.aborted;

    viewerKeyRef.current = requestId;
    appliedLineHashKeyRef.current = null;
    loadedItemIdsRef.current = new Set();
    allItemsRef.current = [];
    setViewerKey(requestId);
    setInitialItems([]);
    setTreeSource(null);
    setDiffStats(null);
    setCommentFileByItemId(null);
    setCommentSections([]);
    onLoadStart();
    setErrorMessage(null);
    setLoadState('fetching');

    async function loadPatch() {
      try {
        const cacheKeyPrefix = encodeURIComponent(patchRequestKey);
        async function commitFullPatch(patchContent: string) {
          if (!isCurrentRequest()) {
            return;
          }
          setLoadState('parsing');
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

          if (!isCurrentRequest()) {
            return;
          }
          const loadedData = buildDiffsHubData(patchContent, patchRequestKey);
          if (!isCurrentRequest()) {
            return;
          }

          // The forgiving parser can return no files for a plain-text error
          // payload. Only an empty or whitespace-only response means no changes.
          if (
            loadedData.diffStats.fileCount === 0 &&
            patchContent.trim() !== ''
          ) {
            throw new Error(
              'The response did not contain a valid diff. Please try again.'
            );
          }

          setTreeSource(loadedData.treeSource);
          setCommentFileByItemId(loadedData.itemIdToFile);
          setCommentSections([]);
          setDiffStats(loadedData.diffStats);
          setInitialItems(prepareItemsForViewer(loadedData.items));
          setLoadState(
            loadedData.diffStats.fileCount === 0 ? 'empty' : 'ready'
          );
          await yieldToBrowser();
          if (isCurrentRequest()) {
            tryApplyLineHashTarget();
          }
        }

        const response = await fetch(
          `/api/diff?${patchSearchParams}`,
          createPatchRequestInit(
            controller.signal,
            domain == null || domain === '' ? getGitHubToken?.() : undefined
          )
        );

        // Our route returns plain-text errors. Hosting/framework failures can
        // return HTML instead, which must not become the displayed message.
        if (!response.ok) {
          const contentType = response.headers
            .get('Content-Type')
            ?.split(';', 1)[0]
            .trim()
            .toLowerCase();
          const detail =
            contentType === 'text/plain' ? (await response.text()).trim() : '';
          throw new Error(
            detail.length > 0 ? detail : `Request failed (${response.status}).`
          );
        }

        if (response.body == null) {
          const patchContent = await response.text();
          await commitFullPatch(patchContent);
          return;
        }

        setLoadState('streaming');
        await yieldToBrowser();
        if (!isCurrentRequest()) {
          return;
        }

        const accumulator = createDiffsHubDataAccumulator();
        let streamPatchIndex = 0;
        let streamTreePathPrefix: string | undefined;
        let pendingPublishFileCount = 0;
        let pendingTreePublishFileCount = 0;
        let hasPublishedTree = false;
        let hasPublishedInitialItems = false;
        let hasReceivedFirstStreamedFile = false;
        let lastPublishTime = performance.now();
        let lastWorkYieldTime = lastPublishTime;
        let lastTreePublishTime = lastPublishTime;
        const initialPublishFileBatchSize = getInitialBatchSize();

        const publishTreeSource = () => {
          if (pendingTreePublishFileCount === 0 || !isCurrentRequest()) {
            return;
          }

          pendingTreePublishFileCount = 0;
          hasPublishedTree = true;
          lastTreePublishTime = performance.now();
          setCommentFileByItemId(accumulator.itemIdToFile);
          setDiffStats({ ...accumulator.diffStats });
          setTreeSource(snapshotDiffsHubTreeSource(accumulator));
        };

        const publishPendingData = async () => {
          if (pendingPublishFileCount === 0 || !isCurrentRequest()) {
            return;
          }

          pendingPublishFileCount = 0;
          lastPublishTime = performance.now();
          const pendingItems = prepareItemsForViewer(
            takePendingDiffsHubItems(accumulator)
          );
          if (!hasPublishedInitialItems) {
            hasPublishedInitialItems = true;
            publishTreeSource();
            setInitialItems(pendingItems);
          } else {
            const viewer = viewerRef.current;
            if (viewer != null) {
              viewer.addItems(pendingItems);
            } else {
              setInitialItems((prev) => [...prev, ...pendingItems]);
            }
          }
          await yieldToBrowser();
          if (isCurrentRequest()) {
            tryApplyLineHashTarget();
          }
          lastWorkYieldTime = performance.now();
        };

        const publishPendingDataIfNeeded = async () => {
          if (pendingPublishFileCount === 0) {
            return;
          }

          const elapsed = performance.now() - lastPublishTime;
          const publishFileBatchSize = hasPublishedInitialItems
            ? CODE_VIEW_BATCH_COUNT
            : initialPublishFileBatchSize;
          const publishInterval = hasPublishedInitialItems
            ? STREAM_PUBLISH_INTERVAL_MS
            : STREAM_INITIAL_PUBLISH_INTERVAL_MS;
          if (
            pendingPublishFileCount < publishFileBatchSize &&
            elapsed < publishInterval
          ) {
            return;
          }

          await publishPendingData();
        };
        const shouldDeferInitialPublishForBatchTarget = () => {
          if (hasPublishedInitialItems) {
            return false;
          }

          const elapsed = performance.now() - lastPublishTime;
          return (
            pendingPublishFileCount < initialPublishFileBatchSize &&
            elapsed < STREAM_INITIAL_PUBLISH_INTERVAL_MS
          );
        };
        const publishTreeSourceIfNeeded = () => {
          if (pendingTreePublishFileCount === 0) {
            return;
          }

          const elapsed = performance.now() - lastTreePublishTime;
          if (
            hasPublishedTree &&
            pendingTreePublishFileCount < STREAM_TREE_PUBLISH_FILE_BATCH_SIZE &&
            elapsed < STREAM_TREE_PUBLISH_INTERVAL_MS
          ) {
            return;
          }

          publishTreeSource();
        };
        const appendStreamedFile = async (fileText: string) => {
          if (!hasReceivedFirstStreamedFile) {
            hasReceivedFirstStreamedFile = true;
          }

          const patchMetadata = getStreamedPatchMetadata(fileText);
          if (patchMetadata != null) {
            streamTreePathPrefix = getPatchTreePathPrefix(
              patchMetadata,
              streamPatchIndex++
            );
          }

          const fileDiff = processFile(fileText, {
            cacheKey: `${cacheKeyPrefix}-0-${accumulator.fileIndex}`,
            isGitDiff: true,
          });
          if (fileDiff == null) {
            return;
          }

          const itemIdRename = appendFileDiffToDiffsHubData(
            accumulator,
            fileDiff,
            streamTreePathPrefix
          );
          if (itemIdRename != null) {
            applyDiffsHubItemIdRename(viewerRef.current, itemIdRename);
            if (loadedItemIdsRef.current.delete(itemIdRename.oldId)) {
              loadedItemIdsRef.current.add(itemIdRename.newId);
            }
            allItemsRef.current = allItemsRef.current.map((item) =>
              item.id === itemIdRename.oldId
                ? (viewerRef.current?.getItem(itemIdRename.newId) ?? {
                    ...item,
                    id: itemIdRename.newId,
                  })
                : item
            );
          }
          pendingPublishFileCount++;
          pendingTreePublishFileCount++;
          const elapsedWork = performance.now() - lastWorkYieldTime;
          if (elapsedWork >= STREAM_WORK_BUDGET_MS) {
            if (shouldDeferInitialPublishForBatchTarget()) {
              await yieldToBrowser();
              lastWorkYieldTime = performance.now();
            } else {
              await publishPendingData();
            }
          } else {
            await publishPendingDataIfNeeded();
          }
          publishTreeSourceIfNeeded();
        };

        const fallbackPatchContent = await streamGitPatchFiles(
          response.body,
          appendStreamedFile
        );
        if (!isCurrentRequest()) {
          return;
        }

        await publishPendingData();
        publishTreeSource();
        if (fallbackPatchContent != null) {
          await commitFullPatch(fallbackPatchContent);
          return;
        }

        setCommentFileByItemId(new Map(accumulator.itemIdToFile));
        setDiffStats({ ...accumulator.diffStats });
        setLoadState(accumulator.diffStats.fileCount === 0 ? 'empty' : 'ready');
      } catch (error) {
        if (!isCurrentRequest()) {
          return;
        }
        setErrorMessage(getPatchLoadErrorMessage(error));
        setLoadState('error');
      }
    }

    void loadPatch();

    return () => {
      controller.abort();
    };
  }, [
    domain,
    getGitHubToken,
    githubTokenVersion,
    loadAttempt,
    onLoadStart,
    path,
    prepareItemsForViewer,
    tryApplyLineHashTarget,
    viewerRef,
  ]);

  useEffect(() => {
    window.addEventListener('hashchange', tryApplyLineHashTarget);
    tryApplyLineHashTarget();
    return () => {
      window.removeEventListener('hashchange', tryApplyLineHashTarget);
    };
  }, [tryApplyLineHashTarget]);

  // Restore only once the stream includes the target file. An explicit line
  // link takes precedence over the tab's last reading position.
  useEffect(() => {
    if (loadState !== 'ready') return;
    const viewer = viewerRef.current;
    if (viewer == null) return;
    const key = 'diffshub-scroll:' + domain + ':' + path;
    const saved = readPosition(key);
    if (
      saved != null &&
      typeof saved !== 'number' &&
      saved.hash === window.location.hash
    ) {
      viewer.scrollToAnchor(saved.anchor, 'instant');
    }
    function savePosition() {
      writePosition(key, {
        hash: window.location.hash,
        anchor: viewerRef.current?.captureScrollAnchor(),
      });
    }
    window.addEventListener('pagehide', savePosition);
    return () => window.removeEventListener('pagehide', savePosition);
  }, [domain, loadState, path, viewerRef]);

  const retryLoad = useCallback(() => {
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  return {
    applyCollapseModeToLoaded,
    commentFileByItemId,
    commentSections,
    diffStats,
    errorMessage,
    initialItems,
    loadState,
    onLineLinkChange: handleLineLinkChange,
    onViewerReady: tryApplyLineHashTarget,
    retryLoad,
    setCommentSections,
    treeSource,
    viewerKey,
  };
}

function getLineHashApplyKey(viewerKey: number, hash: string): string {
  return `${viewerKey}:${hash}`;
}

function applyDiffsHubLineHashTarget(
  viewer: CodeViewHandle<CommentMetadata, undefined>,
  target: DiffsHubLineHashTarget
): boolean {
  const item = viewer.getItem(target.itemId);
  if (item == null) {
    return false;
  }

  const selectedLines = viewer.getSelectedLines();
  if (
    selectedLines?.id === target.itemId &&
    areSelectionsEqual(selectedLines.range, target.range)
  ) {
    return true;
  }

  if (item.collapsed === true) {
    item.collapsed = false;
    item.version = getNextItemVersion(item);
    if (!viewer.updateItem(item)) {
      return false;
    }
    viewer.getInstance()?.render(true);
  }

  viewer.setSelectedLines({ id: target.itemId, range: target.range });
  viewer.scrollTo({
    type: 'range',
    id: target.itemId,
    range: target.range,
    align: 'center',
    behavior: 'instant',
  });
  return true;
}

function applyDiffsHubItemIdRename(
  viewer: CodeViewHandle<CommentMetadata, undefined> | null,
  rename: DiffsHubItemIdRename
): void {
  viewer?.updateItemId(rename.oldId, rename.newId);
}

function getNextItemVersion(item: { version?: string | number }): number {
  return typeof item.version === 'number' ? item.version + 1 : 1;
}

function createPatchRequestInit(
  signal: AbortSignal,
  token: string | undefined
): RequestInit {
  const normalizedToken = token?.trim();
  if (normalizedToken == null || normalizedToken === '') {
    return { cache: 'no-store', signal };
  }
  return {
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${normalizedToken}`,
    },
    signal,
  };
}

// Bounds messages from both HTTP failures and stream/parser errors so technical
// details cannot overwhelm the status panel or push its retry button away.
function getPatchLoadErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') {
    const message = error.message.trim();
    return message.length > MAX_PATCH_LOAD_ERROR_MESSAGE_LENGTH
      ? `${message.slice(0, MAX_PATCH_LOAD_ERROR_MESSAGE_LENGTH - 1)}…`
      : message;
  }
  return GENERIC_PATCH_LOAD_ERROR_MESSAGE;
}

function replaceLocationHash(hash: string | null): void {
  const { pathname, search } = window.location;
  const nextHash = hash ?? '';
  if (window.location.hash === nextHash) {
    return;
  }

  window.history.replaceState(
    window.history.state,
    '',
    `${pathname}${search}${nextHash}`
  );
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    let didResolve = false;
    const resolveOnce = () => {
      if (didResolve) {
        return;
      }

      didResolve = true;
      window.clearTimeout(timeout);
      resolve();
    };
    const timeout = window.setTimeout(resolveOnce, 50);
    window.requestAnimationFrame(resolveOnce);
  });
}
