/**
 * zylos-telegram - Telegram Bot for Zylos Agent
 * Main entry point
 */

import { Telegraf } from 'telegraf';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { execFile } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

import { loadConfig, getEnv, DATA_DIR } from './lib/config.js';
import { getHistoryKey } from './lib/utils.js';
import { getReplyToContext } from './lib/reply.js';
import { endpointFromCtx } from './lib/endpoint.js';
import { sessionGroupFromEndpoint } from './lib/session-group.js';
import { sendToC4 } from './lib/c4.js';
import { sendGroupToC4 } from './lib/group-delivery.js';
import { registerTopicHandlers } from './lib/topics.js';
import {
  hasOwner, bindOwner, isDmAllowed, isOwner,
  isGroupAllowed, isSmartGroup, isSenderAllowed,
  getGroupName, addGroup
} from './lib/auth.js';
import { downloadPhoto, downloadDocument, downloadVoice } from './lib/media.js';
import { forwardTag } from './lib/forward.js';
import { createDeduper, withInboundReceipt } from './lib/dedupe.js';
import { redactSecrets, redactUrlCreds } from './lib/redact.js';
import {
  logAndRecord, ensureReplay,
  formatMessage
} from './lib/context.js';
import {
  resolveUserName,
  loadUserCache,
  startPersistInterval,
  persistUserCache
} from './lib/user-cache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

let config = loadConfig();

// Setup bot with optional proxy
const botToken = getEnv('TELEGRAM_BOT_TOKEN');
if (!botToken) {
  console.error('[telegram] TELEGRAM_BOT_TOKEN not set in ~/zylos/.env');
  process.exit(1);
}

const proxyUrl = getEnv('TELEGRAM_PROXY_URL');
const botOptions = {};

if (proxyUrl) {
  console.log(`[telegram] Using proxy: ${redactUrlCreds(proxyUrl)}`);
  botOptions.telegram = {
    agent: new HttpsProxyAgent(proxyUrl)
  };
}

const bot = new Telegraf(botToken, botOptions);

// The same Telegram message (chat id + message id) enters only once, even if
// Telegram delivers the update again (e.g. after a restart). Its key is written
// to disk only after C4 has taken the message (sendToC4 settles the receipt), so
// a message whose handling was cut short by a restart still gets through.
const inboundDedupe = createDeduper({ file: path.join(DATA_DIR, 'seen-messages.log') });
bot.on('message', (ctx, next) => {
  const message = ctx.message;
  const receipt = inboundDedupe.claim(message.chat?.id, message.message_id);
  if (!receipt) {
    console.log(`[telegram] Duplicate delivery of message ${message.message_id} in chat ${message.chat?.id}, skipped`);
    return undefined;
  }
  return withInboundReceipt(receipt, next);
});

registerTopicHandlers(bot, loadConfig, DATA_DIR);

const TRANSCRIBE_SCRIPT = path.join(process.env.HOME, 'zylos/bin/transcribe');
const VOICE_ENABLED = fs.existsSync(TRANSCRIBE_SCRIPT);
if (!VOICE_ENABLED) {
  console.log('[telegram] Voice ASR not available (~/zylos/bin/transcribe not found) — voice messages will be rejected gracefully');
}

function transcribeAudio(audioPath) {
  return new Promise((resolve, reject) => {
    execFile(TRANSCRIBE_SCRIPT, [audioPath], { timeout: 90000, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

// Typing indicator state
const TYPING_DIR = path.join(DATA_DIR, 'typing');
fs.mkdirSync(TYPING_DIR, { recursive: true });

const TYPING_TIMEOUT = 120 * 1000; // 120 seconds max

/** @type {Map<string, { interval: NodeJS.Timeout, timeout: NodeJS.Timeout, startedAt: number, chatId: number, messageId: number }>} */
const activeTypingIndicators = new Map();

// User cache init
loadUserCache();
const cachePersistInterval = startPersistInterval();

/**
 * Mark a message as received with the eyes reaction (👀).
 */
function addEyesReaction(chatId, messageId) {
  bot.telegram.callApi('setMessageReaction', {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: 'emoji', emoji: '👀' }]
  }).catch(() => {});
}

/**
 * Remove eyes reaction from a message (with retry on failure).
 */
function clearReaction(chatId, messageId) {
  bot.telegram.callApi('setMessageReaction', {
    chat_id: chatId,
    message_id: messageId,
    reaction: []
  }).catch(() => {
    // Retry once after 500ms
    setTimeout(() => {
      bot.telegram.callApi('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: []
      }).catch(() => {});
    }, 500);
  });
}

/**
 * Check if the bot is @mentioned using Telegram entities API.
 * Replaces fragile string.includes() check.
 *
 * @param {object} ctx - Telegraf context
 * @returns {boolean}
 */
function isBotMentioned(ctx) {
  const entities = ctx.message.entities || ctx.message.caption_entities || [];
  const text = ctx.message.text || ctx.message.caption || '';
  const botUsername = bot.botInfo?.username?.toLowerCase();
  if (!botUsername) return false;

  return entities.some(e => {
    if (e.type === 'mention') {
      const mentioned = text.slice(e.offset + 1, e.offset + e.length);
      return mentioned.toLowerCase() === botUsername;
    }
    return false;
  });
}

/**
 * Replace bot @mention with bot's display name using entity offsets.
 * Handles both text messages (entities) and media captions (caption_entities).
 * Processes in reverse offset order to preserve positions.
 *
 * @param {object} ctx - Telegraf context
 * @returns {string} Text with bot @mentions replaced by display name
 */
function replaceBotMention(ctx) {
  let text = ctx.message.text || ctx.message.caption || '';
  const entities = (ctx.message.entities || ctx.message.caption_entities || [])
    .filter(e => e.type === 'mention')
    .sort((a, b) => b.offset - a.offset); // Reverse order

  const botUsername = bot.botInfo?.username?.toLowerCase();
  if (!botUsername) return text;

  const botName = bot.botInfo?.first_name || botUsername;

  for (const e of entities) {
    const mentioned = text.slice(e.offset + 1, e.offset + e.length);
    if (mentioned.toLowerCase() === botUsername) {
      // Replace @handle with @displayName (keep the @ prefix)
      text = text.slice(0, e.offset) + '@' + botName + text.slice(e.offset + e.length);
    }
  }
  return text.trim();
}

/**
 * Start typing indicator for a chat.
 * Sends sendChatAction('typing') immediately and every 5 seconds.
 *
 * @param {string|number} chatId
 * @param {string} correlationId - Unique per request: `${chatId}:${messageId}`
 * @param {number|null} threadId - Optional message_thread_id for forum topics
 * @param {object} [options]
 * @param {boolean} [options.typing=true] - false tracks the 👀 reaction for
 *   cleanup (reply, [SKIP], 120s timeout) without showing "typing…"
 */
function startTypingIndicator(chatId, correlationId, threadId = null, { typing = true } = {}) {
  const opts = threadId ? { message_thread_id: threadId } : {};
  let interval = null;
  if (typing) {
    // Immediate first action
    bot.telegram.sendChatAction(chatId, 'typing', opts).catch(() => {});
    interval = setInterval(() => {
      bot.telegram.sendChatAction(chatId, 'typing', opts).catch(() => {});
    }, 5000);
  }

  const [typChatId, typMsgId] = correlationId.split(':');
  const numChatId = Number(typChatId);
  const numMsgId = Number(typMsgId);

  // Per-indicator timeout (exact, like Lark)
  const timeout = setTimeout(() => {
    clearReaction(numChatId, numMsgId);
    stopTypingIndicator(correlationId);
    console.log(`[telegram] Typing auto-timeout for ${correlationId}`);
  }, TYPING_TIMEOUT);

  activeTypingIndicators.set(correlationId, {
    interval,
    timeout,
    startedAt: Date.now(),
    chatId: numChatId,
    messageId: numMsgId
  });
}

/**
 * Stop typing indicator by correlation ID.
 *
 * @param {string} correlationId
 */
function stopTypingIndicator(correlationId) {
  const state = activeTypingIndicators.get(correlationId);
  if (!state) return;
  clearInterval(state.interval);
  if (state.timeout) clearTimeout(state.timeout);
  activeTypingIndicators.delete(correlationId);
}

/**
 * Handle a .done marker file: stop the typing indicator and delete the file.
 */
function handleTypingDoneFile(filename) {
  if (!filename || !filename.endsWith('.done')) return;
  const correlationId = filename.replace('.done', '');
  const filePath = path.join(TYPING_DIR, filename);

  if (activeTypingIndicators.has(correlationId)) {
    stopTypingIndicator(correlationId);
    console.log(`[telegram] Typing stopped for ${correlationId} (reply sent)`);
  }
  try { fs.unlinkSync(filePath); } catch {}
}

// Watch typing directory for done markers (event-driven)
let typingWatcher = null;
try {
  typingWatcher = fs.watch(TYPING_DIR, (eventType, filename) => {
    if (eventType === 'rename' && filename) {
      handleTypingDoneFile(filename);
    }
  });
  typingWatcher.on('error', (err) => {
    console.warn(`[telegram] typingWatcher error: ${err.message}`);
    typingWatcher = null;
  });
} catch (err) {
  console.warn(`[telegram] fs.watch on typing/ failed: ${err.message}, relying on fallback poll`);
}

// Fallback poll every 30s (belt and suspenders for missed inotify events)
const typingPollInterval = setInterval(() => {
  try {
    const files = fs.readdirSync(TYPING_DIR);
    for (const f of files) {
      handleTypingDoneFile(f);
    }
  } catch {}

  // Auto-timeout: sweep indicators older than 120s
  const now = Date.now();
  for (const [id, state] of activeTypingIndicators) {
    if (now - state.startedAt > 120000) {
      if (state.chatId && state.messageId) {
        clearReaction(state.chatId, state.messageId);
      }
      stopTypingIndicator(id);
      console.log(`[telegram] Typing auto-timeout for ${id}`);
    }
  }
}, 30000);

// Clean up stale .done files from previous run
try {
  const staleFiles = fs.readdirSync(TYPING_DIR);
  for (const f of staleFiles) {
    try { fs.unlinkSync(path.join(TYPING_DIR, f)); } catch {}
  }
  if (staleFiles.length > 0) {
    console.log(`[telegram] Cleaned ${staleFiles.length} stale typing markers`);
  }
} catch {}

/**
 * Notify owner about pending group approval
 */
function notifyOwnerPendingGroup(chatId, chatTitle, addedBy) {
  if (!config.owner?.chat_id) return;

  const adminPath = path.join(__dirname, 'admin.js');
  const safeTitle = JSON.stringify(chatTitle || 'group');
  const message = `[System] Bot was added to a group, pending approval:\nGroup: ${chatTitle}\nID: ${chatId}\nAdded by: ${addedBy}\n\nTo approve, run:\nnode "${adminPath}" add-group "${chatId}" ${safeTitle} mention`;

  const sendPath = path.join(__dirname, '..', 'scripts', 'send.js');
  // Use async execFile to avoid deadlock: send.js calls recordOutgoing()
  // which POSTs back to this process's internal HTTP server.
  // execFileSync would block the event loop, preventing the response.
  execFile('node', [sendPath, config.owner.chat_id, message], { encoding: 'utf8', timeout: 35000 }, (err) => {
    if (err) {
      console.error(`[telegram] Failed to notify owner: ${err.message}`);
    } else {
      console.log(`[telegram] Notified owner about pending group: ${chatTitle}`);
    }
  });
}

/**
 * Handle bot being added to a group.
 *
 * Branches on whether the inviter is the bot owner:
 *
 *   Owner invited → auto-configure the group, but lock it to owner-only
 *     (`allowFrom: [ownerId]`, NOT the admin-CLI default `['*']`). The bot
 *     stays silent in the group on join; no in-group notice is posted.
 *     This gives the group a logged context immediately while keeping
 *     access restricted until the owner authorizes additional users via
 *     `admin.js set-group-allowfrom`.
 *
 *   Non-owner invited → do NOT add the group. Bot stays silent in the
 *     group; owner is DM'd the exact `admin.js add-group` command to
 *     authorize manually if desired.
 *
 * Uses my_chat_member exclusively — this is the reliable event for bot
 * status changes. new_chat_members is NOT used for bot-self-add to avoid
 * duplicate messages (#43).
 */
bot.on('my_chat_member', (ctx) => {
  const update = ctx.myChatMember;
  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;

  // Only handle: bot went from non-member to member/admin
  const wasMember = ['member', 'administrator', 'creator'].includes(oldStatus);
  const isMember = ['member', 'administrator', 'creator'].includes(newStatus);
  if (wasMember || !isMember) return;

  const chat = update.chat;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;

  config = loadConfig();
  const chatId = chat.id;
  const chatTitle = chat.title || 'Unknown Group';
  const addedById = String(update.from.id);
  const addedByDisplay = update.from.username || update.from.first_name || addedById;

  // If the group is already configured, no action needed (bot was kicked
  // and re-added — the existing allowlist entry is still valid).
  if (config.groups?.[chatId]) {
    console.log(`[telegram] Re-joined existing group ${chatId} (${chatTitle}) — no action`);
    return;
  }

  const ownerId = config.owner?.chat_id ? String(config.owner.chat_id) : null;
  const invitedByOwner = ownerId && addedById === ownerId;

  if (invitedByOwner) {
    // Owner-invited: auto-configure, but locked to owner only.
    addGroup(config, chatId, chatTitle, 'mention', { allowFrom: [ownerId] });
    console.log(`[telegram] Owner-invited group ${chatId} (${chatTitle}) — configured owner-only`);
    return;
  }

  // Non-owner invited: do not authorize; stay silent in the group.
  console.log(`[telegram] Non-owner-invited group ${chatId} (${chatTitle}) by ${addedByDisplay} — not added`);
  notifyOwnerPendingGroup(chatId, chatTitle, addedByDisplay);
});

/**
 * Handle /start command
 */
bot.start((ctx) => {
  config = loadConfig();

  if (!hasOwner(config)) {
    bindOwner(config, ctx);
    ctx.reply('You are now the admin of this bot.').catch(() => {});
    console.log(`[telegram] New owner: ${ctx.from.username || ctx.chat.id}`);
    return;
  }

  if (!isDmAllowed(config, ctx)) {
    ctx.reply("Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
    console.log(`[telegram] Unauthorized /start: ${ctx.from.username || ctx.chat.id}`);
    return;
  }

  ctx.reply('Bot is ready. Send me a message!').catch(() => {});
});

/**
 * Handle text and sticker descriptions
 */
function handleText(ctx, text) {
  config = loadConfig();

  const chatId = ctx.chat.id;
  const chatType = ctx.chat.type;
  const messageId = ctx.message.message_id;
  const threadId = ctx.message.message_thread_id || null;
  const userName = resolveUserName(ctx.from);

  const logEntry = {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: ctx.from.id,
    username: ctx.from.username || null,
    user_name: userName,
    text,
    thread_id: threadId
  };

  // === PRIVATE CHAT ===
  if (chatType === 'private') {
    if (!hasOwner(config)) bindOwner(config, ctx);
    if (!isDmAllowed(config, ctx)) {
      ctx.reply("Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
      return;
    }

    logAndRecord(chatId, logEntry, config);
    const quotedContent = getReplyToContext(ctx.message);
    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, correlationId, threadId);

    const msg = formatMessage({
      forwardTag: forwardTag(ctx.message),
      chatType: 'private',
      userName,
      text,
      quotedContent,
      mediaPath: null
    });
    sendToC4('telegram', endpoint, msg, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // === GROUP / SUPERGROUP CHAT ===
  if (chatType === 'group' || chatType === 'supergroup') {
    const isAllowed = isGroupAllowed(config, chatId);
    const isSmart = isSmartGroup(config, chatId, threadId);
    const mentioned = isBotMentioned(ctx);
    const senderIsOwner = isOwner(config, ctx);

    // Replay log history before recording new entry to preserve chronological order
    ensureReplay(getHistoryKey(chatId, threadId), config);

    if (isAllowed) {
      logAndRecord(chatId, logEntry, config, sessionGroupFromEndpoint(endpointFromCtx(ctx)));
    }

    const policy = config.groupPolicy || 'allowlist';
    const shouldRespond =
      policy !== 'disabled' && (
        isSmart ||
        (isAllowed && mentioned) ||
        (senderIsOwner && mentioned)
      );

    if (!shouldRespond) {
      if (mentioned) {
        if (policy === 'disabled') {
          console.log(`[telegram] Group policy disabled, rejecting @mention from ${chatId}`);
          ctx.reply("Sorry, group chat is currently disabled.").catch(() => {});
        } else if (!isAllowed) {
          console.log(`[telegram] Group not allowed: ${chatId}, rejecting`);
          ctx.reply("Sorry, I'm not available in this group.").catch(() => {});
        }
      }
      return;
    }

    if (!senderIsOwner && !isSenderAllowed(config, chatId, ctx.from.id)) {
      console.log(`[telegram] Sender ${ctx.from.id} not in allowFrom for group ${chatId}, ${mentioned ? 'rejecting' : 'ignoring'}`);
      if (mentioned) {
        ctx.reply("Sorry, you don't have permission to interact with me in this group.").catch(() => {});
      }
      return;
    }

    // Log owner messages from non-allowed groups only when responding
    if (!isAllowed && senderIsOwner) {
      logAndRecord(chatId, logEntry, config, sessionGroupFromEndpoint(endpointFromCtx(ctx)));
    }

    const quotedContent = getReplyToContext(ctx.message);
    const groupName = getGroupName(config, chatId, ctx.chat.title);

    const cleanText = mentioned ? replaceBotMention(ctx) : text;

    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    const smartNoMention = isSmart && !mentioned;

    // Eyes reaction on every forwarded message; typing only when the bot is
    // addressed (smart-no-mention may end in [SKIP], so no "typing…" there)
    addEyesReaction(chatId, messageId);
    startTypingIndicator(chatId, correlationId, threadId, { typing: !smartNoMention });

    const sendReplyOpts = threadId ? { message_thread_id: threadId } : {};
    sendGroupToC4(endpoint, {
      forwardTag: forwardTag(ctx.message),
      chatType,
      groupName,
      userName,
      text: cleanText || text,
      quotedContent,
      mediaPath: null,
      isThread: !!threadId,
      smartHint: smartNoMention
    }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, sendReplyOpts).catch(() => {});
    });
  }
}

bot.on('text', (ctx) => handleText(ctx, ctx.message.text));
bot.on('sticker', (ctx) => {
  const { emoji } = ctx.message.sticker;
  handleText(ctx, emoji ? '[sent a sticker ' + emoji + ']' : '[sent a sticker]');
});

const TELEGRAM_BOT_DOWNLOAD_LIMIT = 20 * 1024 * 1024;

async function downloadMediaForForwarding(ctx, download, type, caption, fileSize) {
  if (fileSize > TELEGRAM_BOT_DOWNLOAD_LIMIT) {
    const threadId = ctx.message.message_thread_id;
    ctx.reply("This file exceeds Telegram's 20MB bot download limit. Please send it another way.",
      threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    return {
      mediaPath: null,
      text: `${caption}\n[${type} could not be downloaded: ${fileSize} bytes exceeds Telegram's 20MB bot download limit.]`
    };
  }

  try {
    return { mediaPath: await download(ctx), text: caption };
  } catch (err) {
    const reason = redactSecrets(err.message);
    console.error(`[telegram] Could not download ${type}: ${reason}`);
    const threadId = ctx.message.message_thread_id;
    ctx.reply(`Failed to download ${type}.`, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    return { mediaPath: null, text: `${caption}\n[${type} could not be downloaded: ${reason}]` };
  }
}

/**
 * Handle photo messages
 */
bot.on('photo', async (ctx) => {
  const config = loadConfig();

  const chatType = ctx.chat.type;
  const chatId = ctx.chat.id;
  const messageId = ctx.message.message_id;
  const threadId = ctx.message.message_thread_id || null;
  const userName = resolveUserName(ctx.from);

  // For private chat: must be authorized, download immediately
  if (chatType === 'private') {
    if (!hasOwner(config)) bindOwner(config, ctx);
    if (!isDmAllowed(config, ctx)) {
      ctx.reply("Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
      return;
    }
    if (!config.features.download_media) {
      ctx.reply('Media download is disabled.').catch(() => {});
      return;
    }

    const photos = ctx.message.photo;
    const { file_id: fileId, file_size: fileSize = 0 } = photos[photos.length - 1];
    const caption = ctx.message.caption || '[sent a photo]';
    const photoInfo = `[photo, file_id: ${fileId}, msg_id: ${messageId}]`;
    const logEntry = {
      timestamp: new Date().toISOString(),
      message_id: messageId,
      user_id: ctx.from.id,
      username: ctx.from.username || null,
      user_name: userName,
      text: `${caption}\n${photoInfo}`,
      thread_id: threadId
    };
    logAndRecord(chatId, logEntry, config);

    const { mediaPath, text } = await downloadMediaForForwarding(ctx, downloadPhoto, 'photo', caption, fileSize);
    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, correlationId, threadId);

    const msg = formatMessage({
      forwardTag: forwardTag(ctx.message),
      chatType: 'private',
      userName,
      text,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath,
      isThread: !!threadId
    });
    sendToC4('telegram', endpoint, msg, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Group chat
  const isAllowed = isGroupAllowed(config, chatId);
  const isSmart = isSmartGroup(config, chatId, threadId);
  if (!isAllowed && !isSmart) return;

  // Replay log history before recording new entry to preserve chronological order
  ensureReplay(getHistoryKey(chatId, threadId), config);

  // Build log text with photo metadata for context
  const photos = ctx.message.photo;
  const fileId = photos[photos.length - 1].file_id;
  const caption = ctx.message.caption || '';
  const photoInfo = `[photo, file_id: ${fileId}, msg_id: ${messageId}]`;
  const logText = caption ? `${caption}\n${photoInfo}` : photoInfo;
  const logEntry = {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: ctx.from.id,
    username: ctx.from.username || null,
    user_name: userName,
    text: logText,
    thread_id: threadId
  };
  logAndRecord(chatId, logEntry, config, sessionGroupFromEndpoint(endpointFromCtx(ctx)));

  // Smart/mention groups: only download when @mentioned in caption
  if (isBotMentioned(ctx)) {
    if (!config.features.download_media) {
      bot.telegram.sendMessage(chatId, 'Media download is disabled.', threadId ? { message_thread_id: threadId } : {}).catch(() => {});
      return;
    }
    if (!isOwner(config, ctx) && !isSenderAllowed(config, chatId, ctx.from.id)) {
      console.log(`[telegram] Sender ${ctx.from.id} not in allowFrom for group ${chatId} (photo)`);
      return;
    }
    const { mediaPath, text } = await downloadMediaForForwarding(ctx, downloadPhoto, 'photo',
      caption ? replaceBotMention(ctx) : '[sent a photo]');
    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, correlationId, threadId);

    sendGroupToC4(endpoint, {
      forwardTag: forwardTag(ctx.message),
      chatType,
      groupName: getGroupName(config, chatId, ctx.chat.title),
      userName,
      text,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath,
      isThread: !!threadId
    }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Not @mentioned in smart group: forward without downloading; eyes reaction, no typing
  if (isSmart) {
    if (!isOwner(config, ctx) && !isSenderAllowed(config, chatId, ctx.from.id)) return;

    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    addEyesReaction(chatId, messageId);
    startTypingIndicator(chatId, correlationId, threadId, { typing: false });

    sendGroupToC4(endpoint, {
      forwardTag: forwardTag(ctx.message),
      chatType,
      groupName: getGroupName(config, chatId, ctx.chat.title),
      userName,
      text: caption ? `${caption}\n${photoInfo}` : `[sent a photo]\n${photoInfo}`,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath: null,
      isThread: !!threadId,
      smartHint: true
    }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Not @mentioned in non-smart group: logged with metadata only
  console.log(`[telegram] Photo logged for lazy download in group ${chatId}`);
});

const FILE_MEDIA_LABELS = {
  animation: 'animation',
  video: 'video',
  video_note: 'video message',
  audio: 'audio file',
  document: 'file',
};

async function handleFileMedia(ctx) {
  const config = loadConfig();

  const chatType = ctx.chat.type;
  const chatId = ctx.chat.id;
  const messageId = ctx.message.message_id;
  const threadId = ctx.message.message_thread_id || null;
  const userName = resolveUserName(ctx.from);

  // Telegram also sets document on animations. Prefer the actual media type.
  const kind = Object.keys(FILE_MEDIA_LABELS).find((key) => ctx.message[key]);
  const media = ctx.message[kind];
  const label = FILE_MEDIA_LABELS[kind];
  const fileName = media.file_name || label;
  const article = kind === 'animation' || kind === 'audio' ? 'an' : 'a';
  const nameSuffix = media.file_name || kind === 'document' ? ': ' + fileName : '';
  const placeholder = `[sent ${article} ${label}${nameSuffix}]`;
  const fileInfo = `[${label}: ${fileName}, file_id: ${media.file_id}, msg_id: ${messageId}]`;
  const download = () => downloadDocument(ctx, media, kind);

  // For private chat: must be authorized, download immediately
  if (chatType === 'private') {
    if (!hasOwner(config)) bindOwner(config, ctx);
    if (!isDmAllowed(config, ctx)) {
      ctx.reply("Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
      return;
    }
    if (!config.features.download_media) {
      ctx.reply('Media download is disabled.').catch(() => {});
      return;
    }

    const caption = ctx.message.caption || placeholder;
    const logEntry = {
      timestamp: new Date().toISOString(),
      message_id: messageId,
      user_id: ctx.from.id,
      username: ctx.from.username || null,
      user_name: userName,
      text: `${caption}\n${fileInfo}`,
      thread_id: threadId
    };
    logAndRecord(chatId, logEntry, config);

    const { mediaPath, text } = await downloadMediaForForwarding(ctx, download, label, caption, media.file_size);
    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, correlationId, threadId);

    const msg = formatMessage({
      forwardTag: forwardTag(ctx.message),
      chatType: 'private',
      userName,
      text,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath,
      isThread: !!threadId
    });
    sendToC4('telegram', endpoint, msg, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Group chat
  const isAllowed = isGroupAllowed(config, chatId);
  const isSmart = isSmartGroup(config, chatId, threadId);
  if (!isAllowed && !isSmart) return;

  // Replay log history before recording new entry to preserve chronological order
  ensureReplay(getHistoryKey(chatId, threadId), config);

  const caption = ctx.message.caption || '';
  const logText = caption ? `${caption}\n${fileInfo}` : fileInfo;
  const logEntry = {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: ctx.from.id,
    username: ctx.from.username || null,
    user_name: userName,
    text: logText,
    thread_id: threadId
  };
  logAndRecord(chatId, logEntry, config, sessionGroupFromEndpoint(endpointFromCtx(ctx)));

  // Smart/mention groups: only download when @mentioned in caption
  if (isBotMentioned(ctx)) {
    if (!config.features.download_media) {
      bot.telegram.sendMessage(chatId, 'Media download is disabled.', threadId ? { message_thread_id: threadId } : {}).catch(() => {});
      return;
    }
    if (!isOwner(config, ctx) && !isSenderAllowed(config, chatId, ctx.from.id)) {
      console.log(`[telegram] Sender ${ctx.from.id} not in allowFrom for group ${chatId} (${label})`);
      return;
    }
    const { mediaPath, text } = await downloadMediaForForwarding(ctx, download, label,
      caption ? replaceBotMention(ctx) : placeholder);
    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, correlationId, threadId);

    sendGroupToC4(endpoint, {
      forwardTag: forwardTag(ctx.message),
      chatType,
      groupName: getGroupName(config, chatId, ctx.chat.title),
      userName,
      text,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath,
      isThread: !!threadId
    }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Not @mentioned in smart group: forward without downloading; eyes reaction, no typing
  if (isSmart) {
    if (!isOwner(config, ctx) && !isSenderAllowed(config, chatId, ctx.from.id)) return;

    const endpoint = endpointFromCtx(ctx);
    const correlationId = `${chatId}:${messageId}`;
    addEyesReaction(chatId, messageId);
    startTypingIndicator(chatId, correlationId, threadId, { typing: false });

    sendGroupToC4(endpoint, {
      forwardTag: forwardTag(ctx.message),
      chatType,
      groupName: getGroupName(config, chatId, ctx.chat.title),
      userName,
      text: caption ? `${caption}\n${fileInfo}` : `${placeholder}\n${fileInfo}`,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath: null,
      isThread: !!threadId,
      smartHint: true
    }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
      stopTypingIndicator(correlationId);
      clearReaction(chatId, messageId);
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Not @mentioned in non-smart group: logged with metadata only
  console.log(`[telegram] File media logged for lazy download in group ${chatId}`);
}

// A matched handler consumes the update, including animations with both fields.
bot.on('document', handleFileMedia);
bot.on(['video', 'video_note', 'audio', 'animation'], handleFileMedia);

/**
 * Handle voice messages — download and transcribe via local Whisper (Option A: transparent ASR)
 */
bot.on('voice', async (ctx) => {
  const config = loadConfig();
  const chatType = ctx.chat.type;
  const chatId = ctx.chat.id;
  const messageId = ctx.message.message_id;
  const threadId = ctx.message.message_thread_id || null;
  const userName = resolveUserName(ctx.from);

  // Private chat: must be authorized
  if (chatType === 'private') {
    if (!hasOwner(config)) bindOwner(config, ctx);
    if (!isDmAllowed(config, ctx)) {
      ctx.reply("Sorry, I'm not available for private messages.").catch(() => {});
      return;
    }
    if (!VOICE_ENABLED) {
      ctx.reply('Voice messages are not supported on this instance. Please send text.').catch(() => {});
      return;
    }

    const fileSize = ctx.message.voice.file_size ?? 0;

    const logEntry = {
      timestamp: new Date().toISOString(),
      message_id: messageId,
      user_id: ctx.from.id,
      username: ctx.from.username || null,
      user_name: userName,
      text: '[voice message]',
      thread_id: threadId
    };
    logAndRecord(chatId, logEntry, config);

    bot.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    }).catch(() => {});
    startTypingIndicator(chatId, `${chatId}:${messageId}`, threadId);

    const { mediaPath: localPath, text: fallbackText } = await downloadMediaForForwarding(
      ctx, downloadVoice, 'voice message', ctx.message.caption || '[voice message]', fileSize);
    let text = fallbackText;
    if (localPath) {
      let transcript;
      try {
        transcript = await transcribeAudio(localPath);
      } catch (err) {
        console.error(`[telegram] Voice transcription error: ${err.message}`);
        stopTypingIndicator(`${chatId}:${messageId}`);
        clearReaction(chatId, messageId);
        fs.unlink(localPath, () => {});
        ctx.reply('Voice transcription failed, please send text instead.').catch(() => {});
        return;
      }
      fs.unlink(localPath, () => {});
      text = '[Voice] ' + transcript;
      console.log(`[telegram] Voice transcribed: "${transcript.substring(0, 60)}"`);
    }
    stopTypingIndicator(`${chatId}:${messageId}`);
    clearReaction(chatId, messageId);

    const endpoint = endpointFromCtx(ctx);
    const msg = formatMessage({
      forwardTag: forwardTag(ctx.message),
      chatType: 'private',
      userName,
      text,
      quotedContent: getReplyToContext(ctx.message),
      mediaPath: null,
      isThread: !!threadId
    });
    sendToC4('telegram', endpoint, msg, (errMsg) => {
      if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    });
    return;
  }

  // Group chat
  const isAllowed = isGroupAllowed(config, chatId);
  const isSmart = isSmartGroup(config, chatId, threadId);
  if (!isAllowed && !isSmart) return;

  ensureReplay(getHistoryKey(chatId, threadId), config);
  const logEntry = {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: ctx.from.id,
    username: ctx.from.username || null,
    user_name: userName,
    text: '[voice message]',
    thread_id: threadId
  };
  logAndRecord(chatId, logEntry, config, sessionGroupFromEndpoint(endpointFromCtx(ctx)));

  // Only process voice when @mentioned in group/smart-group
  if (!isBotMentioned(ctx)) {
    console.log(`[telegram] Voice in group ${chatId} without @mention, logged only`);
    return;
  }

  if (!VOICE_ENABLED) {
    bot.telegram.sendMessage(chatId, 'Voice messages are not supported on this instance. Please send text.', threadId ? { message_thread_id: threadId } : {}).catch(() => {});
    return;
  }

  if (!isOwner(config, ctx) && !isSenderAllowed(config, chatId, ctx.from.id)) {
    console.log(`[telegram] Sender ${ctx.from.id} not in allowFrom for group ${chatId} (voice)`);
    return;
  }

  bot.telegram.callApi('setMessageReaction', {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: 'emoji', emoji: '👀' }]
  }).catch(() => {});
  startTypingIndicator(chatId, `${chatId}:${messageId}`, threadId);

  const { mediaPath: localPath, text: fallbackText } = await downloadMediaForForwarding(
    ctx, downloadVoice, 'voice message', ctx.message.caption ? replaceBotMention(ctx) : '[voice message]');
  let text = fallbackText;
  if (localPath) {
    let transcript;
    try {
      transcript = await transcribeAudio(localPath);
    } catch (err) {
      console.error(`[telegram] Group voice transcription error: ${err.message}`);
      stopTypingIndicator(`${chatId}:${messageId}`);
      clearReaction(chatId, messageId);
      fs.unlink(localPath, () => {});
      bot.telegram.sendMessage(chatId, 'Voice transcription failed, please send text instead.', threadId ? { message_thread_id: threadId } : {}).catch(() => {});
      return;
    }
    fs.unlink(localPath, () => {});
    text = '[Voice] ' + transcript;
    console.log(`[telegram] Group voice transcribed: "${transcript.substring(0, 60)}"`);
  }
  stopTypingIndicator(`${chatId}:${messageId}`);
  clearReaction(chatId, messageId);

  const endpoint = endpointFromCtx(ctx);
  const correlationId = `${chatId}:${messageId}`;
  sendGroupToC4(endpoint, {
    forwardTag: forwardTag(ctx.message),
    chatType,
    groupName: getGroupName(config, chatId, ctx.chat.title),
    userName,
    text,
    quotedContent: getReplyToContext(ctx.message),
    mediaPath: null,
    isThread: !!threadId,
    smartHint: false
  }, { historyKey: getHistoryKey(chatId, threadId), messageId, config, sequence: logEntry.contextSequence }, (errMsg) => {
    stopTypingIndicator(correlationId);
    clearReaction(chatId, messageId);
    if (errMsg) bot.telegram.sendMessage(chatId, errMsg, threadId ? { message_thread_id: threadId } : {}).catch(() => {});
  });
});

// Internal HTTP server for recording bot's outgoing messages.
const INTERNAL_PORT = config.internal_port || 3460;
const MAX_BODY_SIZE = 64 * 1024;
const INTERNAL_TOKEN = crypto.createHash('sha256').update(botToken).digest('hex');

const internalServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/internal/record-outgoing') {
    const token = req.headers['x-internal-token'];
    if (token !== INTERNAL_TOKEN) {
      res.writeHead(403).end('forbidden');
      return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_SIZE) {
        aborted = true;
        res.writeHead(413).end('body too large');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {});

    req.on('end', () => {
      if (res.headersSent) return;
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400).end('invalid json');
        return;
      }

      const { chatId, threadId, text } = parsed;
      if (!chatId || !text) {
        res.writeHead(400).end('missing chatId or text');
        return;
      }

      ensureReplay(getHistoryKey(chatId, threadId || null), config);
      logAndRecord(chatId, {
        timestamp: new Date().toISOString(),
        message_id: `bot:${Date.now()}`,
        user_id: 'bot',
        user_name: bot.botInfo?.username || 'bot',
        text: text.substring(0, 500),
        thread_id: threadId || null
      }, config);
      res.writeHead(200).end('ok');
    });
  } else {
    res.writeHead(404).end();
  }
});

let internalServerRetries = 0;
internalServer.on('error', (err) => {
  console.error(`[telegram] Internal server error: ${err.message}`);
  if (err.code === 'EADDRINUSE') {
    if (++internalServerRetries >= 5) {
      console.error(`[telegram] Internal server: gave up after 5 retries, outgoing recording disabled`);
      return;
    }
    console.error(`[telegram] Port ${INTERNAL_PORT} in use, retrying in 3s (${internalServerRetries}/5)...`);
    setTimeout(() => internalServer.listen(INTERNAL_PORT, '127.0.0.1'), 3000);
  }
});

internalServer.listen(INTERNAL_PORT, '127.0.0.1', () => {
  internalServerRetries = 0;
  console.log(`[telegram] Internal server on 127.0.0.1:${INTERNAL_PORT}`);
});

/**
 * Error handling
 */
bot.catch((err, ctx) => {
  console.error(`[telegram] Error for ${ctx.updateType}:`, err.message);
});

/**
 * Start bot
 */
bot.launch({
  allowedUpdates: ['message', 'my_chat_member']
}, () => {
  console.log(`[telegram] zylos-telegram v${PACKAGE_VERSION} started`);
  console.log(`[telegram] Proxy: ${proxyUrl ? redactUrlCreds(proxyUrl) : 'none'}`);
  console.log(`[telegram] Bot: @${bot.botInfo?.username}`);
}).catch((err) => {
  console.error('[telegram] Failed to start bot:', err.message);
  process.exit(1);
});

// Graceful shutdown
function cleanup() {
  persistUserCache();
  clearInterval(typingPollInterval);
  clearInterval(cachePersistInterval);
  if (typingWatcher) typingWatcher.close();

  // Actively clear reactions + stop typing indicators (like Lark)
  for (const [id, state] of activeTypingIndicators) {
    if (state.chatId && state.messageId) {
      bot.telegram.callApi('setMessageReaction', {
        chat_id: state.chatId,
        message_id: state.messageId,
        reaction: []
      }).catch(() => {});
    }
    clearInterval(state.interval);
    if (state.timeout) clearTimeout(state.timeout);
  }
  activeTypingIndicators.clear();

  internalServer.close();
}
process.once('SIGINT', () => {
  cleanup();
  bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
  cleanup();
  bot.stop('SIGTERM');
});
