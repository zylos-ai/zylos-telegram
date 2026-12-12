/**
 * True when `message` is a real reply to one of the bot's own messages.
 * Replying to the bot addresses it the same way an @mention does.
 * In forum topics every message carries reply_to_message = the topic's root
 * message; that implicit reply is not a real reply and returns false.
 */
export function isReplyToBot(message, botId) {
  const rt = message?.reply_to_message;
  if (!rt || !botId) return false;
  if (rt.forum_topic_created || rt.message_id === message.message_thread_id) return false;
  return rt.from?.id === botId;
}
