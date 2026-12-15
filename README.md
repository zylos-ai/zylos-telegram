<p align="center">
  <img src="./assets/logo.png" alt="Zylos" height="120">
</p>

<h1 align="center">zylos-telegram</h1>

> **Zylos** (/ˈzaɪ.lɒs/ 赛洛丝) — Give your AI a life

<p align="center">
  Telegram messaging component for <a href="https://github.com/zylos-ai/zylos-core">Zylos</a> agents.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg" alt="Node.js"></a>
  <a href="https://discord.gg/GS2J39EGff"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://x.com/ZylosAI"><img src="https://img.shields.io/badge/X-follow-000000?logo=x&logoColor=white" alt="X"></a>
  <a href="https://zylos.ai"><img src="https://img.shields.io/badge/website-zylos.ai-blue" alt="Website"></a>
  <a href="https://openmax.com"><img src="https://img.shields.io/badge/Built%20by-OpenMax-orange" alt="Built by OpenMax"></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">中文</a>
</p>

---

- **Chat on Telegram** — your AI agent lives in Telegram, supporting private and group conversations
- **Smart group monitoring** — automatically follow designated group discussions, no @mention needed
- **Zero-config start** — first message auto-binds you as admin, no setup wizards
- **Media support** — send and receive photos, documents, and files seamlessly

## Getting Started

Tell your Zylos agent:

> "Install the telegram component"

Or use the CLI:

```bash
zylos add telegram
```

Zylos will guide you through the setup, including obtaining a bot token from [@BotFather](https://t.me/botfather). Once installed, message your bot on Telegram — the first user to interact becomes the admin.

### Component Sandbox

With Zylos Core 1.1.0 or later, the Telegram sandbox requests access to
`api.telegram.org` and to `TELEGRAM_BOT_TOKEN` from the host instance `.env`.
Approve these permissions when enabling the sandbox.

If Telegram requires an upstream proxy, set `PROXY` to its HTTP(S) URL in the
host instance `.env`. This works in both modes. In host mode, Telegram reads
`TELEGRAM_PROXY_URL`, `PROXY`, `HTTPS_PROXY`, then `https_proxy`, using the
first non-empty value. In sandbox mode, the Core gateway uses the host's
`PROXY` as its upstream. `TELEGRAM_PROXY_URL` applies only in host mode.

Voice transcription uses the instance's local `bin/transcribe` in host mode.
In the sandbox, the bot asks users to send text when they send a voice message.

**Known limitation.** With the sandbox enabled, the bot's chat history omits
the agent's own replies, so the group chat context passed to the agent omits
those replies too. Telegram still delivers messages normally. The fix is
tracked in [zylos-core#2043](https://github.com/zylos-ai/zylos-core/issues/2043)
and will take effect once Zylos Core ships it.

## Managing the Bot

Just tell your Zylos agent what you need:

| Task | Example |
|------|---------|
| Add user to whitelist | "Add @john to telegram whitelist" |
| Enable smart group | "Make this group a smart group" |
| Check status | "Show telegram bot status" |
| Restart bot | "Restart telegram bot" |
| Upgrade | "Upgrade telegram component" |
| Uninstall | "Uninstall telegram component" |

Or manage via CLI:

```bash
zylos upgrade telegram
zylos uninstall telegram
```

## Group Chat Behavior

| Scenario | Bot Response |
|----------|--------------|
| Private chat (owner/whitelisted) | Responds via Claude |
| Smart group message | Receives all messages |
| @mention in allowed group | Responds with recent context |
| Owner text @mention in any group | Replies to that message, unless groupPolicy is disabled |
| Unknown user | Ignored |

Replies to owner mentions in unlisted groups and username-allowed DMs are checked
against the component's inbound message logs and current access policy. Keep the
full reply endpoint unchanged. These exceptions require an original message to
reply to; they do not allow proactive sends. Missing logs deny exceptional replies.
Group replies are visible to everyone in the group.

With Core `session_mode: multi`, context includes only group messages not yet
forwarded to that group's session (or forum topic's session). Own replies are
excluded. The existing `historyLimit` / `message.context_messages` limit still
applies; an overflow line reports older omitted messages, and each context entry
is capped at 500 characters. If nothing is pending, no context block is emitted.
Pending context is consumed synchronously when its message is dispatched. If
that delivery fails, it is not attached again to a later message; the existing
delivery-failure notice asks the sender to retry.
Single-session and unknown-mode instances retain the existing recent-history format.

Policy values are case-sensitive. Invalid hand-edited values may still accept
inbound messages. Outbound checks reuse the same fallback: the owner remains
allowed, and unknown policies use the DM/group allowlist.
Fix them with `admin.js set-dm-policy <open|allowlist|owner>` or
`admin.js set-group-policy <open|allowlist|disabled>`.

## Documentation

- [SKILL.md](./SKILL.md) — Component specification
- [DESIGN.md](./DESIGN.md) — Architecture and design
- [CHANGELOG.md](./CHANGELOG.md) — Version history

## Contributing

See [Contributing Guide](https://github.com/zylos-ai/.github/blob/main/CONTRIBUTING.md).

## Built by OpenMax

Zylos is the open-source core of [OpenMax](https://openmax.com/) — the Human × Agent Collaboration Platform.

We built Zylos because we needed it ourselves: reliable infrastructure to keep AI agents running 24/7 on real work. Every component is battle-tested in production at OpenMax, serving teams that depend on their AI employees every day.

Want a managed experience? [OpenMax](https://openmax.com/) gives you a ready-to-work AI employee — persistent memory, multi-channel communication, and skill packages — deployed in 5 minutes.

## License

[MIT](./LICENSE)
