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

// A message handed to C4: claimed, then settled with sendToC4's outcome.
const deliver = (d, chatId, messageId, outcome = 'sent') => {
  const receipt = d.claim(chatId, messageId);
  if (receipt) receipt.settle(outcome);
  return receipt !== null;
};

describe('inbound dedupe', () => {
  it('lets the same message (chat + message id) in only once', () => {
    const d = createDeduper();
    expect(deliver(d, 123, 1)).toBe(true);
    expect(deliver(d, 123, 1)).toBe(false);
    expect(deliver(d, '123', 1)).toBe(false);
  });

  it('holds back a second delivery while the first is still being handled', () => {
    const d = createDeduper();
    const receipt = d.claim(123, 1);
    expect(receipt).not.toBe(null);
    expect(d.claim(123, 1)).toBe(null);
    receipt.settle('committed');
    expect(d.claim(123, 1)).toBe(null);
    expect(d.isStored(123, 1)).toBe(true);
  });

  it('forgets a message C4 did not take, so it can come in again', () => {
    const d = createDeduper();
    for (const outcome of ['rejected', 'uncertain', 'failed']) {
      d.claim(123, 1).settle(outcome);
      expect(d.isStored(123, 1)).toBe(false);
    }
    expect(deliver(d, 123, 1)).toBe(true);
  });

  it('never swallows another message or the same message id in another chat', () => {
    const d = createDeduper();
    expect(deliver(d, 123, 1)).toBe(true);
    expect(deliver(d, 123, 2)).toBe(true);
    expect(deliver(d, 456, 1)).toBe(true);
    expect(deliver(d, -100123, 1)).toBe(true);
    expect(dedupeKey(1, 23)).not.toBe(dedupeKey(12, 3));
  });

  it('does not dedupe when the key is incomplete', () => {
    const d = createDeduper();
    expect(deliver(d, undefined, 1)).toBe(true);
    expect(deliver(d, undefined, 1)).toBe(true);
    expect(deliver(d, 5, null)).toBe(true);
    expect(deliver(d, 5, null)).toBe(true);
  });

  it('keeps a bounded number of keys, dropping the oldest', () => {
    const d = createDeduper({ max: 2 });
    deliver(d, 1, 1); deliver(d, 1, 2); deliver(d, 1, 3);
    expect(d.size).toBe(2);
    expect(deliver(d, 1, 3)).toBe(false);
    expect(deliver(d, 1, 1)).toBe(true);
  });

  it('still knows a message after a restart, and keeps the file bounded', () => {
    const file = tmpFile();
    const first = createDeduper({ file, max: 3 });
    expect(deliver(first, 123, 1)).toBe(true);
    const second = createDeduper({ file, max: 3 });
    expect(deliver(second, 123, 1)).toBe(false);
    expect(deliver(second, 456, 1)).toBe(true);
    for (let i = 2; i < 20; i++) deliver(second, 123, i);
    expect(fs.readFileSync(file, 'utf8').trim().split('\n').length).toBeLessThanOrEqual(6);
    const third = createDeduper({ file, max: 3 });
    expect(deliver(third, 123, 19)).toBe(false);
  });

  it('lets a message in again after a restart that cut its handling short, then only once', () => {
    const file = tmpFile();
    const first = createDeduper({ file });
    expect(first.claim(123, 7)).not.toBe(null); // claimed, then the process dies before C4 has it
    const second = createDeduper({ file });
    expect(deliver(second, 123, 7)).toBe(true); // Telegram hands it over again: it goes through
    expect(deliver(second, 123, 7)).toBe(false);
    const third = createDeduper({ file });
    expect(deliver(third, 123, 7)).toBe(false);
  });
});
