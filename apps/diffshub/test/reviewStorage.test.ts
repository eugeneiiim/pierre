import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';

import { readReviewPaths, writeReviewPaths } from '../lib/reviewStorage';

test('folder changes survive fresh reads without overwriting viewed files or other reviews', () => {
  const dom = new JSDOM('', { url: 'https://diffshub.com' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: dom.window.localStorage,
  });
  try {
    const key = 'diffshub-collapsed:review';
    const viewed = 'diffshub-viewed:review';
    dom.window.localStorage.setItem(viewed, '["src/lib/a.ts"]');
    writeReviewPaths(key, new Set(['src/', 'src/lib/']));
    const folders = readReviewPaths(key);
    folders.delete('src/');
    writeReviewPaths(key, folders);
    expect([...readReviewPaths(key)]).toEqual(['src/lib/']);
    expect(readReviewPaths('diffshub-collapsed:other').size).toBe(0);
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
