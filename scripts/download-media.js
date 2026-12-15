#!/usr/bin/env node
/**
 * On-demand media download by Telegram file_id
 * Usage: node download-media.js <file_id>
 *
 * Downloads a file from Telegram servers using its file_id and saves
 * it to the media directory. Prints the local file path on success.
 */

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { DATA_DIR, ENV_FILE } from '../src/lib/paths.js';
import { redactSecrets } from '../src/lib/redact.js';
import { curlSync } from '../src/lib/curl.js';
import { getTelegramProxyUrl } from '../src/lib/proxy.js';

dotenv.config({ path: ENV_FILE });

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PROXY_URL = getTelegramProxyUrl();
const MEDIA_DIR = path.join(DATA_DIR, 'media');

if (!BOT_TOKEN) {
  console.error('Error: TELEGRAM_BOT_TOKEN not set in .env');
  process.exit(1);
}

const fileId = process.argv[2];
if (!fileId) {
  console.error('Usage: node download-media.js <file_id>');
  process.exit(1);
}

fs.mkdirSync(MEDIA_DIR, { recursive: true });

try {
  // Step 1: Get file info from Telegram API
  const apiUrl = `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`;
  const apiArgs = ['-s', '--fail', '--max-time', '30'];

  const response = JSON.parse(curlSync(apiArgs, apiUrl, { encoding: 'utf8', timeout: 35000, proxy: PROXY_URL }));

  if (!response.ok) {
    console.error(`Telegram API error: ${response.description || 'unknown error'}`);
    process.exit(1);
  }

  const filePath = response.result.file_path;
  const ext = path.extname(filePath) || '.bin';
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const localFilename = `download-${timestamp}${ext}`;
  const localPath = path.join(MEDIA_DIR, localFilename);

  // Step 2: Download the file
  const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
  const dlArgs = ['-s', '--fail', '--speed-limit', '1024', '--speed-time', '30',
    '--connect-timeout', '15', '-o', localPath];

  curlSync(dlArgs, fileUrl, { proxy: PROXY_URL });

  const stats = fs.statSync(localPath);
  console.log(localPath);
  console.error(`Downloaded: ${localPath} (${stats.size} bytes)`);
} catch (err) {
  console.error(`Download failed: ${redactSecrets(err.message)}`);
  process.exit(1);
}
