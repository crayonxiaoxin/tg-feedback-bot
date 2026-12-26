<div align="center">

<img src="assets/logo.png" alt="tg-feedback-bot logo" width="140">

# tg-feedback-bot

**A self-hosted, serverless Telegram two-way chat bot on Cloudflare Workers — a Livegram alternative that blocks forwarded ads by default.**

Users DM the bot → messages are relayed to your private chat with the bot (default) or to a private admin group → you reply → the user gets your reply. Your account is never exposed. One file, zero dependencies.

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
- **Zero-setup default**: your own private chat with the bot is the admin side — no group, no Group Privacy toggle, no Topics needed.
- **Explainable**: every disposition carries a stable reason code; `/stats` shows today's distribution.
- **Testable**: `inspect()` is a pure function; `npm test` runs 25 rule cases plus a 39-step end-to-end smoke test.
- **Self-hosted and portable**: one `worker.js` (~880 lines), only Cloudflare KV, MIT licensed.

## Features

| Area | What it does |
|---|---|
| Receiving | Text, photos, video, documents, voice, stickers and other private-chat media |
| Admin side | Default: your **private chat with the bot** (`ADMIN_CHAT_ID` = your own uid). Optional: a **private group** (`-100…`) for teams or per-user topics |
| Relaying | `copyMessage` hides the user's account; your reply is copied back to the user, so neither side sees the other |
| Per-user topics | Group mode only: with Topics enabled, each user gets a dedicated topic with two-way mapping; replies need no "reply to" gesture |
| Dispositions | `pass` (relay), `review` (card with `✅ Allow` / `🚫 Ban` buttons), `drop` (silent), each counted by reason |
| Replying | Private chat / plain group: **reply to the relayed message**. Topic mode: speak inside the user's topic |
| Inbound filtering | Forwards, `via_bot`, blocked media kinds, links/mentions/phones, normalized keywords (plus `re:` regex), rate limit, captcha, duplicate text |
| First-time captcha | Locally generated 4-choice arithmetic question; clicks under 800ms are rejected; 3 wrong answers lock for 1 hour; verification valid 30 days |
| Keyword sources | `KEYWORDS_LOCAL` env var, dynamic `/addkw` list, remote `BLOCKLIST_URL` (lazy refresh every 15 min, KV cache 7 days) |
| Admin commands | `/stats` `/ban` `/unban` `/info` `/trust` `/reset` `/addkw` `/delkw` `/listkw` `/config` `/set` `/unset` `/id` `/help`; interactive settings, guided input and confirmation for destructive actions; opening the Worker URL registers the command menu (13 admin commands for the admin chat, `/start` only for users) |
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
    VER -- "yes" --> INSPECT["inspect() phase 1: all drop rules<br/>forward / via_bot / media / links(drop) / keywords"]
    INSPECT -- "drop" --> DROP
    INSPECT -- "none" --> REVCHECK["inspect() phase 2: review rules<br/>forward(review) / links(review)"]
    REVCHECK -- "review" --> REV["Review card<br/>Allow / Ban"]
    REVCHECK -- "pass" --> DUP{"Duplicate text?<br/>already sent by 3 distinct users"}
    DUP -- "yes" --> REV
    DUP -- "no" --> PASS["copyMessage to admin side<br/>private chat / private group / group topic"]
    PASS --> REPLY["Admin replies"]
    REPLY --> BACK["copyMessage back to user"]
```

### Filter layers (two phases, hard drops before soft reviews)

All rules producing `drop` are evaluated first (in table order, first hit wins); only if none match are `review` rules considered. A soft "hold for review" can never mask a hard block — e.g. `专做TG广告代发引流，咨询联系 @Ls1885` is dropped with reason `kw` once `引流` is in the wordlist, even though `@Ls1885` triggers link review.

| # | Layer | Detection | Default | Control |
|---|---|---|---|---|
| 1 | Ban list | `bn:{uid}` present | `drop` | `/ban` `/unban` |
| 2 | Rate limit | more than `RATE_LIMIT` messages per `RATE_WINDOW` seconds; warns once | `drop` | `RATE_LIMIT` / `RATE_WINDOW` |
| 3 | Verification | one-time arithmetic captcha; expires after `VERIFY_TTL_DAYS` | challenge, no relay | `VERIFY` / `VERIFY_TTL_DAYS` |
| 4 | Forwards | `forward_origin`, `forward_from`, `forward_from_chat`, `forward_sender_name`, `forward_date` | `drop` | `BLOCK_FORWARD=drop\|review\|off` |
| 5 | Bot origin | message carries `via_bot` | `drop` | `BLOCK_VIA_BOT=1\|0` |
| 6 | Media kinds | configured blocked kinds (`photo`, `video`, `sticker`, …) | `drop` | `MEDIA_BLOCK` |
| 7 | Keywords | local + dynamic + remote wordlists after normalization; `re:` entries match raw text | `drop` | `KEYWORDS_LOCAL` / `/addkw` / `BLOCKLIST_URL` |
| 8 | Burst messages | two sliding windows: short window `BURST_WINDOW` seconds / `BURST_LIMIT` messages (`burst`) and sustained window `BURST_MID_WINDOW` seconds / `BURST_MID_LIMIT` messages (`burst_mid`), catching scripts that pace messages just above the short window; applies even after verification; one neutral notice per hard burst drop, optionally resetting verification | `drop` / `review` | `BURST_WINDOW` / `BURST_LIMIT` / `BURST_POLICY` / `BURST_MID_WINDOW` / `BURST_MID_LIMIT` / `BURST_MID_POLICY` / `BURST_RESET_VERIFY` / `BURST_NOTIFY` |
| 9 | Links | `url` / `text_link` / `mention` / `phone_number` entities, or domain / `t.me` / `@username` regex; domains/accounts in `LINK_ALLOW` are exempt | `review` | `LINK_POLICY=review\|drop\|off` / `LINK_ALLOW` |
| 10 | Duplicate text | normalized text ≥ 8 chars already sent by `DUP_THRESHOLD` distinct users; the next distinct sender triggers | `review` | `DUP_THRESHOLD` (`0` disables) |
| 11 | Pass | nothing matched | `pass` | — |

> Normalization: `NFKC` fold → strip zero-width / bidi controls → strip variation selectors → strip emoji → lowercase → remove whitespace. Tricks like `加\u200bV`, `加 V`, or `加⚡V` collapse to the same string before matching.

## Quick start

Requirements: a Cloudflare account and a Telegram bot. Route 3.1 is entirely browser-based and needs no local Node.js (only the 3.2 CLI route or running tests locally needs [`Node.js 18+`](https://nodejs.org/)).

`ADMIN_CHAT_ID` decides where your admin side lives. Both modes run the same Worker and differ only in configuration and day-to-day usage — pick one:

| | Mode A · Private chat (default, recommended) | Mode B · Private group |
|---|---|---|
| Best for | Managing everything yourself | Rotating admins, per-user partitioning |
| Setup | Just your numeric uid | Create group, add bot, disable Group Privacy |
| Replying | **Reply** to the relayed message in the chat | Reply to the relayed message, or type inside the user's topic |
| Organization | All users share one conversation; each message carries an identity label | Each user can own a topic, no mixing |
| Extra config | None | Group id (`-100…`), Topics, bot admin rights |

### 1. Create the bot

`@BotFather` → `/newbot` and keep the **BOT_TOKEN**.

- Mode A is done here — **Group Privacy stays untouched** (privacy mode only affects groups).
- Mode B continues with the group steps below, which include turning it off.

### 2. Get ADMIN_CHAT_ID

#### Mode A · Private chat as the admin side (default)

1. Get your numeric Telegram uid: send anything to `@userinfobot`; the `Id` it returns (e.g. `123456789`) is your uid.
2. Put that number into `ADMIN_CHAT_ID` (plain digits, no `-100` prefix).
3. After deploying and registering the webhook, **message the bot from your own account** (or send `/id` to verify the `chat_id` matches). Every user message now arrives in **your private chat with the bot**.
4. To answer, **long-press / right-click the relayed message → Reply** and type your reply. The user receives it.

> **Notes**
> - This chat becomes the admin side only: plain messages you type are not treated as replies (the bot answers with a hint and relays nothing). You **must use Reply**.
> - The chat can no longer act as a user side — test with another account or a friend.
> - No topics involved; keep `TOPICS` at its default `auto` (a private chat is detected as non-forum).

#### Mode B · Private group as the admin side (optional)

1. **Disable Group Privacy**: `@BotFather` → `/mybots` → your bot → *Bot Settings* → *Group Privacy* → *Turn off*. Otherwise the bot never sees plain messages typed in the group and can only react to replies.
2. Create a **private group** and add the bot. Add teammates if several people share the inbox, and restrict who may run commands via `ADMIN_IDS`.
3. Recommended: enable **Topics** in the group settings and promote the bot with *Manage Topics* — each user then gets a dedicated topic. Without Topics it still works, exactly like Mode A: reply to pick the recipient.
4. Get the group id (`-100…`): after deployment send `/id` (or `/id@yourbot`) in the group, or add `@RawDataBot` / `@getidsbot`. Put it in `ADMIN_CHAT_ID`.

### 3. Deploy the Worker

Two routes, pick one:

| Route | Local tooling | Updates | Best for |
|---|---|---|---|
| **3.1 Dashboard + GitHub repo** | none | automatic on `git push` | recommended, entirely in the browser |
| 3.2 Wrangler CLI | Node 18+ | `wrangler deploy` locally | CLI users, local testing |

#### 3.1 Connect the GitHub repo in the dashboard (recommended)

1. **Import the repository and deploy**  
   Dashboard → **Workers & Pages** → **Create application** → **Import a repository** → pick `crayonxiaoxin/tg-feedback-bot` (or your fork). Leave **Build command** empty, keep **Deploy command** at its default `npx wrangler deploy`, and click **Deploy**.  
   `wrangler.toml` only declares the KV binding name `STATE` without an id, so on the first deploy Wrangler **creates and binds that KV namespace automatically** and reuses it on every later deploy — no manual KV setup.  
   > The Worker name comes from `name = "tg-feedback-bot"` in `wrangler.toml`; if a Worker with that name already exists in the account, rename or delete it first.
2. **Add variables and secrets**  
   Open the Worker → **Settings → Variables and Secrets → Add**:

   | Name | Type | Value |
   |---|---|---|
   | `ADMIN_CHAT_ID` | Text | value from step 2 (your uid, or a private group `-100…` id) |
   | `BOT_TOKEN` | Secret | token from BotFather |
   | `WEBHOOK_SECRET` | Secret | a random string you generate (reuse the same value when registering the webhook) |

   Add other optional variables (`BLOCK_FORWARD`, `LINK_POLICY`, `VERIFY`, … — see [Configuration](#configuration)) as Text if needed. Save, then click **Deploy** to apply.
3. **Register the webhook**: see step 4 below.

Every later `git push` redeploys automatically. `keep_vars = true` in `wrangler.toml` keeps the variables you set in the dashboard, and secrets are never touched by deploys. Forks need no file edits: on upstream updates just click **Sync fork → Update branch**, with no conflicts.  
If automatic KV creation ever fails (rare), create a namespace under **Storage & Databases → KV** and put its Namespace ID into `[[kv_namespaces]]` (`id = "..."`) in `wrangler.toml`, then commit.

#### 3.2 With the Wrangler CLI (optional)

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npx wrangler login
npx wrangler deploy            # creates and binds the STATE KV (id is written back to your local wrangler.toml)

npx wrangler secret put ADMIN_CHAT_ID
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET     # e.g. openssl rand -hex 24
```

Then register the webhook (step 4). Use `npx wrangler dev` for local testing; without Node installed, just use 3.1.

### 4. Register the webhook (open the Worker URL once)

After deploying and filling in the variables, open the Worker URL in a browser:

```text
https://tg-feedback-bot.<your-subdomain>.workers.dev
```

- The page shows `tg-feedback-bot ok` plus a `webhook registered: https://…` line on the first visit: it called `setWebhook` with `BOT_TOKEN`, registered the current origin, used `WEBHOOK_SECRET` as `secret_token` and limited `allowed_updates` to `message` / `callback_query`. It also calls `setMyCommands` to register the command menu: 13 admin commands for the admin chat (with a commands menu button), `/start` only for everyone else.
- Only `tg-feedback-bot ok`: the webhook, origin, secret, admin chat and command list are all unchanged, so nothing is called this time.
- `webhook register failed: …` or `command menu failed: …`: `BOT_TOKEN` / `WEBHOOK_SECRET` / `ADMIN_CHAT_ID` is wrong; fix it, click **Deploy** and open the URL again.

The result is cached as a fingerprint of origin + secret in KV key `wh`. Later, after **changing the domain, rotating `WEBHOOK_SECRET` or replacing the token**, click **Deploy** and open the Worker URL once more to re-register — no terminal involved. Registration passes `drop_pending_updates`, clearing any backlog from before the switch. The command menu is cached as a fingerprint of admin chat + command list in KV key `cm`; after changing `ADMIN_CHAT_ID` or upgrading to a version with a different command list, open the Worker URL once more to re-register it.

<details>
<summary>Manual registration (no page visit / for troubleshooting)</summary>

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="same value as the Worker variable"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
```

Without a terminal, open `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<WORKER_HOST>&secret_token=<WEBHOOK_SECRET>&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D` in an incognito window (the token lands in browser history). `getWebhookInfo` should show the right `url`, `pending_update_count` 0 and no `last_error_message`.

</details>

Then spend five minutes on the checklist below.

### 5. Post-deploy checklist

Work top to bottom: ① and ② need no messages and catch most misconfigurations; ③ and ④ need a **second Telegram account** (no second account? temporarily set `ADMIN_CHAT_ID` to a private group id — your own private chat becomes a user chat, switch back afterwards).

**① Did the configuration land?**

| Check | How | Expected | If not |
|---|---|---|---|
| Worker is live | open `https://<worker>.workers.dev` | `tg-feedback-bot ok` (plus a `webhook registered: …` line on the first visit) | wrong host; copy the real URL from the Worker page |
| `WEBHOOK_SECRET` is active | `curl -i -X POST https://<worker>.workers.dev -d '{}'` | `403 forbidden` | `200 OK` means the secret was not saved or **Deploy** was not clicked — anyone could forge updates, fix it |
| Secret matches | same command plus `-H "X-Telegram-Bot-Api-Secret-Token: <your value>" -H 'content-type: application/json' -d '{"update_id":1}'` | `200 OK` | `403`: the two values differ (watch whitespace); fix the secret, click **Deploy**, then open the Worker URL again to re-register |
| Webhook state | `getWebhookInfo` | `url` is the Worker URL, `pending_update_count` 0, no `last_error_message` | `Wrong response 403` → secret mismatch; `Wrong response 500` → missing variable, see next row |
| Bindings and variables | Worker → **Settings → Bindings**, **Variables and Secrets** | `STATE` → KV; `ADMIN_CHAT_ID`, `BOT_TOKEN`, `WEBHOOK_SECRET` all present | no `STATE`: create a KV by hand and add its id as described at the end of 3.1; missing variables: add them and click **Deploy** |

**② Admin side works** (Mode A: send in your private chat with the bot; Mode B: in the group)

| Send | Expected |
|---|---|
| `/id` | `chat_id: …`, `thread_id: -`, `user_id: …`; `chat_id` must equal `ADMIN_CHAT_ID` exactly |
| `/stats` | `📊 今日 (…, UTC+8) 放行 0 · 待审 0 · 拦截 0` (all zero right after deploy) |
| `/help` | the command list |
| type `/` | the 11-command admin menu appears (reopen the chat if not) |

No reply to any of them (while ① passes): `ADMIN_CHAT_ID` is wrong (most often the bot's id, or a uid with a stray leading `-`); in Mode B it can also be Group Privacy still enabled.

**③ Two-way relay** (second account)

| # | User does | Admin sees | User receives |
|---|---|---|---|
| 1 | `/start` | nothing | welcome text + one arithmetic question (4 shuffled buttons) |
| 2 | taps the right answer | nothing | the card turns into `✅ 验证通过，请重新发送你的消息` (3 wrong answers lock for 1 hour; `/reset <uid>` unlocks immediately) |
| 3 | sends a plain text | a message from the bot with a `👤 name · uid` button (in topic mode it lands in that user's topic) | — |
| 4 | — | **long-press / right-click the step-3 message → Reply**, type an answer | receives that answer (from the bot; your account stays hidden) |
| 5 | sends a photo or file | relayed the same way (media allowed by default) | — |
| 6 | sends `/xxx` (not `/start`) | nothing | nothing |

**④ Filter layers** (second account; after each step send `/stats` on the admin side to see counters and reason codes)

| Action | Expected | `/stats` |
|---|---|---|
| Forward a channel or other-chat message | nothing on the admin side (default `BLOCK_FORWARD=drop`) | `拦截`, reason `forward` |
| Send `看看 https://example.com` | a `⚠️ 待审 · 原因: link` card (✅ 放行 / 🚫 拉黑) followed by the copied message | `待审`, reason `link` |
| Tap ✅ Allow / 🚫 Ban | card turns into `✅ 已放行 <uid>` / `🚫 已拉黑 <uid>`; a banned user gets no reaction at all | after ban: `拦截`, reason `banned` |
| `/addkw 代刷` on the admin side, then send `专业代刷` with a zero-width char between `代` and `刷` | nothing (normalized before matching) | `拦截`, reason `kw` |
| Send `代刷联系 @somechannel` (keyword + `@mention` together) | nothing (`kw` hard drop beats `link` review) | `拦截`, reason `kw` |
| An unverified user sends a plain message, then answers the captcha | only the captcha first; after answering, that first message is auto-delivered | `验证引导`, reason `verify`; delivery counted as `放行` |
| Send 46+ messages within one minute | from the 46th nothing is relayed; the user gets one `⏳ 发送太快了` | `限流`, reason `rate` |
| Send 3+ different texts within 2 seconds (verified user) | from the 3rd onwards dropped silently on the admin side; the user gets one `⏳ 发送太快了` replying to the first dropped message, and verification is reset so the next message triggers a new challenge | `拦截`, reason `burst` |
| Send 6+ paced messages within 20 seconds (>2s apart) | from the 6th onwards held for review with `⚠️ 待审 · 原因: burst_mid`; set `BURST_MID_POLICY=drop` to drop them and reset verification instead | `待审`, reason `burst_mid` |
| Several distinct accounts send the same ≥8-char text | after 3 distinct accounts, the 4th goes to review (repeats by the same account don't count) | `待审`, reason `dup` |
| `/set` (no args) → tap "链接策略" → "📋 全部配置" → "链接策略" → choose `drop` → "↩ 恢复默认" and confirm | one-tap toggle or direct selection; `/config` marks overrides with `[KV]`; deletes / clears / restores all require tapping "✅ 确认" | — |
| `/addkw` (no args) → send a new word; then repeat and tap "❌ 取消" or send `/cancel` | guided input takes effect immediately; cancel writes nothing | — |

**⑤ Wrap up**

- Logs: Worker → **Logs → Begin log stream** (or `npx wrangler tail`); requests should show up, errors appear as `TG_ERR`, `DELIVER_FAIL`, `HANDLER_ERR`.
- KV: under **Storage & Databases → KV → STATE** you should find `st:<date>` (daily stats), `v:<uid>` (verification expiry), `un:<uid>` (display name), `mp:<ADMIN_CHAT_ID>:<msg_id>` (or `tu:` / `tp:` in topic mode); `bn:<uid>` appears only after a ban, and `bs:<uid>` / `bm:<uid>` appear when message pacing is detected. No message bodies are stored.
- Clean up: `/unban <uid>`, `/reset <uid>`, `/delkw 代刷` (confirm first); if you temporarily changed `ADMIN_CHAT_ID`, switch it back and click **Deploy**.

### 6. Migrating from Livegram

A bot token can only have one consumer. Unbind the bot in `@LivegramBot`, or `/revoke` in `@BotFather` and update `BOT_TOKEN`. Then clear the old webhook:

```bash
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
```

Now open the Worker URL once (step 4) so it registers itself — registration also passes `drop_pending_updates` — or run the manual `setWebhook` from step 4.

## Configuration

All variables are set in the Worker under **Settings → Variables and Secrets** (CLI users can also use `npx wrangler secret put <NAME>`); `wrangler.toml` holds no personal configuration. Use **Secret** for `BOT_TOKEN` and `WEBHOOK_SECRET`, **Text** for the rest; anything unset falls back to the code defaults in the table below.

| Variable | Default | Description |
|---|---|---|
| `BOT_TOKEN` | — | **Required** (secret). Token from BotFather |
| `ADMIN_CHAT_ID` | — | **Required**. Mode A: your own numeric uid. Mode B: private group id (`-100…`). Only this chat is treated as the admin side |
| `WEBHOOK_SECRET` | — | Recommended (secret). Verified against `X-Telegram-Bot-Api-Secret-Token`; skipped if unset |
| `ADMIN_IDS` | empty | Comma-separated admin user ids; meaningful in group mode only (the private chat is yours alone). Empty means every member of the admin group can operate |
| `TOPICS` | `auto` | `auto` detects via `getChat.is_forum` and caches it (always non-forum for private chats); `on` / `off` force |
| `BLOCK_FORWARD` | `drop` | Forwarded messages: `drop` / `review` / `off` |
| `BLOCK_VIA_BOT` | `1` | `1` blocks messages sent via other bots, `0` allows |
| `LINK_POLICY` | `review` | Links, `@mentions`, phone numbers: `review` / `drop` / `off` |
| `KEYWORDS_LOCAL` | empty | Local keywords, comma or newline separated; `re:pattern` entries are regexes |
| `BLOCKLIST_URL` | empty | Remote wordlist: one word per line, a JSON array, or `{"words":[]}`; lazily refreshed every 15 min, cached 7 days, cache kept on fetch failure |
| `RATE_LIMIT` | `45` | Max messages per user per window |
| `RATE_WINDOW` | `60` | Window length in seconds |
| `BURST_WINDOW` | `2` | Burst detection window in seconds |
| `BURST_LIMIT` | `3` | Message index within the burst window that triggers detection (from the 3rd) |
| `BURST_POLICY` | `drop` | Short-window burst action: `drop` / `review` / `off` |
| `BURST_MID_WINDOW` | `20` | Sustained (mid-window) burst window in seconds |
| `BURST_MID_LIMIT` | `6` | Message index within the sustained window that triggers detection (from the 6th) |
| `BURST_MID_POLICY` | `review` | Sustained burst action: `review` (reason `burst_mid`) / `drop` / `off` |
| `BURST_RESET_VERIFY` | `1` | Clear `v:{uid}` on a burst `drop` to force re-verification (`0` to keep) |
| `BURST_NOTIFY` | `1` | Send one neutral notice to the user on a burst `drop` (`0` for silent) |
| `VERIFY` | `on` | First-time captcha, `off` disables |
| `VERIFY_TTL_DAYS` | `30` | Verification validity in days |
| `VERIFY_MAX_FAILS` | `3` | Wrong answers before lockout |
| `VERIFY_LOCK_MIN` | `60` | Lockout length in minutes |
| `DUP_THRESHOLD` | `3` | Distinct users who must have sent the same text before the next distinct sender goes to review (repeats by one account do not count); `0` disables |
| `MEDIA_BLOCK` | empty | Blocked media kinds, comma separated: `photo,video,animation,document,audio,voice,video_note,sticker` |
| `LINK_ALLOW` | empty | Link allowlist (comma-separated domains or `@username`); matching tokens skip the link layer |

Minimal setup: Mode A only needs `ADMIN_CHAT_ID`, `BOT_TOKEN` and `WEBHOOK_SECRET` — everything else can stay on the defaults. Mode B adds `ADMIN_IDS` (optional, restricts who may operate). To tighten filtering, add entries from the table above, e.g. `MEDIA_BLOCK = sticker`.

**Runtime overrides**: every filtering variable above except `BOT_TOKEN` / `ADMIN_CHAT_ID` / `WEBHOOK_SECRET` / `ADMIN_IDS` / `TOPICS` can be overridden at runtime through the interactive `/set` center or with `/set <KEY> <value>` (stored in KV as `cfg:<KEY>`, effective immediately with no redeploy), and reverted with "↩ 恢复默认" or `/unset <KEY>`. Send `/config` to see all effective values and their source (`[KV]` marks overrides).

## Admin commands

Send them in the admin side (your private chat with the bot, or the admin group). Designed to minimize typing:

- For `/ban` `/unban` `/info` `/trust` `/reset`, omit `uid` by **replying to the user's message** or sending inside **their topic** (Mode B only) — the target is resolved automatically; if neither is available, the bot guides you to send a numeric uid.
- `/addkw` **without arguments** guides you to type keywords directly (supports `re:正则` and multiple lines, one per line); tap "❌ 取消" or send `/cancel` to abort.
- `/set` **without arguments** opens an interactive settings center: 5 frequent switches toggle in one tap on the main panel, the other 9 live in category/detail pages with radio buttons, steppers and list editing — no `KEY` names to memorize. `/set <KEY>` also prompts for the value.
- `/delkw` **without arguments** opens a tap-to-delete panel with "✍️ 手动输入" and "🗑 清空全部".
- **Confirmation for destructive actions**: deletes, clears and restore-defaults (from `/delkw`, `/unset` or button panels) show a confirmation card first; nothing happens until "✅ 确认" is tapped. Valid for 120 seconds and checked against a content digest so stale cards cannot delete the wrong item.
- `/stats` `/config` `/listkw` `/id` `/help` take no arguments. The explicit `/addkw <word>` and `/set <KEY> <value>` forms remain available.

Once the Worker URL has been opened, typing `/` in the admin chat shows a menu of these 13 commands (ordered: observe → user actions → wordlists → switches → utilities) along with a menu button (Telegram caches menus client-side — reopen the chat if it does not appear yet); regular users only see `/start` in their input hints.

| Command | Description |
|---|---|
| `/stats` | Today's (UTC+8) pass / review / hard-drop counts, separate verification/redirect and rate-limit counters, plus reason distribution |
| `/ban [uid]` | Ban a user; all their later messages, commands included, are silently ignored; also clears verification / permanent trust and pending delivery so a stale challenge cannot bypass the ban; guides for uid if omitted |
| `/unban [uid]` | Remove the ban (the user must verify again) |
| `/info [uid]` | Show nickname, ban state, verification state, bound topic id (`-` in private mode; verification shows "banned (no longer effective)" while banned) |
| `/trust [uid]` | Permanently trust the user, skipping the captcha |
| `/reset [uid]` | Clear trust and verification so the user solves the captcha again |
| `/addkw [word]` | No argument guides direct input (multi-line and `re:pattern` supported); with a word appends one entry |
| `/delkw [index]` | No argument opens a tap-to-delete panel (plus manual input and clear-all); also accepts an index or exact word; deletion requires confirmation |
| `/listkw` | Numbered view of env keyword count, remote cache size and dynamic list |
| `/config` | Show all effective settings and their source (`[KV]` = runtime override), with restore-default buttons (confirmed) |
| `/set [KEY value]` | No argument opens the interactive settings center (all 14 items grouped); `KEY` alone guides input; with value sets a variable precisely |
| `/unset [KEY]` | Restore one key to default (confirmed); no argument behaves like `/config`; removed from the menu but still usable |
| `/cancel` | Cancel the current guided input or pending confirmation (also available as a "❌ 取消" button) |
| `/id` | Echo `chat_id` / `thread_id` / `user_id` for initial setup |
| `/help` | Command reference |

Users only get `/start`; any other `/command` from a user is silently ignored.

## Review workflow

Messages that hit `review` do not enter the relay stream. Instead a card is sent to the admin side — your private chat in Mode A, the admin group in Mode B (inside the user's topic when Topics are on):

```text
⚠️ Pending · reason: link
👤 Alice (ID: 1001)
[✅ Allow]  [🚫 Ban]
—— original message copied below ——
```

After a click the buttons are replaced with `✅ Allowed 1001` / `🚫 Banned 1001`, so duplicate clicks are impossible. `🚫 Ban` writes the ban flag and all later messages from that user are ignored. "Allow" only marks the card as handled; the message copy sits right below it — reply to that copy if you want to answer. Callbacks are validated twice: they must come from `ADMIN_CHAT_ID`, and the operator must be in `ADMIN_IDS` when that allowlist is set.

## Data model and KV quota

All state lives in the KV namespace bound as `STATE`:

| Key | Content | TTL |
|---|---|---|
| `forum` | Whether the admin side is a forum group (always `0` in private mode) | 1 day |
| `mp:{chat}:{msg}` | Non-topic mode (private chat or a group without Topics): admin message id → user uid | 30 days |
| `tp:{uid}` / `tu:{chat}:{thread}` | Topic mode (Mode B with Topics): user ↔ topic mapping | 180 days |
| `un:{uid}` | Nickname cache | 180 days |
| `v:{uid}` | Verification expiry timestamp | `VERIFY_TTL_DAYS` |
| `tr:{uid}` / `bn:{uid}` | Permanent trust / ban flag | forever |
| `chl:{uid}` | Current challenge answer, token and expiry | 11 minutes |
| `pd:{uid}` | `chat_id` / `message_id` / pre-check reason of the message that triggered the captcha (no body stored); auto-delivered on success | 11 minutes |
| `vf:{uid}` | Wrong-answer counter and lockout | 3 days |
| `cfg:{KEY}` | Runtime override written by `/set`, takes precedence over the env var | forever |
| `ask:{chat_id}` | Pending guided input state (command, target key, prompt message id; no message body) | 10 min |
| `cfm:{chat_id}` | Pending destructive-action confirmation with content digest (checked on confirm) | 2 min |
| `rl:{uid}` | Rate-limit window counter | ~2 minutes |
| `bs:{uid}` / `bm:{uid}` / `bsw:{uid}` | Short / sustained burst message timestamps / one-notice dedup flag (no body stored) | 30 sec / ~25 sec / 1 min |
| `kw` / `kwc` | Dynamic keywords / remote wordlist cache | forever / 7 days |
| `dup:{hash}` | Duplicate-text tracker | 1 day |
| `st:{YYYY-MM-DD}` | Daily stats | 8 days |
| `wh` | Fingerprint of the auto-registered webhook (origin + secret); `setWebhook` is only called when it changes | forever |
| `cm` | Fingerprint of the auto-registered command menu (admin chat + command list); `setMyCommands` / `setChatMenuButton` only run when it changes | forever |

**Quota note**: the Cloudflare KV free tier allows 1,000 writes per day. Each relayed message costs roughly 5–6 writes (rate window, burst timestamps, stats, first nickname cache, and the non-topic message map; enabling Topics in Mode B saves one map write). That comfortably covers roughly **200–250 messages per day**. Beyond that, upgrade to the Workers paid plan (KV writes $0.50 / million) or swap `STATE` for D1 / Upstash.

## Local development and tests

```bash
npm test
```

| Suite | Coverage |
|---|---|
| `tests/run.mjs` | 25 pure `inspect()` cases: forwards, hidden-sender forwards, legacy fields, `via_bot`, media kinds, links and mentions, link allowlist, normalization bypasses, keywords and regex, drop-over-review precedence |
| `tests/smoke.mjs` | 39-step end-to-end smoke against a stubbed Telegram API and an in-memory KV: captcha + auto-delivery → pass → relay → review → reply → ban + bypass protection → split stats → dual-window burst and verification reset → dynamic keywords → interactive settings → guided input → destructive-action confirmations |

Run the tests before changing rules, wordlists, or layer order, and keep `inspect()` free of side effects when adding rules.

## FAQ

<details>
<summary><b>Mode A: typing in the private chat does nothing</b></summary>

In private mode the bot cannot tell who a fresh message is meant for, so you **must use Telegram's Reply**: long-press / right-click the relayed user message → Reply → type. A brand new message is not relayed; the bot replies with a hint explaining to use Reply. Also verify `ADMIN_CHAT_ID` holds your numeric uid (not the bot's id, no `-100` prefix); send `/id` to the bot to check the reported `chat_id`.
</details>

<details>
<summary><b>Mode A: two people should handle messages</b></summary>

A private chat maps to one account. For shared handling switch to Mode B: create a private group, add members and the bot, and set `ADMIN_CHAT_ID` to the group id.
</details>

<details>
<summary><b>The bot never responds (user side)</b></summary>

Check the Worker logs with `wrangler tail`, or **Logs → Begin log stream** in the dashboard. If no request arrives at all, the webhook is not registered or `WEBHOOK_SECRET` does not match the `secret_token` given to `setWebhook` (the Worker answers 403). Verify with `getWebhookInfo` that `url` is right and `last_error_message` is empty; the easiest fix is to open the Worker URL once so it re-registers with the current origin and secret.
</details>

<details>
<summary><b>Added a variable or secret in the dashboard, but nothing happened / <code>missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID</code></b></summary>

After adding or editing entries under **Settings → Variables and Secrets**, click **Deploy** as prompted to create a new version; later `git push` deploys keep them (`keep_vars = true` is set in `wrangler.toml`, and secrets are never touched by deploys). If it still reports a missing `STATE`, check **Settings → Bindings** for a KV binding named `STATE`: Wrangler creates and binds it automatically on the first deploy; if it is missing, create a KV namespace manually and put its id into `[[kv_namespaces]]` in `wrangler.toml`.
</details>

<details>
<summary><b>Mode B: typing in the admin group does nothing</b></summary>

Two conditions must hold: (1) the bot has Group Privacy disabled (or is a group admin), and (2) the message must be a **reply to a relayed bot message** or sent **inside the user's topic**. That is how the bot knows who to answer; it will never leak random group chat to users.
</details>

<details>
<summary><b>Mode B: no per-user topics are created</b></summary>

Make sure the admin group is a supergroup with Topics enabled, the bot is an admin with *Manage Topics*, and `TOPICS` is not `off`. `TOPICS=auto` caches `getChat.is_forum` for a day; either wait for the cache to expire or temporarily set `TOPICS=on`.
</details>

<details>
<summary><b>Worker returns 500 or 403</b></summary>

- `500 missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID`: the KV binding is not named `STATE`, or a variable is missing.
- `403 forbidden`: the `X-Telegram-Bot-Api-Secret-Token` header does not equal `WEBHOOK_SECRET`.
</details>

<details>
<summary><b>Captcha passed but the message was not relayed</b></summary>

Passing the captcha auto-delivers the message that triggered it (within 10 minutes, after pre-checking it against hard filters), so the user does not need to resend. If they answered after the 10-minute window or the original message was hard-blocked, ask them to send it again. Then check `/stats` for reason distribution and `/info <uid>` for the user's state (was `/reset` used, did a keyword or rate limit hit).
</details>

<details>
<summary><b>Can one Worker host two bots or role-based admins?</b></summary>

One Worker instance serves one bot and one admin side (one private chat or one group). Multi-bot hosting and role hierarchies are out of scope; deploy one Worker per bot.
</details>

## Security notes

- **Webhook validation**: with `WEBHOOK_SECRET` set, requests without the correct header get a 403. Keep it set.
- **Auto-registration takes no external input**: the `GET`-triggered `setWebhook` only uses the Worker's own `BOT_TOKEN`, `WEBHOOK_SECRET` and the origin of the request, never query parameters; repeat visits only reach Telegram when the fingerprint changes.
- **Admin boundary**: only `ADMIN_CHAT_ID` is treated as the admin side. In Mode A that is your own chat with the bot; in Mode B, `ADMIN_IDS` restricts which group members may run commands and click callbacks.
- **Reply target checks**: commands resolve the user via topic mapping or message mapping; captcha callbacks verify `from.id` equals the target uid; review callbacks verify the origin chat and operator.
- **No sensitive content at rest**: KV stores counters, mappings, a `cyrb53` digest for duplicate detection (never raw text for tracking), and a nickname cache. Logs never include message bodies.
- **Credentials**: `BOT_TOKEN` and `WEBHOOK_SECRET` belong in `wrangler secret` (or a local, git-ignored `.dev.vars`). `.gitignore` already excludes `.dev.vars` and `.wrangler/`. Never commit them.

## Limitations and roadmap

- No OCR: text baked into images is out of scope.
- **Copypasted** ad text has no `forward_origin`; link, keyword, duplicate and captcha layers are the fallback.
- Keywords are rule-based; advertisers rotate wording. Review `/stats` weekly and extend wordlists.
- Mode A mixes all users in one conversation; once volume grows, Mode B's per-user topics are easier to manage.
- No concurrency guard on a brand-new user's first messages (a rare race could create two topics, Mode B only; close the extra one manually).
- No multi-bot hosting, role-based admin permissions, or edit/delete mirroring.

Roadmap:

- [x] Seven inbound layers: forward / `via_bot` / links / keywords / rate limit / captcha / duplicates
- [x] Review cards (allow / ban)
- [x] Two admin topologies: private chat and private group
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
