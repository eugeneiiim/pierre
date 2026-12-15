import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';

import {
  readPosition,
  readReviewPaths,
  writePosition,
  writeReviewPaths,
} from '../lib/reviewStorage';

test('restores a diff line and tree offset and ignores broken anchors', () => {
  const dom = new JSDOM('', { url: 'https://diffshub.com' });
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    'sessionStorage'
  );
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: dom.window.sessionStorage,
  });
  try {
    const saved: ReturnType<typeof readPosition> = {
      hash: '',
      anchor: {
        type: 'line',
        id: 'src/file.ts',
        lineNumber: 35,
        side: 'additions',
        viewportOffset: 48,
      },
    };
    writePosition('diff', saved);
    writePosition('tree', 123);
    expect(readPosition('diff')).toEqual(saved);
    expect(readPosition('tree')).toBe(123);
    writePosition('diff', { hash: '', anchor: { type: 'line' } });
    expect(readPosition('diff')).toBeNull();
  } finally {
    if (original != null)
      Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
    dom.window.close();
  }
});

test('folder changes survive fresh reads without overwriting viewed files or other reviews', () => {
  const dom = new JSDOM('', { url: 'https://diffshub.com' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: dom.window.localStorage,
  });
  try {
    const key = 'diffshub-opened:review';
    const viewed = 'diffshub-viewed:review';
    dom.window.localStorage.setItem(viewed, '["src/lib/a.ts"]');
    writeReviewPaths(key, new Set(['src/', 'src/lib/']));
    const folders = readReviewPaths(key);
    folders.delete('src/');
    writeReviewPaths(key, folders);
    expect([...readReviewPaths(key)]).toEqual(['src/lib/']);
    expect(readReviewPaths('diffshub-opened:other').size).toBe(0);
    expect([...readReviewPaths(viewed)]).toEqual(['src/lib/a.ts']);
    dom.window.localStorage.setItem(key, 'invalid');
    expect(readReviewPaths(key).size).toBe(0);
  } finally {
    if (original != null)
      Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    dom.window.close();
  }
});
