import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const capture = vi.hoisted(() => ({ bot: vi.fn(), callApi: vi.fn() }));
vi.mock('telegraf', () => ({ Telegraf: class {
  constructor(token, options) { capture.bot(token, options); }
  telegram = { getMe: async () => ({ id: 42 }), callApi: capture.callApi };
} }));

let root, home;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sandbox-'));
  home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([false, true])('runs lifecycle hooks and downloads with ZYLOS_DIR set=%s', async (setRoot) => {
  const selected = setRoot ? path.join(root, 'instance') : path.join(home, 'zylos');
  const data = path.join(selected, 'components', 'telegram');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(selected);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(selected, '.env'), 'TELEGRAM_BOT_TOKEN=projected-fixture\n');
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
config=$(cat)
printf '%s' "$config" | grep -q 'botprojected-fixture/' || exit 1
printf '%s\\n' "$config" | grep -Fxq 'proxy = "http://127.0.0.1:18080"' || exit 1
for arg do
  case "$arg" in
    *projected-fixture*|*127.0.0.1:18080*) exit 1 ;;
  esac
  if [ "$arg" = "-o" ]; then
    output=next
  elif [ "$output" = next ]; then
    printf 'fixture media' > "$arg"
    exit 0
  fi
done
printf '%s' '{"ok":true,"result":{"file_path":"files/test.txt"}}'
`, { mode: 0o755 });

  const env = {
    HOME: home, PATH: bin + path.delimiter + process.env.PATH,
    HTTPS_PROXY: 'http://127.0.0.1:18080',
    ...(setRoot ? { ZYLOS_DIR: selected } : {}),
  };
  const run = (entry, ...args) => execFileSync(process.execPath,
    [fileURLToPath(new URL('../' + entry, import.meta.url)), ...args],
    { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const install = run('hooks/post-install.js');
  expect(install).toContain('Set TELEGRAM_BOT_TOKEN in the host instance .env');
  expect(install).not.toContain('not found');
  run('hooks/pre-upgrade.js');
  expect(fs.readFileSync(path.join(data, 'config.json.backup'), 'utf8')).toBe(
    fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
  run('hooks/post-upgrade.js');
  expect(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).features.download_media).toBe(true);

  for (const entry of ['scripts/download.js', 'scripts/download-media.js']) {
    const file = run(entry, 'fake-file-id');
    expect(path.dirname(file)).toBe(path.join(data, 'media'));
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture media');
  }

  vi.stubEnv('HOME', home);
  vi.stubEnv('ZYLOS_DIR', env.ZYLOS_DIR);
  vi.stubEnv('TELEGRAM_BOT_TOKEN', undefined);
  const { MEDIA_DIR } = await import('../src/lib/media.js');
  expect(MEDIA_DIR).toBe(path.join(data, 'media'));
  if (setRoot) expect(fs.existsSync(path.join(home, 'zylos'))).toBe(false);
});

it.each([
  [undefined, undefined, 'http://127.0.0.1:18080', 'http://127.0.0.1:18081', 'http://127.0.0.1:18080/'],
  [undefined, 'http://127.0.0.1:18082', 'http://127.0.0.1:18080', undefined, 'http://127.0.0.1:18082/'],
  ['http://127.0.0.1:19080', 'http://127.0.0.1:18082', 'http://127.0.0.1:18080', undefined, 'http://127.0.0.1:19080/'],
  [undefined, undefined, undefined, 'http://127.0.0.1:18081', 'http://127.0.0.1:18081/'],
  [undefined, undefined, undefined, undefined, undefined],
])('selects the topics agent with proxies %s, %s, %s, %s', async (component, instanceProxy, upper, lower, expected) => {
  const instance = path.join(root, 'instance');
  const data = path.join(instance, 'components', 'telegram');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ groupPolicy: 'open' }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ZYLOS_DIR', instance);
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'projected-fixture');
  vi.stubEnv('TELEGRAM_PROXY_URL', component);
  vi.stubEnv('PROXY', instanceProxy);
  vi.stubEnv('HTTPS_PROXY', upper);
  vi.stubEnv('https_proxy', lower);
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'topics.js', 'close', '--chat', '-100', '--topic', '42']);
  vi.spyOn(console, 'log').mockImplementation(() => {});

  await import('../scripts/topics.js');

  expect(capture.bot).toHaveBeenCalledOnce();
  const [[token, options]] = capture.bot.mock.calls;
  expect(token).toBe('projected-fixture');
  expect(options.telegram?.agent.proxy.href).toBe(expected);
  expect(capture.callApi).toHaveBeenCalledWith('closeForumTopic', { chat_id: '-100', message_thread_id: 42 });
});
