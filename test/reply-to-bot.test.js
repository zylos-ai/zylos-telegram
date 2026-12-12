import { test, expect } from 'vitest';
import { isReplyToBot } from '../src/lib/reply-to-bot.js';

const BOT = 42;

test('reply to a bot message counts', () => {
  expect(isReplyToBot({ message_id: 10, reply_to_message: { message_id: 9, from: { id: BOT } } }, BOT)).toBe(true);
});
test('reply to a human message does not count', () => {
  expect(isReplyToBot({ message_id: 10, reply_to_message: { message_id: 9, from: { id: 7 } } }, BOT)).toBe(false);
});
test('no reply does not count', () => {
  expect(isReplyToBot({ message_id: 10 }, BOT)).toBe(false);
});
test('implicit forum-topic root reply does not count even if the bot created the topic', () => {
  expect(isReplyToBot({ message_id: 10, message_thread_id: 5, reply_to_message: { message_id: 5, from: { id: BOT }, forum_topic_created: { name: 't' } } }, BOT)).toBe(false);
  expect(isReplyToBot({ message_id: 10, message_thread_id: 5, reply_to_message: { message_id: 5, from: { id: BOT } } }, BOT)).toBe(false);
});
test('real reply to the bot inside a forum topic counts', () => {
  expect(isReplyToBot({ message_id: 10, message_thread_id: 5, reply_to_message: { message_id: 8, from: { id: BOT } } }, BOT)).toBe(true);
});
test('unknown bot id never counts', () => {
  expect(isReplyToBot({ message_id: 10, reply_to_message: { message_id: 9, from: { id: BOT } } }, undefined)).toBe(false);
});
