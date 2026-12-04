/**
 * Inbound message dedupe by (chat id, message id).
 *
 * Telegram can hand the same update to the bot more than once (a restart before
 * the polling offset was confirmed, webhook retries). A Telegram message is
 * identified by the chat it is in plus its message_id, so that pair is the key:
 * the same message enters once; another message, or the same message_id in
 * another chat, is never swallowed.
 *
 * A message is first claimed in memory, which stops a second delivery while the
 * first is still being handled. Its key is written to disk only once C4 has
 * taken the message (sendToC4 settles the receipt with 'sent' or 'committed').
 * If the process dies before that, the key was never written, so the update
 * Telegram hands over again after the restart goes through: a message passed on
 * twice is cheaper than one lost. When C4 did not take it, the claim is dropped.
 *
 * Stored keys are kept in memory (bounded, oldest dropped first) and, when a file
 * is given, appended to it one per line so a restart still knows them. The file
 * is compacted on load and whenever it grows past twice the kept keys.
 */

import fs from 'fs';
import { AsyncLocalStorage } from 'node:async_hooks';

const DEFAULT_MAX = 5000;
/** sendToC4 outcomes meaning C4 holds the message. */
const STORED_OUTCOMES = new Set(['sent', 'committed']);

export function dedupeKey(chatId, messageId) {
  if (chatId === undefined || chatId === null || messageId === undefined || messageId === null) return null;
  return `${chatId}:${messageId}`;
}

const boundedAdd = (set, key, max) => {
  set.add(key);
  while (set.size > max) set.delete(set.values().next().value);
};

export function createDeduper({ max = DEFAULT_MAX, file = null, fsImpl = fs } = {}) {
  const stored = new Set();
  const pending = new Set();
  let appended = 0;

  const compact = () => {
    fsImpl.writeFileSync(file, stored.size ? [...stored].join('\n') + '\n' : '');
    appended = 0;
  };

  if (file) {
    try {
      if (fsImpl.existsSync(file)) {
        for (const line of fsImpl.readFileSync(file, 'utf8').split('\n')) {
          if (line) boundedAdd(stored, line, max);
        }
        compact();
      }
    } catch (err) {
      console.log(`[telegram] Failed to load seen messages: ${err.message}`);
    }
  }

  const store = (key) => {
    pending.delete(key);
    if (stored.has(key)) return;
    boundedAdd(stored, key, max);
    if (!file) return;
    try {
      // Rewrite once the file holds twice the kept keys, so it stays bounded.
      if (++appended > max) compact();
      else fsImpl.appendFileSync(file, key + '\n');
    } catch (err) {
      console.log(`[telegram] Failed to record seen message: ${err.message}`);
    }
  };

  return {
    /**
     * Claim (chatId, messageId) for handling. Returns null when the message was
     * already taken by C4 or is being handled now; otherwise a receipt whose
     * settle(outcome) is called with the sendToC4 outcome.
     */
    claim(chatId, messageId) {
      const key = dedupeKey(chatId, messageId);
      if (key === null) return { key: null, settle() {} };
      if (stored.has(key) || pending.has(key)) return null;
      boundedAdd(pending, key, max);
      return {
        key,
        settle(outcome) {
          if (STORED_OUTCOMES.has(outcome)) store(key);
          else if (!stored.has(key)) pending.delete(key);
        },
      };
    },
    /** True when C4 has taken (chatId, messageId) and its key is kept. */
    isStored(chatId, messageId) {
      return stored.has(dedupeKey(chatId, messageId));
    },
    get size() { return stored.size; },
  };
}

// The receipt of the inbound message being handled follows its handler through
// awaits and callbacks, so sendToC4 can settle it without every call site
// passing it along.
const inboundScope = new AsyncLocalStorage();

/** Run fn (the rest of the handlers for one message) with that message's receipt. */
export function withInboundReceipt(receipt, fn) {
  return inboundScope.run(receipt, fn);
}

/** The receipt of the inbound message whose handler is running, if any. */
export function currentInboundReceipt() {
  return inboundScope.getStore();
}
