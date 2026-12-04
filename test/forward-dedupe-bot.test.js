import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Telegraf, Telegram } from 'telegraf';

// End to end through the real Telegraf dispatch: what reaches C4 for forwarded,
// plain and repeated Telegram messages.
// C4 is the real sendToC4 with c4-receive replaced: a call in `hang` never
// returns (the process dies while it runs); every other call is stored by C4.
const fixture = vi.hoisted(() => ({ dir: '', calls: [], stored: [], hang: new Set() }));
vi.mock('../src/lib/config.js', () => ({
  loadConfig: () => ({ owner: { chat_id: '123' }, dmPolicy: 'open', groups: {}, features: { download_media: false } }),
  saveConfig: vi.fn(),
  getEnv: name => name === 'TELEGRAM_BOT_TOKEN' ? 'fixture-token' : '',
  get DATA_DIR() { return fixture.dir; },
}));
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal();
  return {
    ...real,
    execFile(file, args, opts, cb) {
      if (!Array.isArray(args) || !String(args[0]).endsWith('c4-receive.js')) return real.execFile(file, args, opts, cb);
      const call = [args[args.indexOf('--endpoint') + 1].split('|')[0], args[args.indexOf('--content') + 1]];
      fixture.calls.push(call);
      if (!fixture.hang.has(call[1])) setImmediate(() => { fixture.stored.push(call); cb(null, '{"ok":true}', ''); });
      return { on() {} };
    },
  };
});
vi.mock('http', () => ({
  default: { createServer: () => ({ on: vi.fn(), listen: vi.fn(), close: vi.fn() }) },
}));

let shutdown;
afterAll(() => {
  shutdown?.();
  vi.restoreAllMocks();
  if (fixture.dir) fs.rmSync(fixture.dir, { recursive: true, force: true });
});

let bot;
// Load src/bot.js as a fresh process would: a new module instance on the same data dir.
async function startBot() {
  shutdown?.();
  shutdown = undefined;
  vi.resetModules();
  const once = process.once.bind(process);
  const signalSpy = vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event === 'SIGTERM') shutdown = listener;
    else if (event !== 'SIGINT') return once(event, listener);
    return process;
  });
  await import('../src/bot.js');
  signalSpy.mockRestore();
}

let updateId = 0;
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const receive = async (chatId, messageId, text, extra = {}) => {
  await bot.handleUpdate({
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
  await settle();
};
const stored = () => fixture.stored.splice(0);

beforeAll(async () => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-forward-dedupe-'));
  vi.spyOn(Telegraf.prototype, 'launch').mockImplementation(async function () {
    bot = this;
    bot.botInfo = { id: 999, is_bot: true, username: 'fixturebot', first_name: 'Fixture' };
  });
  vi.spyOn(Telegraf.prototype, 'stop').mockImplementation(() => {});
  vi.spyOn(Telegram.prototype, 'callApi').mockResolvedValue({});
  await startBot();
});

it('tags forwards, leaves plain messages unchanged and lets each message in once', async () => {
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

  expect(stored()).toEqual([
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 Alice]\nfrom a friend\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 Daily News]\nchannel post\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: [转发自 未知来源]\nwho knows\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: my own words [x]\n</current-message>'],
  ]);

  // 2. the same message delivered again (same chat + message id) enters once;
  //    the same message id in another chat, and a new message id, still enter
  await receive(123, 10, 'from a friend', {
    forward_origin: { type: 'user', date: 1, sender_user: { id: 77, is_bot: false, first_name: 'Alice' } },
  });
  await receive(123, 13, 'my own words [x]');
  await receive(456, 10, 'same id, other chat');
  await receive(123, 14, 'my own words [x]');

  expect(stored()).toEqual([
    ['456', '[TG DM]\n<current-message>\nGuest said: same id, other chat\n</current-message>'],
    ['123', '[TG DM]\n<current-message>\nOwner said: my own words [x]\n</current-message>'],
  ]);

  // 3. after a restart, messages C4 already took are still not passed on again
  await startBot();
  await receive(123, 10, 'from a friend', {
    forward_origin: { type: 'user', date: 1, sender_user: { id: 77, is_bot: false, first_name: 'Alice' } },
  });
  await receive(123, 14, 'my own words [x]');
  expect(stored()).toEqual([]);
});

it('a message redelivered after a restart that cut its handling short reaches C4 once', async () => {
  const row = '[TG DM]\n<current-message>\nOwner said: cut short\n</current-message>';
  // the process dies while this message is being passed to C4
  fixture.hang.add(row);
  await receive(123, 20, 'cut short');
  expect(stored()).toEqual([]);
  // while still handled in this process, a second delivery is not let in
  fixture.calls.length = 0;
  await receive(123, 20, 'cut short');
  expect(fixture.calls).toEqual([]);

  // restart: Telegram hands the unconfirmed update over again, and now C4 takes it
  fixture.hang.delete(row);
  await startBot();
  await receive(123, 20, 'cut short');
  expect(stored()).toEqual([['123', row]]);

  // from here on it is a duplicate, in this process and after another restart
  await receive(123, 20, 'cut short');
  await startBot();
  await receive(123, 20, 'cut short');
  expect(stored()).toEqual([]);
});
