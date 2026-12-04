import { afterAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Telegraf, Telegram } from 'telegraf';

// End to end through the real Telegraf dispatch: what reaches C4 for forwarded,
// plain and repeated Telegram messages.
const fixture = vi.hoisted(() => ({ dir: '', sendToC4: vi.fn() }));
vi.mock('../src/lib/config.js', () => ({
  loadConfig: () => ({ owner: { chat_id: '123' }, dmPolicy: 'open', groups: {}, features: { download_media: false } }),
  saveConfig: vi.fn(),
  getEnv: name => name === 'TELEGRAM_BOT_TOKEN' ? 'fixture-token' : '',
  get DATA_DIR() { return fixture.dir; },
}));
vi.mock('../src/lib/c4.js', () => ({ sendToC4: fixture.sendToC4 }));
vi.mock('http', () => ({
  default: { createServer: () => ({ on: vi.fn(), listen: vi.fn(), close: vi.fn() }) },
}));

let shutdown;
afterAll(() => {
  shutdown?.();
  vi.restoreAllMocks();
  if (fixture.dir) fs.rmSync(fixture.dir, { recursive: true, force: true });
});

it('tags forwards, leaves plain messages unchanged and lets each message in once', async () => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-forward-dedupe-'));
  let bot;
  vi.spyOn(Telegraf.prototype, 'launch').mockImplementation(async function () {
    bot = this;
    bot.botInfo = { id: 999, is_bot: true, username: 'fixturebot', first_name: 'Fixture' };
  });
  vi.spyOn(Telegraf.prototype, 'stop').mockImplementation(() => {});
  vi.spyOn(Telegram.prototype, 'callApi').mockResolvedValue({});
  const once = process.once.bind(process);
  const signalSpy = vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event === 'SIGTERM') shutdown = listener;
    else if (event !== 'SIGINT') return once(event, listener);
    return process;
  });
  await import('../src/bot.js');
  signalSpy.mockRestore();

  let updateId = 0;
  const receive = (chatId, messageId, text, extra = {}) => bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: messageId,
      date: 1,
      from: { id: chatId, is_bot: false, first_name: chatId === 123 ? 'Owner' : 'Guest' },
      chat: { id: chatId, type: 'private', first_name: chatId === 123 ? 'Owner' : 'Guest' },
      text,
      ...extra,
    },
  });
  const delivered = () => fixture.sendToC4.mock.calls.map(([, endpoint, message]) => [endpoint.split('|')[0], message]);

  // 1. a forwarded message gets the tag; unknown source falls back to 未知来源
  await receive(123, 10, 'from a friend', {
    forward_origin: { type: 'user', date: 1, sender_user: { id: 77, is_bot: false, first_name: 'Alice' } },
  });
  await receive(123, 11, 'channel post', {
    forward_origin: { type: 'channel', date: 1, message_id: 5, chat: { id: -1009, type: 'channel', title: 'Daily News' } },
  });
  await receive(123, 12, 'who knows', { forward_origin: { type: 'hidden_user', date: 1, sender_user_name: '' } });
  // non-forwarded: byte-for-byte the pre-change format
  await receive(123, 13, 'my own words [x]');

  expect(delivered()).toEqual([
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 Alice]\nfrom a friend\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 Daily News]\nchannel post\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 未知来源]\nwho knows\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: my own words [x]\n</current-message>'],
  ]);

  // 2. the same message delivered again (same chat + message id) enters once;
  //    the same message id in another chat, and a new message id, still enter
  fixture.sendToC4.mockClear();
  await receive(123, 10, 'from a friend', {
    forward_origin: { type: 'user', date: 1, sender_user: { id: 77, is_bot: false, first_name: 'Alice' } },
  });
  await receive(123, 13, 'my own words [x]');
  await receive(456, 10, 'same id, other chat');
  await receive(123, 14, 'my own words [x]');

  expect(delivered()).toEqual([
    ['456', '[TG DM]\n<current-message>\nGuest said: same id, other chat\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: my own words [x]\n</current-message>'],
  ]);
});
