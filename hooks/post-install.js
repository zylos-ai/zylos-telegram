#!/usr/bin/env node
/**
 * Post-install hook for zylos-telegram
 *
 * Called by Claude after CLI installation (zylos add --json).
 * CLI handles: download, npm install, manifest, registration.
 * Claude handles: config collection, this hook, service start.
 *
 * This hook handles telegram-specific setup:
 * - Create subdirectories (media, logs)
 * - Create default config.json
 * - Explain where to configure the bot token
 */

import fs from 'fs';
import path from 'path';
import { DATA_DIR } from '../src/lib/paths.js';

// Minimal initial config - full defaults are in src/lib/config.js
const INITIAL_CONFIG = {
  enabled: true
};

console.log('[post-install] Running telegram-specific setup...\n');

// 1. Create subdirectories
console.log('Creating subdirectories...');
fs.mkdirSync(path.join(DATA_DIR, 'media'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'typing'), { recursive: true });
console.log('  - media/');
console.log('  - logs/');
console.log('  - typing/');

// 2. Create default config if not exists
const configPath = path.join(DATA_DIR, 'config.json');
if (!fs.existsSync(configPath)) {
  console.log('\nCreating default config.json...');
  const tmpPath = configPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(INITIAL_CONFIG, null, 2));
  fs.renameSync(tmpPath, configPath);
  console.log('  - config.json created');
} else {
  console.log('\nConfig already exists, skipping.');
}

// Note: PM2 service is started by Claude after this hook completes.

console.log('\n[post-install] Complete!');

console.log('\n========================================');
console.log('  Telegram Bot Setup Checklist');
console.log('========================================');
console.log('');
console.log('1. Create a bot via @BotFather on Telegram:');
console.log('   - Send /newbot to @BotFather');
console.log('   - Follow prompts to get your Bot Token');
console.log('');
console.log('2. Set TELEGRAM_BOT_TOKEN in the host instance .env before starting.');
console.log('   In sandbox mode, authorize the token for Telegram when prompted by Core.');
console.log('');
console.log('3. If an upstream proxy is needed, set PROXY in the host instance .env for either mode.');
console.log('   In host mode, TELEGRAM_PROXY_URL takes precedence over PROXY.');
console.log('   In sandbox mode, the Core gateway uses PROXY as its upstream.');
console.log('');
console.log('4. Restart the bot:');
console.log('   pm2 restart zylos-telegram');
console.log('');
console.log('5. Send a message to your bot on Telegram.');
console.log('   First user to interact becomes the owner (admin).');
console.log('========================================');
