#!/usr/bin/env node
/**
 * zylos-telegram send interface
 * Usage: node send.js <endpoint> "<message>"
 * Supports: text, [MEDIA:image], [MEDIA:file]
 * Returns: exit 0 on success, non-zero on failure
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { parseEndpoint } from '../src/lib/utils.js';
import { DATA_DIR, loadConfig } from '../src/lib/config.js';
import { assertOutboundAllowed } from '../src/lib/auth.js';
import { isAuthorizedReply } from '../src/lib/reply-proof.js';
import { redactSecrets } from '../src/lib/redact.js';
import { markdownToHtml, hasMarkdownContent, stripHtmlTags } from '../src/lib/markdown-html.js';
import { splitHtmlMessage } from '../src/lib/html-split.js';
import { withSendRetry } from '../src/lib/send-retry.js';
import { curlSync } from '../src/lib/curl.js';
import { readOutbound } from '../src/lib/outbound.js';

// Load .env from ~/zylos/.env (not cwd which may be comm-bridge directory)
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PROXY_URL = process.env.TELEGRAM_PROXY_URL;
const MAX_LENGTH = 4000;
const MAX_CAPTION_LENGTH = 1024;
const MAX_PHOTO_BYTES = 10_000_000;
const MAX_DOCUMENT_BYTES = 50_000_000;
// Keep room for multipart fields and boundaries below the assumed 50 MB request limit.
const MAX_ALBUM_FILE_BYTES = 49_000_000;
const MAX_ALBUM_FILES = 10;
const INTERNAL_TOKEN = crypto.createHash('sha256').update(BOT_TOKEN || '').digest('hex');
const PARSE_ERR_RE = /can't parse entities|parse entities|find end of the entity/i;

// Parse arguments
let outbound;
try {
  outbound = readOutbound(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const { endpoint, message, attachments } = outbound;
const parsed = parseEndpoint(endpoint);
const chatId = parsed.chatId;
const triggerMsgId = parsed.msg ? parseInt(parsed.msg, 10) : null;
const correlationId = parsed.req || null;
// Forum topic: C4 routes `topic:N` to the topic's session group, so a
// topic-only endpoint must also be delivered into topic N. When both keys are
// present they must agree; a mismatch is refused rather than guessed.
const endpointThread = parsed.thread ? parseInt(parsed.thread, 10) : null;
const endpointTopic = parsed.topic ? parseInt(parsed.topic, 10) : null;
const threadId = endpointThread || endpointTopic || null;
let replyOnly = false;

if (!chatId) {
  console.error('Error: invalid endpoint (missing chatId)');
  process.exit(1);
}

if (endpointThread && endpointTopic && endpointThread !== endpointTopic) {
  console.error(`Error: endpoint thread:${parsed.thread} and topic:${parsed.topic} disagree; refusing to send`);
  process.exit(1);
}

if (!BOT_TOKEN) {
  console.error('Error: TELEGRAM_BOT_TOKEN not set');
  process.exit(1);
}

/**
 * Sleep helper
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Make Telegram API request via curl.
 * Returns parsed response.result on success.
 * Throws error with telegramResponse property on failure.
 */
function apiRequest(method, params, uploads) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;

  let result;
  if (uploads) {
    const args = ['-s', '--max-time', '30', '--write-out', '\n%{http_code}', '-X', 'POST'];
    for (const [field, { path: file, name }] of uploads) {
      args.push('-F', `${field}=@${quoteMultipart(file)};filename=${quoteMultipart(name)}`);
    }
    result = curlSync(args, url, {
      encoding: 'utf8', timeout: 35000, proxy: PROXY_URL, formStrings: params,
    });
  } else if (params.photo || params.document) {
    const filePath = params.photo || params.document;
    const fieldName = params.photo ? 'photo' : 'document';
    const args = ['-s', '--max-time', '30', '--write-out', '\n%{http_code}', '-X', 'POST'];
    args.push('-F', `chat_id=${params.chat_id}`, '-F', `${fieldName}=@${filePath}`);
    if (params.reply_to_message_id) {
      args.push('-F', `reply_to_message_id=${params.reply_to_message_id}`);
    }
    if (params.message_thread_id) {
      args.push('-F', `message_thread_id=${params.message_thread_id}`);
    }
    result = curlSync(args, url, { encoding: 'utf8', timeout: 35000, proxy: PROXY_URL });
  } else {
    const textArgs = ['-s', '--max-time', '30', '--write-out', '\n%{http_code}', '-X', 'POST',
      '-H', 'Content-Type: application/json'];
    result = curlSync(textArgs, url, {
      encoding: 'utf8', timeout: 35000, proxy: PROXY_URL, data: JSON.stringify(params),
    });
  }
  const statusMatch = result.match(/\n(\d{3})$/);
  if (!statusMatch) {
    throw new Error('Telegram API response did not include an HTTP status');
  }
  const httpStatus = Number(statusMatch[1]);
  const body = result.slice(0, statusMatch.index);

  let response;
  try {
    response = JSON.parse(body);
  } catch (cause) {
    const err = new Error(`Telegram API returned invalid JSON (HTTP ${httpStatus})`, { cause });
    err.httpStatus = httpStatus;
    throw err;
  }
  if (response.ok) return response.result;

  const description = response.description || 'API error';
  const errorCode = Number.isInteger(response.error_code) ? ` (error_code: ${response.error_code})` : '';
  const err = new Error(description + errorCode);
  err.telegramResponse = response;
  err.httpStatus = httpStatus;
  throw err;
}

/**
 * API request with channel-owned transient failure retry.
 */
function apiRequestWithRetry(method, params, uploads) {
  return withSendRetry(() => apiRequest(method, params, uploads));
}

function quoteMultipart(value) {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function splitMessage(text, maxLength) {
  if (text.length <= maxLength) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    let breakAt = maxLength;

    // Check if we're inside a code block at the break point
    const segment = remaining.substring(0, breakAt);
    const fenceMatches = segment.match(/```/g);
    const insideCodeBlock = fenceMatches && fenceMatches.length % 2 !== 0;

    if (insideCodeBlock) {
      // Try to break before the code block
      const lastFenceStart = segment.lastIndexOf('```');
      const lineBeforeFence = remaining.lastIndexOf('\n', lastFenceStart - 1);
      if (lineBeforeFence > maxLength * 0.2) {
        breakAt = lineBeforeFence;
      } else {
        // Or include the full code block
        const fenceEnd = remaining.indexOf('```', lastFenceStart + 3);
        if (fenceEnd !== -1) {
          const blockEnd = remaining.indexOf('\n', fenceEnd + 3);
          breakAt = blockEnd !== -1 ? blockEnd + 1 : fenceEnd + 3;
        }
        if (breakAt > maxLength) {
          breakAt = maxLength; // Hard split as last resort
        }
      }
    } else {
      // Prefer paragraph breaks > line breaks > word boundaries
      const chunk = remaining.substring(0, breakAt);
      const lastParaBreak = chunk.lastIndexOf('\n\n');
      if (lastParaBreak > maxLength * 0.3) {
        breakAt = lastParaBreak + 1;
      } else {
        const lastNewline = chunk.lastIndexOf('\n');
        if (lastNewline > maxLength * 0.3) {
          breakAt = lastNewline;
        } else {
          const lastSpace = chunk.lastIndexOf(' ');
          if (lastSpace > maxLength * 0.3) {
            breakAt = lastSpace;
          }
        }
      }
    }

    const chunk = remaining.substring(0, breakAt).trim();
    remaining = remaining.substring(breakAt).trim();
    if (chunk.length > 0) chunks.push(chunk);
  }

  return chunks;
}

function isTelegramParseError(err) {
  const description = err?.telegramResponse?.description || err?.message || '';
  return PARSE_ERR_RE.test(description);
}

/**
 * Determine text mode and prepare chunks accordingly.
 * Returns { chunks, parseMode } where parseMode is 'HTML' or null.
 */
function prepareMessage(text) {
  const cfg = loadConfig();
  const textMode = cfg.message?.textMode || 'plain';

  if (textMode === 'html') {
    // Trust upstream HTML — only split, don't convert
    return { chunks: splitHtmlMessage(text, MAX_LENGTH), parseMode: 'HTML' };
  }

  if (textMode === 'markdown') {
    // Only convert if markdown content is detected
    if (hasMarkdownContent(text)) {
      const html = markdownToHtml(text);
      return { chunks: splitHtmlMessage(html, MAX_LENGTH), parseMode: 'HTML' };
    }
    // No markdown detected — send as plain
    return { chunks: splitMessage(text, MAX_LENGTH), parseMode: null };
  }

  // plain mode — no conversion
  return { chunks: splitMessage(text, MAX_LENGTH), parseMode: null };
}

/**
 * Send text message, chunked with reply-to and thread support.
 * Supports HTML parse mode with automatic fallback to plain text on 400 errors.
 */
async function sendText(text, onChunkSent) {
  const { chunks, parseMode } = prepareMessage(text);

  for (let i = 0; i < chunks.length; i++) {
    const isFirstChunk = i === 0;
    const params = { chat_id: chatId, text: chunks[i] };

    // Add parse_mode for HTML
    if (parseMode) {
      params.parse_mode = parseMode;
    }

    // Thread support: all chunks go to the correct topic
    if (threadId) {
      params.message_thread_id = threadId;
    }

    // Exceptional replies must keep every chunk attached to the trigger.
    if ((isFirstChunk || replyOnly) && triggerMsgId) {
      params.reply_to_message_id = triggerMsgId;
    }

    try {
      await apiRequestWithRetry('sendMessage', params);
    } catch (err) {
      const errCode = err.telegramResponse?.error_code;

      // Only normal destination access permits retrying without reply-to.
      if (!replyOnly && params.reply_to_message_id && errCode === 400) {
        console.warn('[telegram] reply_to_message_id failed, trying without reply');
        delete params.reply_to_message_id;
        try {
          await apiRequestWithRetry('sendMessage', params);
        } catch (retryErr) {
          // If still parse-entity error and we have parse_mode, fallback to plain text
          if (params.parse_mode && retryErr.telegramResponse?.error_code === 400 && isTelegramParseError(retryErr)) {
            console.warn('[telegram] HTML parse failed, falling back to plain text');
            delete params.parse_mode;
            params.text = stripHtmlTags(chunks[i]);
            await apiRequestWithRetry('sendMessage', params);
          } else {
            throw retryErr;
          }
        }
      } else if (params.parse_mode && errCode === 400 && isTelegramParseError(err)) {
        // HTML parse error — fallback to plain text (single retry)
        console.warn('[telegram] HTML parse failed, falling back to plain text');
        delete params.parse_mode;
        params.text = stripHtmlTags(chunks[i]);
        await apiRequestWithRetry('sendMessage', params);
      } else {
        throw err;
      }
    }

    onChunkSent?.();
    console.log(`Sent chunk ${i + 1}/${chunks.length}`);
    if (i < chunks.length - 1) {
      await sleep(500); // Increased from 300ms to reduce 429 likelihood
    }
  }
}

function groupAttachments(files) {
  const groups = [];
  let groupBytes = 0;
  for (const file of files) {
    const previous = groups.at(-1);
    if (previous?.[0].kind === file.kind && previous.length < MAX_ALBUM_FILES
        && groupBytes + file.size <= MAX_ALBUM_FILE_BYTES) {
      previous.push(file);
      groupBytes += file.size;
    } else {
      groups.push([file]);
      groupBytes = file.size;
    }
  }
  return groups;
}

async function sendAttachmentGroup(files, caption, parseMode, reply) {
  const type = files[0].kind === 'image' ? 'photo' : 'document';
  const single = files.length === 1;
  const method = single ? (type === 'photo' ? 'sendPhoto' : 'sendDocument') : 'sendMediaGroup';
  const uploads = files.map((file, index) => [single ? type : `file${index}`, file]);
  const params = { chat_id: chatId };
  if (threadId) params.message_thread_id = threadId;
  if (reply && triggerMsgId) params.reply_to_message_id = triggerMsgId;

  const deliver = () => {
    const captionFields = caption ? { caption, ...(parseMode && { parse_mode: parseMode }) } : {};
    if (single) return apiRequestWithRetry(method, { ...params, ...captionFields }, uploads);
    const media = uploads.map(([field], index) => ({
      type, media: `attach://${field}`, ...(index === 0 && captionFields),
    }));
    return apiRequestWithRetry(method, { ...params, media: JSON.stringify(media) }, uploads);
  };

  for (;;) {
    try {
      return await deliver();
    } catch (err) {
      if (err.telegramResponse?.error_code !== 400) throw err;
      if (parseMode && isTelegramParseError(err)) {
        caption = stripHtmlTags(caption);
        parseMode = null;
      } else if (!replyOnly && params.reply_to_message_id && !isTelegramParseError(err)) {
        delete params.reply_to_message_id;
      } else {
        throw err;
      }
    }
  }
}

async function sendAttachments(files) {
  const { chunks, parseMode } = message ? prepareMessage(message) : { chunks: [], parseMode: null };
  const caption = chunks[0] ?? '';
  const useCaption = chunks.length === 1 && caption.length <= MAX_CAPTION_LENGTH;
  const groups = groupAttachments(files);
  let textChunksSent = 0;
  let filesSent = 0;
  let groupsSent = 0;
  try {
    if (message && !useCaption) await sendText(message, () => { textChunksSent += 1; });
    for (const files of groups) {
      const first = groupsSent === 0;
      const groupCaption = first && useCaption ? caption : '';
      await sendAttachmentGroup(files, groupCaption, groupCaption ? parseMode : null,
        replyOnly || (first && textChunksSent === 0));
      filesSent += files.length;
      groupsSent += 1;
    }
  } catch (cause) {
    const confirmed = groupsSent ? `groups 1–${groupsSent} (attachments 1–${filesSent})` : 'no attachment groups';
    // A failed curl command can include local upload paths in its error message.
    const detail = Object.hasOwn(cause, 'status') ? 'Telegram curl transport failed' : cause.message;
    throw new Error(`Confirmed delivered: ${confirmed}, ${textChunksSent} separate text chunks. Delivery of the current request may be unconfirmed. ${detail}`,
      { cause });
  }
}

/**
 * Send photo with reply-to and thread support.
 */
async function sendPhoto(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const params = { chat_id: chatId, photo: filePath };
  if (triggerMsgId) params.reply_to_message_id = triggerMsgId;
  if (threadId) params.message_thread_id = threadId;

  try {
    return await apiRequestWithRetry('sendPhoto', params);
  } catch (err) {
    if (!replyOnly && params.reply_to_message_id && err.telegramResponse?.error_code === 400) {
      console.warn('[telegram] reply_to_message_id failed, sending photo without reply');
      delete params.reply_to_message_id;
      return apiRequestWithRetry('sendPhoto', params);
    }
    throw err;
  }
}

/**
 * Send document with reply-to and thread support.
 */
async function sendDocument(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const params = { chat_id: chatId, document: filePath };
  if (triggerMsgId) params.reply_to_message_id = triggerMsgId;
  if (threadId) params.message_thread_id = threadId;

  try {
    return await apiRequestWithRetry('sendDocument', params);
  } catch (err) {
    if (!replyOnly && params.reply_to_message_id && err.telegramResponse?.error_code === 400) {
      console.warn('[telegram] reply_to_message_id failed, sending document without reply');
      delete params.reply_to_message_id;
      return apiRequestWithRetry('sendDocument', params);
    }
    throw err;
  }
}

function markTypingDone() {
  if (!correlationId) return;
  try {
    const typingDir = path.join(DATA_DIR, 'typing');
    fs.mkdirSync(typingDir, { recursive: true });
    fs.writeFileSync(path.join(typingDir, `${correlationId}.done`), String(Date.now()));
  } catch {}
}

async function recordOutgoing(text) {
  const cfg = loadConfig();
  const port = cfg.internal_port || 3460;
  try {
    // Truncate before sending — server only stores first 500 chars anyway
    const body = JSON.stringify({
      chatId,
      threadId: threadId || null,
      text: text.substring(0, 500)
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(`http://127.0.0.1:${port}/internal/record-outgoing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': INTERNAL_TOKEN
      },
      body,
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!resp.ok) {
      console.warn(`[telegram] recordOutgoing failed: ${resp.status}`);
    }
  } catch {}
}

/**
 * Remove eyes reaction from trigger message (smart mode cleanup).
 * Reuses apiRequest() for consistent proxy/serialization handling.
 */
function clearReaction() {
  if (!triggerMsgId) return;
  try {
    apiRequest('setMessageReaction', {
      chat_id: chatId,
      message_id: triggerMsgId,
      reaction: []
    });
  } catch {}
}

/**
 * Main
 */
async function main() {
  try {
    const config = loadConfig();
    try {
      assertOutboundAllowed(config, chatId);
    } catch (err) {
      if (!isAuthorizedReply(config, endpoint, path.join(DATA_DIR, 'logs'))) throw err;
      replyOnly = true;
    }

    if (attachments.length > 0) {
      const files = attachments.map(file => {
        const stat = fs.statSync(file.path, { throwIfNoEntry: false });
        if (!stat?.isFile()) {
          throw new Error('C4 attachment is not a readable regular file');
        }
        fs.accessSync(file.path, fs.constants.R_OK);
        const limit = file.kind === 'image' ? MAX_PHOTO_BYTES : MAX_DOCUMENT_BYTES;
        if (stat.size > limit) {
          throw new Error(`Telegram attachment ${file.name} (${stat.size} bytes) exceeds the upload limit of ${limit} bytes`);
        }
        return { ...file, size: stat.size };
      });
      clearReaction();
      await sendAttachments(files);
      markTypingDone();
      await recordOutgoing(message || `[sent ${attachments.length} attachment(s)]`);
      console.log('Attachments sent successfully');
      return;
    }

    // Smart mode skip — AI decided not to respond
    if (message.trim() === '[SKIP]') {
      clearReaction();
      markTypingDone();
      console.log('Skipped (smart mode, not relevant)');
      return;
    }

    if (message.startsWith('[MEDIA:image]')) {
      const filePath = message.substring('[MEDIA:image]'.length);
      clearReaction();
      await sendPhoto(filePath);
      markTypingDone();
      await recordOutgoing('[sent a photo]');
      console.log(`Sent photo to ${chatId}`);
      return;
    }

    if (message.startsWith('[MEDIA:file]')) {
      const filePath = message.substring('[MEDIA:file]'.length);
      clearReaction();
      await sendDocument(filePath);
      markTypingDone();
      await recordOutgoing(`[sent a file: ${path.basename(filePath)}]`);
      console.log(`Sent file to ${chatId}`);
      return;
    }

    clearReaction();
    await sendText(message);
    markTypingDone();
    await recordOutgoing(message);
    console.log('Message sent successfully');

  } catch (err) {
    markTypingDone();
    console.error(`Error: ${redactSecrets(err.message)}`);
    process.exit(1);
  }
}

main();
