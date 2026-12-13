import type { GitStatusEntry } from '@pierre/trees';

import type { DiffsHubFileTreeSource } from './types';

// Shows the reviewer's viewed files in the sidebar tree: dropped when
// `hideViewed` is on, otherwise greyed out with the tree's `ignored` status.
// Runs after the status filter, so viewed files keep their real status there.
export function applyViewedToTreeSource(
  source: DiffsHubFileTreeSource,
  viewedItemIds: ReadonlySet<string>,
  hideViewed: boolean
): DiffsHubFileTreeSource {
  if (viewedItemIds.size === 0) {
    return source;
  }

  const isViewed = (path: string) => {
    const itemId = source.pathToItemId.get(path);
    return itemId != null && viewedItemIds.has(itemId);
  };
  const paths = source.paths.slice(0, source.pathCount);

  if (hideViewed) {
    const visiblePaths = paths.filter((path) => !isViewed(path));
    return {
      gitStatus: source.gitStatus.filter((entry) => !isViewed(entry.path)),
      pathCount: visiblePaths.length,
      paths: visiblePaths,
      pathToItemId: new Map(
        visiblePaths.flatMap((path) => {
          const itemId = source.pathToItemId.get(path);
          return itemId == null ? [] : [[path, itemId] as const];
        })
      ),
    };
  }

  const viewedPaths = paths.filter(isViewed);
  const gitStatus: GitStatusEntry[] = [
    ...source.gitStatus.filter((entry) => !isViewed(entry.path)),
    ...viewedPaths.map((path) => ({ path, status: 'ignored' as const })),
  ];
  return {
    gitStatus,
    pathCount: paths.length,
    paths,
    pathToItemId: source.pathToItemId,
  };
}
