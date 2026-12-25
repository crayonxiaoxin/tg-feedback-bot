<div align="center">

# tg-feedback-bot

**A self-hosted, serverless Telegram two-way chat bot on Cloudflare Workers — a Livegram alternative that blocks forwarded ads by default.**

Users DM the bot → messages are relayed to your admin group → you reply → the user gets your reply. Your account is never exposed. One file, zero dependencies.

English · [简体中文](README.md)

[![License](https://img.shields.io/github/license/crayonxiaoxin/tg-feedback-bot?color=blue)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram%20Bot%20API-7.0%2B-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Dependencies](https://img.shields.io/badge/dependencies-0-success)](package.json)
[![Tests](https://img.shields.io/badge/tests-37%20passing-success)](tests)

</div>

---

## Why this project

Livegram relays private messages but has no way to filter forwarded ads, promotional links, or copypasta spam, and gives you no logs. `tg-feedback-bot` filters **before** relaying, with every rule readable and testable:

- **Forwarded messages blocked first**: `forward_origin` (including hidden senders and legacy `forward_from*` fields) is dropped at the gate.
- **More than forwards**: `via_bot`, links and mentions, normalized keywords, rate limits, an arithmetic captcha, and duplicate-text detection.
- **Explainable**: every disposition carries a stable reason code; `/stats` shows today's distribution.
- **Testable**: `inspect()` is a pure function; `npm test` runs 20 rule cases plus a 17-step end-to-end smoke test.
- **Self-hosted and portable**: one `worker.js` (~880 lines), only Cloudflare KV, MIT licensed.

## Features

| Area | What it does |
|---|---|
| Receiving | Text, photos, video, documents, voice, stickers and other private-chat media |
| Relaying | `copyMessage` into your admin group, hiding both sides; forum groups get one topic per user automatically |
| Dispositions | `pass` (relay), `review` (card with `✅ Allow` / `🚫 Ban` buttons), `drop` (silent), each counted by reason |
| Replying | Reply to a relayed message, or speak inside a user's topic; the reply is copied back to the user |
| Inbound filtering | Forwards, `via_bot`, blocked media kinds, links/mentions/phones, normalized keywords (plus `re:` regex), rate limit, captcha, duplicate text |
| First-time captcha | Locally generated 4-choice arithmetic question; clicks under 800ms are rejected; 3 wrong answers lock for 1 hour; verification valid 30 days |
| Keyword sources | `KEYWORDS_LOCAL` env var, dynamic `/addkw` list, remote `BLOCKLIST_URL` (lazy refresh every 15 min, KV cache 7 days) |
| Admin commands | `/ban` `/unban` `/trust` `/reset` `/info` `/stats` `/addkw` `/delkw` `/listkw` `/id` `/help` |
| Security | Validates `X-Telegram-Bot-Api-Secret-Token`; admin actions limited to `ADMIN_CHAT_ID`; optional `ADMIN_IDS` allowlist |

## How it works

```mermaid
flowchart TD
    U["User private message"] --> BAN{"Banned?"}
    BAN -- "yes" --> DROP["Drop silently, count"]
    BAN -- "no" --> CMD{"Is /start?"}
    CMD -- "yes" --> START["Send welcome / captcha again"]
    CMD -- "no" --> RATE{"Rate limit<br/>45 msgs / 60s default"}
    RATE -- "exceeded" --> DROP
    RATE -- "ok" --> VER{"Verified?"}
    VER -- "no" --> CH["Send arithmetic captcha"]
    VER -- "yes" --> INSPECT["inspect() static layers<br/>forward / via_bot / media / links / keywords"]
    INSPECT -- "drop" --> DROP
    INSPECT -- "review" --> REV["Review card<br/>Allow / Ban"]
    INSPECT -- "pass" --> DUP{"Duplicate text?<br/>3+ distinct users"}
    DUP -- "yes" --> REV
    DUP -- "no" --> PASS["copyMessage to admin group<br/>forum mode: one topic per user"]
    PASS --> REPLY["Admin replies"]
    REPLY --> BACK["copyMessage back to user"]
```

### Filter layers (evaluated in order, first hit wins)

| # | Layer | Detection | Default | Control |
|---|---|---|---|---|
| 1 | Ban list | `bn:{uid}` present | `drop` | `/ban` `/unban` |
| 2 | Rate limit | more than `RATE_LIMIT` messages per `RATE_WINDOW` seconds; warns once | `drop` | `RATE_LIMIT` / `RATE_WINDOW` |
| 3 | Verification | one-time arithmetic captcha; expires after `VERIFY_TTL_DAYS` | challenge, no relay | `VERIFY` / `VERIFY_TTL_DAYS` |
| 4 | Forwards | `forward_origin`, `forward_from`, `forward_from_chat`, `forward_sender_name`, `forward_date` | `drop` | `BLOCK_FORWARD=drop\|review\|off` |
| 5 | Bot origin | message carries `via_bot` | `drop` | `BLOCK_VIA_BOT=1\|0` |
| 6 | Media kinds | configured blocked kinds (`photo`, `video`, `sticker`, …) | `drop` | `MEDIA_BLOCK` |
| 7 | Links | `url` / `text_link` / `mention` / `phone_number` entities, or domain / `t.me` / `@username` regex | `review` | `LINK_POLICY=review\|drop\|off` |
| 8 | Keywords | local + dynamic + remote wordlists after normalization; `re:` entries match raw text | `drop` | `KEYWORDS_LOCAL` / `/addkw` / `BLOCKLIST_URL` |
| 9 | Duplicate text | normalized text ≥ 8 chars sent by `DUP_THRESHOLD` distinct users | `review` | `DUP_THRESHOLD` (`0` disables) |
| 10 | Pass | nothing matched | `pass` | — |

> Normalization: `NFKC` fold → strip zero-width / bidi controls → strip variation selectors → strip emoji → lowercase → remove whitespace. Tricks like `加\u200bV`, `加 V`, or `加⚡V` collapse to the same string before matching.

## Quick start

Requirements: a Cloudflare account, [`Node.js 18+`](https://nodejs.org/), and a Telegram bot.

### 1. Prepare Telegram

1. `@BotFather` → `/newbot` → get the **BOT_TOKEN**.
2. **Disable Group Privacy**: `/mybots` → your bot → *Bot Settings* → *Group Privacy* → *Turn off*. Otherwise the bot will not receive plain messages typed in the group and can only be used via replies.
3. Create a **private group** as the admin inbox. Enabling **Topics** in the group settings and promoting the bot with *Manage Topics* is recommended: each user then gets a dedicated topic.
4. Get the group chat id (starts with `-100`): add `@RawDataBot` / `@getidsbot`, or send `/id` in the group after deployment.

> A private chat with yourself can also be the admin side (`ADMIN_CHAT_ID` = your uid), but then that chat can no longer act as a user side.

### 2. Deploy the Worker

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npm install -g wrangler        # or prefix every command with npx
wrangler login

# create KV, then paste the returned id into wrangler.toml [[kv_namespaces]]
wrangler kv namespace create STATE

# set ADMIN_CHAT_ID in wrangler.toml

wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET     # e.g. openssl rand -hex 24

wrangler deploy
```

### 3. Register the webhook

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="same value as the secret above"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
```

Expect `"ok":true`. Check with `getWebhookInfo`, then send `/start` to the bot: you should receive the welcome text and an arithmetic question. Solve it and send your message again.

<details>
<summary>Deploy without the CLI (Cloudflare dashboard)</summary>

1. *Workers & Pages* → *Create Worker*, paste `worker.js`, deploy.
2. *Settings* → *Bindings*: add a KV namespace binding named `STATE`.
3. *Settings* → *Variables and Secrets*: add `BOT_TOKEN` and `WEBHOOK_SECRET` (secret) plus `ADMIN_CHAT_ID`.
4. Register the webhook as in step 3.

</details>

### 4. Migrating from Livegram

A bot token can only have one consumer. Unbind the bot in `@LivegramBot`, or `/revoke` in `@BotFather` and update `BOT_TOKEN`. Then drop the old webhook and register the new one:

```bash
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
```

## Configuration

Variables live in `wrangler.toml` under `[vars]`; secrets (`BOT_TOKEN`, `WEBHOOK_SECRET`) should be set with `wrangler secret put`.

| Variable | Default | Description |
|---|---|---|
| `BOT_TOKEN` | — | **Required** (secret). Token from BotFather |
| `ADMIN_CHAT_ID` | — | **Required**. Admin group or private chat id; only this chat is treated as the admin side |
| `WEBHOOK_SECRET` | — | Recommended (secret). Verified against `X-Telegram-Bot-Api-Secret-Token`; skipped if unset |
| `ADMIN_IDS` | empty | Comma-separated admin user ids; empty means every member of the admin group can operate |
| `TOPICS` | `auto` | `auto` detects via `getChat.is_forum` and caches it; `on` / `off` force |
| `BLOCK_FORWARD` | `drop` | Forwarded messages: `drop` / `review` / `off` |
| `BLOCK_VIA_BOT` | `1` | `1` blocks messages sent via other bots, `0` allows |
| `LINK_POLICY` | `review` | Links, `@mentions`, phone numbers: `review` / `drop` / `off` |
| `KEYWORDS_LOCAL` | empty | Local keywords, comma or newline separated; `re:pattern` entries are regexes |
| `BLOCKLIST_URL` | empty | Remote wordlist: one word per line, a JSON array, or `{"words":[]}`; lazily refreshed every 15 min, cached 7 days, cache kept on fetch failure |
| `RATE_LIMIT` | `45` | Max messages per user per window |
| `RATE_WINDOW` | `60` | Window length in seconds |
| `VERIFY` | `on` | First-time captcha, `off` disables |
| `VERIFY_TTL_DAYS` | `30` | Verification validity in days |
| `VERIFY_MAX_FAILS` | `3` | Wrong answers before lockout |
| `VERIFY_LOCK_MIN` | `60` | Lockout length in minutes |
| `DUP_THRESHOLD` | `3` | Distinct users sending the same text before it goes to review; `0` disables |
| `MEDIA_BLOCK` | empty | Blocked media kinds, comma separated: `photo,video,animation,document,audio,voice,video_note,sticker` |

## Admin commands

Send them in the admin group, or as a reply to a relayed message, or inside a user's topic; the target user is resolved from the topic or the replied message, so `uid` is optional.

| Command | Description |
|---|---|
| `/ban [uid]` | Ban a user; all their later messages, commands included, are silently ignored |
| `/unban [uid]` | Remove the ban |
| `/trust [uid]` | Permanently trust the user, skipping the captcha |
| `/reset [uid]` | Clear trust and verification so the user solves the captcha again |
| `/info [uid]` | Show nickname, ban state, verification state, bound topic id |
| `/stats` | Today's (UTC+8) pass / review / drop counts and top block reasons |
| `/addkw <word>` | Append to the dynamic keyword list; `/addkw re:pattern` adds a regex |
| `/delkw <word>` | Remove a dynamic keyword |
| `/listkw` | Show env keyword count, remote cache size and dynamic list |
| `/id` | Echo `chat_id` / `thread_id` / `user_id` for initial setup |
| `/help` | Command reference |

Users only get `/start`; any other `/command` from a user is silently ignored.

## Review workflow

Messages that hit `review` do not enter the relay stream. Instead a card is sent to the admin group (or the user's topic in forum mode):

```text
⚠️ Pending · reason: link
👤 Alice (ID: 1001)
[✅ Allow]  [🚫 Ban]
—— original message copied below ——
```

After a click the buttons are replaced with `✅ Allowed 1001` / `🚫 Banned 1001`, so duplicate clicks are impossible. `🚫 Ban` writes the ban flag and all later messages from that user are ignored. Callbacks are validated twice: they must come from the admin group, and the operator must be in `ADMIN_IDS` when that allowlist is set.

## Data model and KV quota

All state lives in the KV namespace bound as `STATE`:

| Key | Content | TTL |
|---|---|---|
| `forum` | Whether the admin group is a forum | 1 day |
| `mp:{chat}:{msg}` | Non-forum mode: admin message id → user uid | 30 days |
| `tp:{uid}` / `tu:{chat}:{thread}` | Forum mode: user ↔ topic mapping | 180 days |
| `un:{uid}` | Nickname cache | 180 days |
| `v:{uid}` | Verification expiry timestamp | `VERIFY_TTL_DAYS` |
| `tr:{uid}` / `bn:{uid}` | Permanent trust / ban flag | forever |
| `chl:{uid}` | Current challenge answer, token and expiry | 11 minutes |
| `vf:{uid}` | Wrong-answer counter and lockout | 3 days |
| `rl:{uid}` | Rate-limit window counter | ~2 minutes |
| `kw` / `kwc` | Dynamic keywords / remote wordlist cache | forever / 7 days |
| `dup:{hash}` | Duplicate-text tracker | 1 day |
| `st:{YYYY-MM-DD}` | Daily stats | 8 days |

**Quota note**: the Cloudflare KV free tier allows 1,000 writes per day. Each relayed message costs roughly 4–5 writes (rate window, stats, first nickname cache, and the non-forum message map). That comfortably covers roughly **200–250 messages per day**. Beyond that, upgrade to the Workers paid plan (KV writes $0.50 / million) or swap `STATE` for D1 / Upstash.

## Local development and tests

```bash
npm test
```

| Suite | Coverage |
|---|---|
| `tests/run.mjs` | 20 pure `inspect()` cases: forwards, hidden-sender forwards, legacy fields, `via_bot`, media kinds, links and mentions, normalization bypasses, keywords and regex, layer precedence |
| `tests/smoke.mjs` | 17-step end-to-end smoke against a stubbed Telegram API and an in-memory KV: captcha → pass → relay → review → reply → ban → stats → dynamic keywords |

Run the tests before changing rules, wordlists, or layer order, and keep `inspect()` free of side effects when adding rules.

## FAQ

<details>
<summary><b>The bot never responds</b></summary>

Check the Worker logs with `wrangler tail`. If no request arrives at all, the webhook is not registered or `WEBHOOK_SECRET` does not match the `secret_token` given to `setWebhook` (the Worker answers 403). Verify with `getWebhookInfo` that `url` is right and `last_error_message` is empty.
</details>

<details>
<summary><b>Typing in the admin group does nothing</b></summary>

Two conditions must hold: (1) the bot has Group Privacy disabled (or is a group admin), and (2) the message must be a **reply to a relayed bot message** or sent **inside the user's topic**. That is how the bot knows who to answer; it will never leak random group chat to users.
</details>

<details>
<summary><b>No per-user topics are created</b></summary>

Make sure the admin group is a supergroup with Topics enabled, the bot is an admin with *Manage Topics*, and `TOPICS` is not `off`. `TOPICS=auto` caches `getChat.is_forum` for a day; either wait for the cache to expire or temporarily set `TOPICS=on`.
</details>

<details>
<summary><b>Worker returns 500 or 403</b></summary>

- `500 missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID`: the KV binding is not named `STATE`, or a variable is missing.
- `403 forbidden`: the `X-Telegram-Bot-Api-Secret-Token` header does not equal `WEBHOOK_SECRET`.
</details>

<details>
<summary><b>Captcha passed but the message was not relayed</b></summary>

Passing the captcha does not replay earlier messages; ask the user to send it again. Then check `/stats` for reason distribution and `/info <uid>` for the user's state (was `/reset` used, did a keyword or rate limit hit).
</details>

## Security notes

- **Webhook validation**: with `WEBHOOK_SECRET` set, requests without the correct header get a 403. Keep it set.
- **Admin boundary**: only `ADMIN_CHAT_ID` is treated as the admin side; when `ADMIN_IDS` is set, other group members' commands and callbacks are ignored or rejected.
- **Reply target checks**: commands resolve the user via topic mapping or message mapping; captcha callbacks verify `from.id` equals the target uid; review callbacks verify the origin chat and operator.
- **No sensitive content at rest**: KV stores counters, mappings, a `cyrb53` digest for duplicate detection (never the raw text for tracking), and a nickname cache. Logs never include message bodies.
- **Credentials**: `BOT_TOKEN` and `WEBHOOK_SECRET` belong in `wrangler secret` (or a local, git-ignored `.dev.vars`). `.gitignore` already excludes `.dev.vars` and `.wrangler/`. Never commit them.

## Limitations and roadmap

- No OCR: text baked into images is out of scope.
- **Copypasted** ad text has no `forward_origin`; link, keyword, duplicate and captcha layers are the fallback.
- Keywords are rule-based; advertisers rotate wording. Review `/stats` weekly and extend wordlists.
- No concurrency guard on a brand-new user's first messages (a rare race could create two topics; close the extra one manually).
- No multi-bot hosting, role-based admin permissions, or edit/delete mirroring.

Roadmap:

- [x] Seven inbound layers: forward / `via_bot` / links / keywords / rate limit / captcha / duplicates
- [x] Review cards (allow / ban)
- [x] Forum topic mode with two-way mapping
- [x] Dynamic and remote wordlists
- [x] Pure-function verdicts with automated tests
- [ ] D1 / Upstash storage adapter
- [ ] Optional image OCR integration
- [ ] Multi-admin roles and audit log
- [ ] Web dashboard (stats and wordlists)

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first and make sure `npm test` passes. If you spot a new ad evasion technique in the wild, open an issue with a redacted sample — that is the most valuable feedback.

## License

[MIT](LICENSE)

## Acknowledgements

- Model based on the Livegram two-way private chat flow.
- Related open-source projects: [jikssha/telegram_private_chatbot](https://github.com/jikssha/telegram_private_chatbot), [oldfriendme/Minigram](https://github.com/oldfriendme/Minigram), [moistrr/TGbot](https://github.com/moistrr/TGbot).
