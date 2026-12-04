/**
 * Forwarded-message fact tag.
 *
 * Telegram marks a forwarded message with `forward_origin` (Bot API 7.0+):
 *   user        -> sender_user (a User)
 *   hidden_user -> sender_user_name (the name the user allows to be shown)
 *   chat        -> sender_chat (a Chat), optional author_signature
 *   channel     -> chat (a Chat), optional author_signature
 *
 * The component only states the fact: it puts one line `[转发自 X]` before the
 * message body (X = the original sender's name or the original chat/channel
 * title, `未知来源` when Telegram gives neither). Whether the forwarded content
 * matters is left to the agent.
 */

export const FORWARD_TAG_PREFIX = '[转发自 ';
export const UNKNOWN_SOURCE = '未知来源';

function userName(user) {
  if (!user) return '';
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  if (full) return full;
  return user.username ? `@${user.username}` : '';
}

function chatTitle(chat) {
  if (!chat) return '';
  if (chat.title) return chat.title;
  return chat.username ? `@${chat.username}` : '';
}

/** The original source of a forward_origin as display text ('' when unknown). */
export function forwardSource(origin) {
  if (!origin || typeof origin !== 'object') return '';
  let name = '';
  switch (origin.type) {
    case 'user': name = userName(origin.sender_user); break;
    case 'hidden_user': name = origin.sender_user_name || ''; break;
    case 'chat': name = chatTitle(origin.sender_chat); break;
    case 'channel': name = chatTitle(origin.chat); break;
    default: name = '';
  }
  name = String(name).replace(/\s+/g, ' ').trim();
  const signature = String(origin.author_signature || '').replace(/\s+/g, ' ').trim();
  if (name && signature && signature !== name) return `${name} (${signature})`;
  return name || signature;
}

/** `[转发自 X]` for a forwarded message, or null when the message is not a forward. */
export function forwardTag(message) {
  const origin = message?.forward_origin;
  if (!origin || typeof origin !== 'object') return null;
  return `${FORWARD_TAG_PREFIX}${forwardSource(origin) || UNKNOWN_SOURCE}]`;
}

/** text with the forward tag on its own line in front; text unchanged when tag is empty. */
export function withForwardTag(text, tag) {
  if (!tag) return text;
  return text ? `${tag}\n${text}` : tag;
}
