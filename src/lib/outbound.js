import fs from 'node:fs';
import path from 'node:path';

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content', 'attachments'];
const MAX_C4_ID = 9223372036854775807n;

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= MAX_C4_ID;
}

function validAttachment(item) {
  return item && Object.keys(item).length === 3
    && (item.kind === 'image' || item.kind === 'file')
    && typeof item.path === 'string' && path.isAbsolute(item.path) && !/[\0\r\n]/.test(item.path)
    && item.path.slice(1).split('/').every(segment => segment && segment !== '.' && segment !== '..')
    && typeof item.name === 'string' && item.name.length > 0 && !/[/\0\r\n]/.test(item.name);
}

export function readOutbound(argv) {
  if (argv.length >= 2) return { endpoint: argv[0], message: argv.slice(1).join(' '), attachments: [] };
  if (argv.length || process.stdin.isTTY) throw new Error('Usage: send.js <endpoint> <message> or a delivery packet on stdin');

  let packet;
  try {
    packet = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    throw new Error('Invalid C4 delivery packet JSON');
  }
  if (!packet || packet.version !== 1 || packet.channel !== 'telegram' || !validId(packet.c4_id)
    || !(packet.endpoint_id === null || typeof packet.endpoint_id === 'string')
    || typeof packet.session_group !== 'string' || typeof packet.content !== 'string'
    || Object.keys(packet).some(key => !PACKET_FIELDS.includes(key))) {
    throw new Error('Invalid Telegram C4 delivery packet');
  }
  const attachments = Object.hasOwn(packet, 'attachments') ? packet.attachments : [];
  if (Object.hasOwn(packet, 'attachments') && (!Array.isArray(attachments)
    || attachments.length < 1 || attachments.length > 10 || !attachments.every(validAttachment))) {
    throw new Error('Invalid C4 attachments');
  }
  return { endpoint: packet.endpoint_id, message: packet.content, attachments };
}
