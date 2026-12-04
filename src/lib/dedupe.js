/**
 * Inbound message dedupe by (chat id, message id).
 *
 * Telegram can hand the same update to the bot more than once (a restart before
 * the polling offset was confirmed, webhook retries). A Telegram message is
 * identified by the chat it is in plus its message_id, so that pair is the key:
 * the same message enters once; another message, or the same message_id in
 * another chat, is never swallowed.
 *
 * Keys are kept in memory (bounded, oldest dropped first) and, when a file is
 * given, appended to it one per line so a restart still knows them. The file is
 * compacted on load and whenever it grows past twice the kept keys.
 */

import fs from 'fs';

const DEFAULT_MAX = 5000;

export function dedupeKey(chatId, messageId) {
  if (chatId === undefined || chatId === null || messageId === undefined || messageId === null) return null;
  return `${chatId}:${messageId}`;
}

export function createDeduper({ max = DEFAULT_MAX, file = null, fsImpl = fs } = {}) {
  const seen = new Set();
  let appended = 0;

  const compact = () => {
    fsImpl.writeFileSync(file, seen.size ? [...seen].join('\n') + '\n' : '');
    appended = 0;
  };

  const remember = (key) => {
    seen.add(key);
    while (seen.size > max) seen.delete(seen.values().next().value);
  };

  if (file) {
    try {
      if (fsImpl.existsSync(file)) {
        for (const line of fsImpl.readFileSync(file, 'utf8').split('\n')) {
          if (line) remember(line);
        }
        compact();
      }
    } catch (err) {
      console.log(`[telegram] Failed to load seen messages: ${err.message}`);
    }
  }

  return {
    /** true when (chatId, messageId) was seen before; otherwise records it and returns false. */
    isDuplicate(chatId, messageId) {
      const key = dedupeKey(chatId, messageId);
      if (key === null) return false;
      if (seen.has(key)) return true;
      remember(key);
      if (file) {
        try {
          // Rewrite once the file holds twice the kept keys, so it stays bounded.
          if (++appended > max) compact();
          else fsImpl.appendFileSync(file, key + '\n');
        } catch (err) {
          console.log(`[telegram] Failed to record seen message: ${err.message}`);
        }
      }
      return false;
    },
    get size() { return seen.size; },
  };
}
