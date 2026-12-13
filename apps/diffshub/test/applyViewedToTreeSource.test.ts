import { describe, expect, test } from 'bun:test';

import { applyViewedToTreeSource } from '../lib/applyViewedToTreeSource';
import type { DiffsHubFileTreeSource } from '../lib/types';

const source: DiffsHubFileTreeSource = {
  gitStatus: [
    { path: 'a.ts', status: 'added' },
    { path: 'c.ts', status: 'deleted' },
  ],
  pathCount: 3,
  paths: ['a.ts', 'b.ts', 'c.ts'],
  pathToItemId: new Map([
    ['a.ts', 'a.ts'],
    ['b.ts', 'b.ts'],
    ['c.ts', 'c.ts'],
  ]),
};

describe('applyViewedToTreeSource', () => {
  test('returns the source unchanged when nothing is viewed', () => {
    expect(applyViewedToTreeSource(source, new Set(), true)).toBe(source);
  });

  test('greys out viewed files with the ignored status', () => {
    const result = applyViewedToTreeSource(
      source,
      new Set(['a.ts', 'b.ts']),
      false
    );
    expect(result.paths).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(result.gitStatus).toEqual([
      { path: 'c.ts', status: 'deleted' },
      { path: 'a.ts', status: 'ignored' },
      { path: 'b.ts', status: 'ignored' },
    ]);
  });

  test('drops viewed files when hiding them', () => {
    const result = applyViewedToTreeSource(
      source,
      new Set(['a.ts', 'b.ts']),
      true
    );
    expect(result.paths).toEqual(['c.ts']);
    expect(result.pathCount).toBe(1);
    expect(result.gitStatus).toEqual([{ path: 'c.ts', status: 'deleted' }]);
    expect([...result.pathToItemId]).toEqual([['c.ts', 'c.ts']]);
  });

  test('ignores paths past pathCount in a growing streamed array', () => {
    const streaming = { ...source, pathCount: 2 };
    const result = applyViewedToTreeSource(streaming, new Set(['a.ts']), true);
    expect(result.paths).toEqual(['b.ts']);
  });
});
