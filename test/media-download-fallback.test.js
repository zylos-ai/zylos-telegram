import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Telegraf, Telegram } from 'telegraf';

const fixture = vi.hoisted(() => ({ dir: '', sendToC4: vi.fn(), execFile: vi.fn() }));
vi.mock('../src/lib/config.js', () => ({
  loadConfig: () => ({ owner: { chat_id: '123' }, features: { download_media: true }, groups: {} }),
  saveConfig: vi.fn(),
  getEnv: name => name === 'TELEGRAM_BOT_TOKEN' ? 'fixture-token' : '',
  get DATA_DIR() { return fixture.dir; },
}));
vi.mock('../src/lib/c4.js', () => ({ sendToC4: fixture.sendToC4 }));
vi.mock('child_process', () => ({ execFile: fixture.execFile }));
vi.mock('http', () => ({
  default: { createServer: () => ({ on: vi.fn(), listen: vi.fn(), close: vi.fn() }) },
}));

let bot, getFile, callApi, shutdown;
afterAll(() => {
  shutdown?.();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (fixture.dir) fs.rmSync(fixture.dir, { recursive: true, force: true });
});

beforeAll(async () => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-download-fallback-'));
  vi.stubEnv('HOME', fixture.dir);
  vi.stubEnv('ZYLOS_DIR', path.join(fixture.dir, 'zylos'));
  vi.useFakeTimers();

  vi.spyOn(Telegraf.prototype, 'launch').mockImplementation(async function () {
    bot = this;
    bot.botInfo = { id: 999, is_bot: true, username: 'fixturebot', first_name: 'Fixture' };
  });
  vi.spyOn(Telegraf.prototype, 'stop').mockImplementation(() => {});
  getFile = vi.spyOn(Telegram.prototype, 'getFile');
  callApi = vi.spyOn(Telegram.prototype, 'callApi').mockResolvedValue({});
  const once = process.once.bind(process);
  const signalSpy = vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event === 'SIGTERM') shutdown = listener;
    else if (event !== 'SIGINT') return once(event, listener);
    return process;
  });
  await import('../src/bot.js');
  signalSpy.mockRestore();
});

beforeEach(() => {
  fixture.sendToC4.mockReset();
  fixture.sendToC4.mockImplementation((_channel, _endpoint, _message, done) => done());
  fixture.execFile.mockReset();
  getFile.mockReset();
  callApi.mockClear();
});

it('forwards a private photo caption when all getFile attempts time out', async () => {
  getFile.mockImplementation(() => new Promise(() => {}));

  const caption = 'Here is the client log screenshot';
  const completed = bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 1,
      from: { id: 123, is_bot: false, first_name: 'Owner', username: 'owner' },
      chat: { id: 123, type: 'private', first_name: 'Owner' },
      photo: [{ file_id: 'photo-fixture', file_unique_id: 'unique', width: 10, height: 10 }],
      caption,
    },
  });

  await vi.advanceTimersByTimeAsync(46499);
  expect(getFile).toHaveBeenCalledTimes(3);
  expect(fixture.sendToC4).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  await completed;
  expect(fixture.sendToC4).toHaveBeenCalledExactlyOnceWith(
    'telegram', '123|msg:1|req:123:1', expect.any(String), expect.any(Function)
  );
  const [, , forwarded] = fixture.sendToC4.mock.calls[0];
  expect(forwarded).toContain(caption + '\n[photo could not be downloaded: getFile failed after 3 attempts');
  expect(forwarded).not.toContain(' ---- file: ');
  expect(callApi.mock.calls.filter(([method]) => method === 'sendMessage')).toEqual([
    ['sendMessage', expect.objectContaining({ chat_id: 123, text: 'Failed to download photo.' })],
  ]);
});

it('forwards the caption of a private file over the bot download limit without downloading', async () => {
  getFile.mockResolvedValue({ file_path: 'documents/fixture.zip' });
  const caption = 'Here is the client log archive';
  await bot.handleUpdate({
    update_id: 2,
    message: {
      message_id: 2,
      date: 1,
      from: { id: 123, is_bot: false, first_name: 'Owner', username: 'owner' },
      chat: { id: 123, type: 'private', first_name: 'Owner' },
      document: {
        file_id: 'large-file', file_unique_id: 'large-unique', file_name: 'logs.zip',
        file_size: 25 * 1024 * 1024,
      },
      caption,
    },
  });

  expect(getFile).not.toHaveBeenCalled();
  expect(fixture.execFile).not.toHaveBeenCalled();
  expect(fixture.sendToC4).toHaveBeenCalledExactlyOnceWith(
    'telegram', '123|msg:2|req:123:2', expect.any(String), expect.any(Function)
  );
  const [, , forwarded] = fixture.sendToC4.mock.calls[0];
  expect(forwarded).toContain(caption + '\n[file could not be downloaded: 26214400 bytes');
  expect(forwarded).toContain("Telegram's 20MB bot download limit");
  expect(forwarded).not.toContain(' ---- file: ');
  expect(callApi.mock.calls.filter(([method]) => method === 'sendMessage')).toEqual([
    ['sendMessage', expect.objectContaining({ chat_id: 123 })],
  ]);
});

it('downloads a private video using HTTPS_PROXY and forwards its attachment through C4', async () => {
  const proxy = 'http://127.0.0.1:18082';
  vi.stubEnv('TELEGRAM_PROXY_URL', undefined);
  vi.stubEnv('HTTPS_PROXY', proxy);
  vi.stubEnv('https_proxy', undefined);
  vi.stubEnv('PROXY', undefined);
  const writeCurlConfig = vi.fn();
  getFile.mockResolvedValue({ file_path: 'videos/fixture.mp4' });
  fixture.execFile.mockImplementation((_command, args, _options, callback) => {
    fs.writeFileSync(args[args.indexOf('-o') + 1], 'fixture video');
    callback(null);
    return { stdin: { end: writeCurlConfig } };
  });

  await bot.handleUpdate({
    update_id: 3,
    message: {
      message_id: 3,
      date: 1,
      from: { id: 123, is_bot: false, first_name: 'Owner', username: 'owner' },
      chat: { id: 123, type: 'private', first_name: 'Owner' },
      video: {
        file_id: 'video-file', file_unique_id: 'video-unique', file_size: 5 * 1024 * 1024,
        width: 320, height: 240, duration: 2,
      },
    },
  });

  expect(getFile).toHaveBeenCalledExactlyOnceWith('video-file');
  expect(fixture.execFile).toHaveBeenCalledOnce();
  const [command, argv] = fixture.execFile.mock.calls[0];
  expect(command).toBe('curl');
  expect(argv.slice(0, 2)).toEqual(['-K', '-']);
  expect(argv.join(' ')).not.toMatch(/fixture-token|127\.0\.0\.1:18082/);
  expect(writeCurlConfig).toHaveBeenCalledExactlyOnceWith(
    'url = "https://api.telegram.org/file/botfixture-token/videos/fixture.mp4"\n'
    + `proxy = "${proxy}"\n`
  );
  const localPath = argv[argv.indexOf('-o') + 1];
  expect(path.basename(localPath)).toMatch(/^video-.*\.mp4$/);
  expect(fixture.sendToC4).toHaveBeenCalledExactlyOnceWith(
    'telegram', '123|msg:3|req:123:3', expect.any(String), expect.any(Function)
  );
  const [, , forwarded] = fixture.sendToC4.mock.calls[0];
  expect(forwarded).toContain('[sent a video]');
  expect(forwarded).toContain(' ---- file: ' + localPath);
});
