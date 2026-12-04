import { describe, expect, it } from 'vitest';
import { forwardTag, forwardSource, withForwardTag } from '../src/lib/forward.js';
import { formatMessage } from '../src/lib/context.js';

describe('forward tag', () => {
  it('names the original user', () => {
    expect(forwardTag({ forward_origin: { type: 'user', date: 1, sender_user: { id: 7, first_name: 'Alice', last_name: 'Smith' } } }))
      .toBe('[转发自 Alice Smith]');
    expect(forwardTag({ forward_origin: { type: 'user', date: 1, sender_user: { id: 7, first_name: '', username: 'alice' } } }))
      .toBe('[转发自 @alice]');
  });

  it('uses the name a hidden user allows', () => {
    expect(forwardTag({ forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Bob' } })).toBe('[转发自 Bob]');
  });

  it('uses the chat or channel title, with the author signature when given', () => {
    expect(forwardTag({ forward_origin: { type: 'chat', date: 1, sender_chat: { id: -5, type: 'supergroup', title: 'Team' } } }))
      .toBe('[转发自 Team]');
    expect(forwardTag({ forward_origin: { type: 'channel', date: 1, message_id: 9, chat: { id: -100, type: 'channel', title: 'News' }, author_signature: 'Eve' } }))
      .toBe('[转发自 News (Eve)]');
  });

  it('falls back to 未知来源 when Telegram gives no name', () => {
    expect(forwardTag({ forward_origin: { type: 'hidden_user', date: 1, sender_user_name: '' } })).toBe('[转发自 未知来源]');
    expect(forwardTag({ forward_origin: { type: 'channel', date: 1, chat: { id: -100, type: 'channel' } } })).toBe('[转发自 未知来源]');
    expect(forwardTag({ forward_origin: { type: 'something-new', date: 1 } })).toBe('[转发自 未知来源]');
    expect(forwardSource(null)).toBe('');
  });

  it('is null for a message that is not a forward', () => {
    expect(forwardTag({ message_id: 1, text: 'hi' })).toBeNull();
    expect(forwardTag(undefined)).toBeNull();
    expect(withForwardTag('hi', null)).toBe('hi');
  });
});

describe('formatMessage with a forward tag', () => {
  it('puts the tag on its own line right after "said: "', () => {
    expect(formatMessage({ chatType: 'private', userName: 'kevin', text: 'look at this', forwardTag: '[转发自 Alice]' }))
      .toBe('[TG DM]\n<current-message>\nkevin said: [转发自 Alice]\nlook at this\n</current-message>');
  });

  it('escapes the source name like the rest of the message', () => {
    const tag = forwardTag({ forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'a<b>' } });
    expect(formatMessage({ chatType: 'group', groupName: 'g', userName: 'u', text: 'x', forwardTag: tag }))
      .toBe('[TG GROUP:g]\n<current-message>\nu said: [转发自 a&lt;b&gt;]\nx\n</current-message>');
  });

  it('leaves a message without a forward tag byte-for-byte unchanged', () => {
    const base = { chatType: 'private', userName: 'kevin', text: 'plain [text]\nline 2', mediaPath: '/tmp/a.jpg' };
    const expected = '[TG DM]\n<current-message>\nkevin said: plain [text]\nline 2\n</current-message> ---- file: /tmp/a.jpg';
    expect(formatMessage(base)).toBe(expected);
    expect(formatMessage({ ...base, forwardTag: null })).toBe(expected);
    expect(formatMessage({ ...base, forwardTag: forwardTag({ message_id: 1, text: 'plain' }) })).toBe(expected);
  });
});
