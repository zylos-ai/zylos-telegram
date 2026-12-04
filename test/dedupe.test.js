import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeduper, dedupeKey } from '../src/lib/dedupe.js';

const dirs = [];
const tmpFile = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dedupe-'));
  dirs.push(dir);
  return path.join(dir, 'seen-messages.log');
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('inbound dedupe', () => {
  it('lets the same message (chat + message id) in only once', () => {
    const d = createDeduper();
    expect(d.isDuplicate(123, 1)).toBe(false);
    expect(d.isDuplicate(123, 1)).toBe(true);
    expect(d.isDuplicate('123', 1)).toBe(true);
  });

  it('never swallows another message or the same message id in another chat', () => {
    const d = createDeduper();
    expect(d.isDuplicate(123, 1)).toBe(false);
    expect(d.isDuplicate(123, 2)).toBe(false);
    expect(d.isDuplicate(456, 1)).toBe(false);
    expect(d.isDuplicate(-100123, 1)).toBe(false);
    expect(dedupeKey(1, 23)).not.toBe(dedupeKey(12, 3));
  });

  it('does not dedupe when the key is incomplete', () => {
    const d = createDeduper();
    expect(d.isDuplicate(undefined, 1)).toBe(false);
    expect(d.isDuplicate(undefined, 1)).toBe(false);
    expect(d.isDuplicate(5, null)).toBe(false);
    expect(d.isDuplicate(5, null)).toBe(false);
  });

  it('keeps a bounded number of keys, dropping the oldest', () => {
    const d = createDeduper({ max: 2 });
    d.isDuplicate(1, 1); d.isDuplicate(1, 2); d.isDuplicate(1, 3);
    expect(d.size).toBe(2);
    expect(d.isDuplicate(1, 3)).toBe(true);
    expect(d.isDuplicate(1, 1)).toBe(false);
  });

  it('still knows a message after a restart, and keeps the file bounded', () => {
    const file = tmpFile();
    const first = createDeduper({ file, max: 3 });
    expect(first.isDuplicate(123, 1)).toBe(false);
    const second = createDeduper({ file, max: 3 });
    expect(second.isDuplicate(123, 1)).toBe(true);
    expect(second.isDuplicate(456, 1)).toBe(false);
    for (let i = 2; i < 20; i++) second.isDuplicate(123, i);
    expect(fs.readFileSync(file, 'utf8').trim().split('\n').length).toBeLessThanOrEqual(6);
    const third = createDeduper({ file, max: 3 });
    expect(third.isDuplicate(123, 19)).toBe(true);
  });
});
