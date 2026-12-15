import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs the real scripts/send.js in an isolated HOME with a fake `curl` on PATH
// (records its arguments, never reaches Telegram) and a local stand-in for the
// bot's internal record-outgoing endpoint.
const sendScript = fileURLToPath(new URL('../scripts/send.js', import.meta.url));
let root, curlLog, server, records, port;
let sender, senderDone;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-send-topic-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env node
import fs from 'node:fs';
// send.js passes the URL as a curl config on stdin (-K -) so the bot token stays
// out of argv. Log the raw argv separately, and argv + URL for the assertions.
const argv = process.argv.slice(2);
const config = argv.includes('-K') ? fs.readFileSync(0, 'utf8') : '';
const url = (config.match(/^url = "(.*)"$/m) || [])[1];
// The JSON body also comes through the config (data-binary); unquote it like curl does.
const body = (config.match(/^data-binary = "(.*)"$/m) || [])[1];
const data = body === undefined ? undefined : body.replace(/\\\\(.)/g, '$1');
const seen = [...(url ? [url] : []), ...argv, ...(data === undefined ? [] : ['-d', data])];
const logPath = process.env.TG_TEST_CURL_LOG;
if (fs.statSync(logPath, { throwIfNoEntry: false })?.size > 65536) process.exit(1);
fs.appendFileSync(process.env.TG_TEST_CURL_LOG, JSON.stringify(seen) + '\\n');
fs.appendFileSync(process.env.TG_TEST_CURL_LOG + '.argv', JSON.stringify(argv) + '\\n');
fs.appendFileSync(process.env.TG_TEST_CURL_LOG + '.config', JSON.stringify(config) + '\\n');
const responses = JSON.parse(process.env.TG_TEST_RESPONSES || '[]');
const index = fs.readFileSync(process.env.TG_TEST_CURL_LOG, 'utf8').trim().split('\\n').length - 1;
if (Number.isInteger(responses[index])) process.exit(responses[index]);
if (responses[index]) {
  const response = responses[index];
  process.stdout.write(JSON.stringify(response) + '\\n' + response.error_code);
  process.exit(0);
}
process.stdout.write('{"ok":true,"result":{}}\\n200');
`, { mode: 0o755 });
  curlLog = path.join(root, 'curl.jsonl');
  fs.writeFileSync(path.join(root, 'fetch.mjs'), `
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const local = new URL(url);
  local.hostname = '127.0.0.1';
  local.port = process.env.TG_TEST_PORT;
  return realFetch(local, options);
};
`);
  records = [];
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      records.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  const configPath = path.join(root, 'zylos/components/telegram/config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    owner: { chat_id: '123' }, dmPolicy: 'owner',
    groupPolicy: 'allowlist', groups: { '-100': {} }, internal_port: port,
  }));
});

afterEach(async () => {
  sender?.kill('SIGKILL');
  await senderDone;
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

function runSend(endpoint, message, env = {}, stdin) {
  senderDone = new Promise(resolve => {
    const args = stdin === undefined ? [endpoint, message] : [];
    const child = sender = execFile(process.execPath, ['--import', path.join(root, 'fetch.mjs'), sendScript, ...args], {
      env: { ...process.env, HOME: root, ZYLOS_DIR: '', TELEGRAM_BOT_TOKEN: 'fixture-token',
        TELEGRAM_PROXY_URL: '', TG_TEST_CURL_LOG: curlLog, TG_TEST_PORT: String(port),
        PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, ...env },
      timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 65536,
    }, (error, stdout, stderr) => {
      sender = null;
      resolve({ code: error?.code ?? (error ? 1 : 0), stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
  return senderDone;
}

function runPacket(content, attachments, { env, ...overrides } = {}) {
  const packet = {
    version: 1, c4_id: 123, channel: 'telegram', endpoint_id: '-100|topic:162',
    session_group: 'telegram:group-100:topic-162', content, ...overrides,
  };
  if (attachments !== undefined) packet.attachments = attachments;
  return runSend(null, null, env, JSON.stringify(packet));
}

function fixture(kind, name, filename = name) {
  const directory = path.join(root, 'zylos', 'workspace');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, filename);
  fs.writeFileSync(file, 'fixture');
  return { kind, path: file, name };
}

function replyProofEndpoint() {
  const logs = path.join(root, 'zylos/components/telegram/logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, '-101_t_162.log'), JSON.stringify({
    message_id: 7, user_id: 123, thread_id: 162, timestamp: '2020-01-01T00:00:00Z',
  }) + '\n');
  return '-101|thread:162|msg:7';
}

function curlCapture(index) {
  return Object.fromEntries(['argv', 'config'].map(key => [
    key, JSON.parse(fs.readFileSync(curlLog + '.' + key, 'utf8').trim().split('\n')[index]),
  ]));
}

function literalFields(config) {
  return Object.fromEntries([...config.matchAll(/^form-string = (".*")$/gm)].map(([, encoded]) => {
    const field = JSON.parse(encoded);
    const equals = field.indexOf('=');
    return [field.slice(0, equals), field.slice(equals + 1)];
  }));
}

function calls() {
  return fs.existsSync(curlLog)
    ? fs.readFileSync(curlLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

describe('send.js forum topic routing', () => {
  it.each([
    ['topic only', '-100|topic:162', 162],
    ['thread only', '-100|thread:162', 162],
    ['thread and topic equal', '-100|thread:162|topic:162', 162],
  ])('%s: text goes into the topic', async (_label, endpoint, expected) => {
    const result = await runSend(endpoint, 'hello');
    expect(result.code).toBe(0);
    const transport = calls();
    expect(transport).toHaveLength(1);
    expect(transport[0]).toContain('https://api.telegram.org/botfixture-token/sendMessage');
    expect(JSON.parse(transport[0].at(-1))).toMatchObject({
      chat_id: '-100', text: 'hello', message_thread_id: expected,
    });
    expect(records).toEqual([{ url: '/internal/record-outgoing',
      body: { chatId: '-100', threadId: expected, text: 'hello' } }]);
  });

  it.each(['[MEDIA:image]', '[MEDIA:file]'])('topic only: %s goes into the topic', async prefix => {
    const media = path.join(root, 'sample.txt');
    fs.writeFileSync(media, 'fixture');
    const result = await runSend('-100|topic:162', prefix + media);
    expect(result.code).toBe(0);
    const transport = calls();
    expect(transport).toHaveLength(1);
    expect(transport[0]).toContain('chat_id=-100');
    expect(transport[0]).toContain('message_thread_id=162');
  });

  it('text: keeps the token, proxy and body in the stdin config', async () => {
    const text = 'private "chat" text\\with\nnewline';
    const proxy = 'http://proxy-user:proxy-secret@proxy.local:8080';
    const result = await runSend('-100', text, {
      TELEGRAM_PROXY_URL: proxy,
      HTTPS_PROXY: 'http://127.0.0.1:18080',
    });
    expect(result.code).toBe(0);

    const argv = fs.readFileSync(curlLog + '.argv', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(argv).toHaveLength(1);
    expect(argv[0].slice(0, 2)).toEqual(['-K', '-']);
    expect(argv[0]).not.toContain('--proxy');
    expect(argv[0]).not.toContain('-d');
    expect(argv[0].join(' ')).not.toMatch(/fixture-token|proxy-secret|private/);

    const config = JSON.parse(fs.readFileSync(curlLog + '.config', 'utf8').trim());
    expect(config).toContain('url = "https://api.telegram.org/botfixture-token/sendMessage"\n');
    expect(config).toContain('proxy = "' + proxy + '"\n');
    expect(config).toMatch(/^data-binary = ".*"$/m);
    expect(JSON.parse(calls()[0].at(-1))).toEqual({ chat_id: '-100', text });
  });

  it('media: keeps the token and proxy in the stdin config', async () => {
    const proxy = 'http://proxy-user:proxy-secret@proxy.local:8080';
    const media = path.join(root, 'sample.txt');
    fs.writeFileSync(media, 'fixture');
    const result = await runSend('-100', '[MEDIA:file]' + media, { TELEGRAM_PROXY_URL: proxy });
    expect(result.code).toBe(0);

    const argv = fs.readFileSync(curlLog + '.argv', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(argv).toHaveLength(1);
    expect(argv[0].slice(0, 2)).toEqual(['-K', '-']);
    expect(argv[0]).toContain('document=@' + media);
    expect(argv[0]).not.toContain('--proxy');
    expect(argv[0].join(' ')).not.toMatch(/fixture-token|proxy-secret/);

    const config = JSON.parse(fs.readFileSync(curlLog + '.config', 'utf8').trim());
    expect(config).toContain('url = "https://api.telegram.org/botfixture-token/sendDocument"\n');
    expect(config).toContain('proxy = "' + proxy + '"\n');
  });

  it('no thread or topic: sends to the chat without a thread id', async () => {
    const result = await runSend('-100', 'hello');
    expect(result.code).toBe(0);
    const body = JSON.parse(calls()[0].at(-1));
    expect(body).toMatchObject({ chat_id: '-100', text: 'hello' });
    expect(body).not.toHaveProperty('message_thread_id');
  });

  it.each([
    ['-100|thread:162|topic:7', 'hello'],
    ['-100|topic:7|thread:162', 'hello'],
    ['-100|thread:162|topic:7', '[SKIP]'],
  ])('thread and topic differ (%s, %s): refused before any API call', async (endpoint, message) => {
    const result = await runSend(endpoint, message);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/thread:\d+ and topic:\d+ disagree; refusing to send/);
    expect(calls()).toEqual([]);
    expect(records).toEqual([]);
  });
});

describe('C4 stdin delivery', () => {
  it('passes the instance token and HTTPS_PROXY to curl on stdin', async () => {
    const zylosDir = path.join(root, 'instance');
    fs.renameSync(path.join(root, 'zylos'), zylosDir);
    fs.writeFileSync(path.join(zylosDir, '.env'), 'TELEGRAM_BOT_TOKEN=projected-fixture\n');

    const result = await runPacket('hello', undefined, { env: {
      ZYLOS_DIR: zylosDir, TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_PROXY_URL: undefined,
      PROXY: undefined, HTTPS_PROXY: 'http://127.0.0.1:18080',
    } });

    expect(result.code).toBe(0);
    const { argv, config } = curlCapture(0);
    expect(config).toContain('/botprojected-fixture/sendMessage');
    expect(config).toContain('proxy = "http://127.0.0.1:18080"\n');
    expect(argv.join(' ')).not.toMatch(/projected-fixture|127\.0\.0\.1:18080/);
  });

  it('sends a Core 1.0.5 packet through the ordinary text path', async () => {
    expect((await runPacket('ordinary text')).code).toBe(0);
    expect(JSON.parse(calls()[0].at(-1))).toMatchObject({ text: 'ordinary text', message_thread_id: 162 });
  });

  it('accepts additional top-level fields on a version 1 packet', async () => {
    expect((await runPacket('ordinary text', undefined, { extra_metadata: { enabled: true } })).code).toBe(0);
    expect(calls()).toHaveLength(1);
    expect(JSON.parse(calls()[0].at(-1)).text).toBe('ordinary text');
  });

  it('retries a native upload after curl cannot connect', async () => {
    const file = fixture('file', 'report.pdf');
    const result = await runPacket('report', [file], { env: { TG_TEST_RESPONSES: '[7]' } });
    expect(result.code).toBe(0);
    expect(calls().map(call => call[0].split('/').at(-1))).toEqual(['sendDocument', 'sendDocument']);
    expect(literalFields(curlCapture(1).config).caption).toBe('report');
    expect(records).toHaveLength(1);
  }, 12000);

  it('sends one photo with a literal caption and quoted path and filename', async () => {
    const image = fixture('image', '图",;\\.png', 'disk",;\\.png');
    const caption = '@literal;\n<also literal>\\';
    expect((await runPacket(caption, [image])).code).toBe(0);
    expect(calls()).toHaveLength(1);
    expect(calls()[0][0]).toMatch(/\/sendPhoto$/);
    const { argv, config } = curlCapture(0);
    expect(argv).toContain('photo=@"' + path.dirname(image.path) + '/disk\\",;\\\\.png";filename="图\\",;\\\\.png"');
    expect(literalFields(config)).toEqual({ chat_id: '-100', message_thread_id: '162', caption });
    expect(argv).not.toContain(caption);
  });

  it('sends 2–10 documents as one album with no empty caption or text request', async () => {
    const docs = Array.from({ length: 10 }, (_, index) => fixture('file', 'doc-' + index + '.txt'));
    expect((await runPacket('', docs)).code).toBe(0);
    expect(calls()).toHaveLength(1);
    expect(calls()[0][0]).toMatch(/\/sendMediaGroup$/);
    const { argv, config } = curlCapture(0);
    expect(argv.filter(arg => arg === '-F')).toHaveLength(10);
    expect(JSON.parse(literalFields(config).media)).toEqual(docs.map((_, index) => ({
      type: 'document', media: 'attach://file' + index,
    })));
  });

  it.each([1024, 1025])('routes a %s UTF-16-unit body using the caption limit', async length => {
    const body = '🙂'.repeat(Math.floor(length / 2)) + 'x'.repeat(length % 2);
    expect((await runPacket(body, [fixture('image', 'photo.png')])).code).toBe(0);
    if (length === 1024) {
      expect(calls()).toHaveLength(1);
      expect(literalFields(curlCapture(0).config).caption).toBe(body);
    } else {
      expect(calls().map(call => call[0].split('/').at(-1))).toEqual(['sendMessage', 'sendPhoto']);
      expect(JSON.parse(calls()[0].at(-1)).text).toBe(body);
      expect(literalFields(curlCapture(1).config)).not.toHaveProperty('caption');
    }
  });

  it('keeps the first album caption on an HTML parse retry', async () => {
    const configPath = path.join(root, 'zylos/components/telegram/config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.message = { textMode: 'markdown' };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const docs = [fixture('file', 'a.pdf'), fixture('file', 'b.pdf')];
    const responses = [{ ok: false, error_code: 400, description: "can't parse entities" }];
    const env = { TG_TEST_RESPONSES: JSON.stringify(responses) };
    expect((await runPacket('**bold**; hello', docs, { env })).code).toBe(0);
    expect(JSON.parse(literalFields(curlCapture(0).config).media)[0]).toMatchObject({
      caption: '<b>bold</b>; hello', parse_mode: 'HTML',
    });
    const media = JSON.parse(literalFields(curlCapture(1).config).media);
    expect(media[0]).toEqual({ type: 'document', media: 'attach://file0', caption: 'bold; hello' });
    expect(media[1]).not.toHaveProperty('caption');
  });

  it('sends the body separately when Markdown conversion exceeds the caption limit', async () => {
    const configPath = path.join(root, 'zylos/components/telegram/config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.message = { textMode: 'markdown' };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const body = '**' + 'x'.repeat(1018) + '**';
    expect((await runPacket(body, [fixture('image', 'photo.png')])).code).toBe(0);
    expect(calls().map(call => call[0].split('/').at(-1))).toEqual(['sendMessage', 'sendPhoto']);
    expect(JSON.parse(calls()[0].at(-1)).text).toBe('<b>' + 'x'.repeat(1018) + '</b>');
    expect(literalFields(curlCapture(1).config)).not.toHaveProperty('caption');
  });

  it('preserves mixed attachment order and reports which groups were confirmed before a failure', async () => {
    const files = [fixture('image', '1.png'), fixture('image', '2.png'),
      fixture('file', '3.pdf'), fixture('image', '4.png')];
    const response = { ok: false, error_code: 403, description: 'Forbidden' };
    const result = await runPacket('first; caption', files, { env: { TG_TEST_RESPONSES: JSON.stringify([null, response]) } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('groups 1–1 (attachments 1–2)');
    expect(result.stderr).toContain('Forbidden (error_code: 403)');
    expect(calls().map(call => call[0].split('/').at(-1))).toEqual(['sendMediaGroup', 'sendDocument']);
    expect(JSON.parse(literalFields(curlCapture(0).config).media)[0].caption).toBe('first; caption');
    expect(literalFields(curlCapture(1).config)).not.toHaveProperty('caption');
    expect(records).toEqual([]);
  });

  it('splits an album when adding a document would exceed its cumulative size budget', async () => {
    const files = [fixture('file', 'first.pdf'), fixture('file', 'second.pdf'), fixture('file', 'third.pdf')];
    for (const file of files) fs.truncateSync(file.path, 20_000_000);

    const result = await runPacket('caption', files);

    expect(result.code).toBe(0);
    const transport = calls();
    expect(transport.map(call => call[0].split('/').at(-1))).toEqual(['sendMediaGroup', 'sendDocument']);
    expect(transport[0].filter(arg => arg.startsWith('file'))).toEqual([
      `file0=@"${files[0].path}";filename="first.pdf"`,
      `file1=@"${files[1].path}";filename="second.pdf"`,
    ]);
    expect(transport[1]).toContain(`document=@"${files[2].path}";filename="third.pdf"`);
    expect(JSON.parse(literalFields(curlCapture(0).config).media)).toEqual([
      { type: 'document', media: 'attach://file0', caption: 'caption' },
      { type: 'document', media: 'attach://file1' },
    ]);
    expect(literalFields(curlCapture(1).config)).not.toHaveProperty('caption');
  });

  it.each([
    ['file', 'too-large.pdf', 50_000_000],
    ['image', 'too-large.png', 10_000_000],
  ])('rejects an oversized %s before any Telegram request', async (kind, name, limit) => {
    const file = fixture(kind, name);
    fs.truncateSync(file.path, limit + 1);

    const result = await runPacket('x'.repeat(1025), [fixture('file', 'first.pdf'), file], {
      endpoint_id: '-100|topic:162|msg:7',
    });

    expect(calls()).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${name} (${limit + 1} bytes)`);
    expect(result.stderr).toContain(`limit of ${limit} bytes`);
    expect(records).toEqual([]);
  });

  it.each([0, 11])(
    'rejects %i attachments before transport', async count => {
      const attachments = Array.from({ length: count }, (_, index) => fixture('file', 'doc-' + index + '.txt'));
      expect((await runPacket('body', attachments)).code).toBe(1);
      expect(calls()).toEqual([]);
    },
  );

  it('rejects a missing later file before sending an earlier file or text', async () => {
    const files = [fixture('file', 'first.txt'), { kind: 'file', path: path.join(root, 'missing'), name: 'missing' }];
    expect((await runPacket('x'.repeat(1025), files)).code).toBe(1);
    expect(calls()).toEqual([]);
  });

  it('rejects an unnormalized path before any curl call', async () => {
    const file = fixture('file', 'existing.txt');
    file.path = path.dirname(file.path) + '/./existing.txt';
    expect((await runPacket('', [file])).code).toBe(1);
    expect(calls()).toEqual([]);
  });

  it('keeps a log-proven attachment reply bound to its trigger after a 400', async () => {
    const response = { ok: false, error_code: 400, description: 'reply message not found' };
    const result = await runPacket('reply', [fixture('file', 'reply.txt')], {
      endpoint_id: replyProofEndpoint(),
      env: { TG_TEST_RESPONSES: JSON.stringify([null, response]) },
    });
    expect(result.code).toBe(1);
    expect(calls().map(call => call[0].split('/').at(-1))).toEqual(['setMessageReaction', 'sendDocument']);
    expect(literalFields(curlCapture(1).config)).toMatchObject({
      chat_id: '-101', reply_to_message_id: '7', message_thread_id: '162',
    });
    expect(records).toEqual([]);
  });

  it('keeps every attachment group bound to the trigger after a separate text reply', async () => {
    const body = 'x'.repeat(1025);
    const files = [fixture('image', 'photo.png'), fixture('file', 'report.pdf')];
    const result = await runPacket(body, files, { endpoint_id: replyProofEndpoint() });

    expect(result.code).toBe(0);
    const transport = calls();
    expect(transport.map(call => call[0].split('/').at(-1))).toEqual([
      'setMessageReaction', 'sendMessage', 'sendPhoto', 'sendDocument',
    ]);
    expect(JSON.parse(transport[1].at(-1))).toMatchObject({
      chat_id: '-101', text: body, reply_to_message_id: 7, message_thread_id: 162,
    });
    for (const index of [2, 3]) {
      expect(literalFields(curlCapture(index).config)).toMatchObject({
        chat_id: '-101', reply_to_message_id: '7', message_thread_id: '162',
      });
    }
  });
});
