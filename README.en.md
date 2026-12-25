<div align="center">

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
- **Testable**: `inspect()` is a pure function; `npm test` runs 20 rule cases plus a 17-step end-to-end smoke test.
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
    DUP -- "no" --> PASS["copyMessage to admin side<br/>private chat / private group / group topic"]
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

Requirements: a Cloudflare account and a Telegram bot. Routes 3.1 (Git auto-deploy) and 3.3 (paste code in the dashboard) are **entirely browser-based — no local Node.js needed**; only the 3.2 Wrangler CLI route or running the tests locally needs [`Node.js 18+`](https://nodejs.org/) (the `node scripts/render-config.mjs` step in 3.1 runs on Cloudflare's build environment).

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
> - This chat becomes the admin side only: plain messages you type are not treated as replies. You **must use Reply**; otherwise the bot ignores them (silently).
> - The chat can no longer act as a user side — test with another account or a friend.
> - No topics involved; keep `TOPICS` at its default `auto` (a private chat is detected as non-forum).

#### Mode B · Private group as the admin side (optional)

1. **Disable Group Privacy**: `@BotFather` → `/mybots` → your bot → *Bot Settings* → *Group Privacy* → *Turn off*. Otherwise the bot never sees plain messages typed in the group and can only react to replies.
2. Create a **private group** and add the bot. Add teammates if several people share the inbox, and restrict who may run commands via `ADMIN_IDS`.
3. Recommended: enable **Topics** in the group settings and promote the bot with *Manage Topics* — each user then gets a dedicated topic. Without Topics it still works, exactly like Mode A: reply to pick the recipient.
4. Get the group id (`-100…`): after deployment send `/id` (or `/id@yourbot`) in the group, or add `@RawDataBot` / `@getidsbot`. Put it in `ADMIN_CHAT_ID`.

### 3. Deploy the Worker

Three routes, all producing the same Worker:

| Route | Local tooling | Updates | Best for |
|---|---|---|---|
| **3.1 Dashboard + GitHub repo** | none | automatic on `git push`; forks just click **Sync fork** (no file edits) | recommended, no copy-paste |
| 3.2 Wrangler CLI | Node 18+ | `git pull` + `wrangler deploy --config wrangler.local.toml` | CLI users, local testing |
| 3.3 Dashboard, paste code | none | re-paste manually each time | those who prefer not to link the repo |

#### 3.1 Connect the GitHub repo in the dashboard (recommended, auto-deploy)

Cloudflare pulls `worker.js` and `wrangler.toml` straight from the repository, so **no code needs to be copied**, and every later commit redeploys automatically.

There are two ways to supply your personal deployment values (KV namespace id, your uid) — pick one:

| Approach | When upstream updates | Best for |
|---|---|---|
| **Option 1 · inject at build time (recommended)**: keep `wrangler.toml` in the repo untouched, put values in Workers Builds **Build variables** | just click **Sync fork** in your fork; never conflicts | deploying your own instance while following upstream |
| **Option 2 · edit `wrangler.toml`**: commit your values into the repo | resolve a small merge once if upstream touches the same lines | you own the repo, or will not follow upstream |

**Option 1 (zero edits)**

1. **Create a KV namespace**  
   **Storage & Databases → KV** (labelled *Workers KV* in some layouts) → **Create instance**, any name such as `tg-feedback-bot-state`. Copy its **Namespace ID** (a 32-character hex string, not the name).
2. **Import the repository**  
   Dashboard → **Workers & Pages** → **Create application** → **Import a repository** → authorize GitHub and pick `crayonxiaoxin/tg-feedback-bot` (or your fork).  
   - **Root directory**: leave empty (the repo root is the project root); set it if you keep the project in a subdirectory.
   - **Build command**: set to `node scripts/render-config.mjs` (shipped in the repo, no extra dependencies). **Deploy command**: keep the default `npx wrangler deploy`; non-production branches keep `npx wrangler versions upload`.
   - The Worker name comes from `name = "tg-feedback-bot"` in `wrangler.toml`. If a Worker with that name already exists in the account (e.g. from an earlier manual deploy), rename or delete it first, otherwise the import conflicts.
3. **Add Build variables**  
   If the first build stops because `KV_NAMESPACE_ID` is missing (it prints an explicit message), that is expected. Open the Worker → **Settings → Build → Build variables and secrets** and add:

   | Name | Value |
   |---|---|
   | `KV_NAMESPACE_ID` | the Namespace ID from step 1 |
   | `ADMIN_CHAT_ID` | Mode A: your numeric uid; Mode B: the private group `-100…` id |

   Then click **Retry deployment** under **Deployments** (or push a commit). At build time the script substitutes the placeholder id and empty values in `wrangler.toml`, then hands over to `npx wrangler deploy`.
   - Any other `[vars]` key (`LINK_POLICY`, `KEYWORDS_LOCAL`, `RATE_LIMIT`, `VERIFY`, …) can be overridden the same way with a Build variable of the same name; unset ones keep the defaults in the file.
   - Build variables exist only during the build; the runtime variables that end up on the Worker come from the rendered `wrangler.toml` and can be checked under **Settings → Variables and Secrets** after deploying.
4. **Add the two secrets**  
   **Settings → Variables and Secrets → Add**: `BOT_TOKEN` and `WEBHOOK_SECRET`, both of type **Secret**. Save, then click **Deploy** (or push a commit). Do not add or edit plain-text variables in the dashboard afterwards — the next build overwrites them from `wrangler.toml`.
5. **Register the webhook**: see step 4 below.

When upstream changes: open your fork on GitHub and click **Sync fork → Update branch** (or `git merge upstream/main` locally). The fork has no modifications to tracked files, so nothing conflicts, and the resulting push triggers a redeploy automatically.

<details>
<summary><b>Option 2: commit personal values into <code>wrangler.toml</code></b></summary>

1. Create the KV namespace as above and copy its Namespace ID.
2. Edit `wrangler.toml` in the repo and commit (or edit it on GitHub):

   ```toml
   [[kv_namespaces]]
   binding = "STATE"
   id = "paste the Namespace ID here"

   [vars]
   ADMIN_CHAT_ID = "123456789"   # Mode A: your uid; Mode B: the -100… group id
   ```

   Adjust other `[vars]` as needed; anything omitted uses the code defaults. **Never put `BOT_TOKEN` or `WEBHOOK_SECRET` in this file.**  
   (Neither the KV namespace id nor `ADMIN_CHAT_ID` is a credential, so committing them is safe. If you would rather not publish your uid, delete the `ADMIN_CHAT_ID` line from `[vars]` and add it in the dashboard as a Text variable instead — the same name cannot exist in both places.)
3. **Import the repository** with **Build command** left empty and **Deploy command** at its default; handle the Worker name conflict as in Option 1.
4. Add the two secrets as in step 4 of Option 1, then register the webhook (step 5).

</details>

> **Why not "import the repo → bind KV in the dashboard → add variables → redeploy"?**  
> That is the usual order for a purely dashboard-created Worker, and it applies to 3.3. Once a Git repo is connected, though, the build runs `npx wrangler deploy`, which treats the `wrangler.toml` in the build directory as the source of truth:
> - the KV binding in the repo holds a placeholder id, so the very first build fails on an invalid id;
> - even if you bind KV, add variables and click Deploy in the dashboard to get it running, the next `git push` build lets wrangler overwrite those **plain-text variables**, and a KV binding added only in the dashboard is not kept either (**Secrets are untouched** and persist).
>
> So on the Git route, either inject the values at build time via Option 1's Build variables, or write them into the file as in Option 2. If you prefer the click-through order, use 3.3 (no repo link): create KV → create Worker and paste code → bind KV → add variables and secrets → Deploy.

#### 3.2 With the Wrangler CLI

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npm install -g wrangler        # or prefix every command with npx
wrangler login

# create KV, note the returned Namespace ID
wrangler kv namespace create STATE

# render a local config that stays out of git (wrangler.local.toml is gitignored)
KV_NAMESPACE_ID="returned id" ADMIN_CHAT_ID="your uid or group id" \
  CONFIG_OUT=wrangler.local.toml node scripts/render-config.mjs

wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET     # e.g. openssl rand -hex 24

wrangler deploy --config wrangler.local.toml
```

Later updates are just:

```bash
git pull --ff-only && wrangler deploy --config wrangler.local.toml
```

The working tree stays clean, so there are never merge conflicts. To change `[vars]`, re-render with different environment variables or edit `wrangler.local.toml` directly (it is not tracked).  
You can also skip the script and put the id and `ADMIN_CHAT_ID` straight into the repo's `wrangler.toml` and run `wrangler deploy` — fine if you do not plan to `git pull` again.

#### 3.3 With the dashboard, pasting the code (no CLI, no repo link)

Everything happens in the browser. Note that this deployment **does not read `wrangler.toml`** in your repo: bindings, variables and secrets are configured in the dashboard instead, and any variable you skip falls back to the defaults in the code.

1. **Create a KV namespace**  
   **Storage & Databases → KV** (labelled *Workers KV* in some layouts) → **Create instance**, any name such as `tg-feedback-bot-state`. You will bind it as `STATE` in step 3.
2. **Create the Worker and paste the code**  
   **Workers & Pages** → **Create application** → **Start with Hello World!** → *Get started* → choose a name (e.g. `tg-feedback-bot`) → **Deploy**.  
   Then open **Edit code** (some layouts drop you into the online editor automatically), select all and delete the template, paste the full contents of `worker.js` (copy it via GitHub's **Raw** button, not the rendered page), and click **Deploy**.
3. **Bind the KV namespace**  
   In the Worker: **Settings → Bindings → Add → KV namespace**. **Variable name** must be exactly `STATE`, and pick the namespace from step 1. Save, then click **Deploy** to apply.
4. **Add variables and secrets**  
   **Settings → Variables and Secrets → Add**:

   | Name | Type | Value |
   |---|---|---|
   | `ADMIN_CHAT_ID` | Text | value from step 2 (your uid, or a private group `-100…` id) |
   | `BOT_TOKEN` | Secret | token from BotFather |
   | `WEBHOOK_SECRET` | Secret | a random string you generate (any password manager) — reuse the same value when registering the webhook |

   Add other variables (`BLOCK_FORWARD`, `LINK_POLICY`, `VERIFY`, …) as Text if you need them; skipped ones use the defaults. Click **Deploy** again when done.
5. **Register the webhook**: follow step 4 below (it includes a browser-only option).

> **Updating later**: this route is not linked to the repository, so after the repo changes you must re-paste `worker.js` and **Deploy**. Every binding, variable or secret change also requires clicking **Deploy** to take effect. Switch to 3.1 to avoid that.

### 4. Register the webhook

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="same value as the secret above"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
```

<details>
<summary>No terminal? Register the webhook from the browser address bar</summary>

Open this URL in a **private/incognito window** (the token shows up in browser history otherwise), replacing the placeholders:

```text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<WORKER_HOST>&secret_token=<WEBHOOK_SECRET>&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D
```

`allowed_updates` may be omitted (the default receives everything except membership updates; extra types are ignored by the code). `secret_token` must match `WEBHOOK_SECRET` exactly. A response of `"ok":true` means success. Windows 10/11 and macOS ship with `curl`, so prefer the command above when a terminal is available.

</details>

Expect `"ok":true`. Check with `getWebhookInfo`. Then verify according to your mode:

- Mode A: from another Telegram account, send `/start`, solve the captcha, send a message. It should appear in your private chat with the bot; reply to it and the user should receive your answer.
- Mode B: in the admin group, reply to the relayed message or type in the user's topic; the user should receive your answer.

### 5. Migrating from Livegram

A bot token can only have one consumer. Unbind the bot in `@LivegramBot`, or `/revoke` in `@BotFather` and update `BOT_TOKEN`. Then drop the old webhook and register the new one:

```bash
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
```

## Configuration

Variables live in `wrangler.toml` under `[vars]` (read by both 3.1 and 3.2). With the Git route, prefer leaving the tracked file alone and overriding via same-named **Build variables** in Workers Builds (`scripts/render-config.mjs` writes them in at build time); with the local CLI, render an untracked `wrangler.local.toml` via `CONFIG_OUT`. Secrets (`BOT_TOKEN`, `WEBHOOK_SECRET`) go in `wrangler secret` or dashboard Secrets. A manual dashboard paste deployment (3.3) does not read `wrangler.toml`: add variables under **Settings → Variables and Secrets** instead; anything you omit falls back to the defaults below.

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
| `VERIFY` | `on` | First-time captcha, `off` disables |
| `VERIFY_TTL_DAYS` | `30` | Verification validity in days |
| `VERIFY_MAX_FAILS` | `3` | Wrong answers before lockout |
| `VERIFY_LOCK_MIN` | `60` | Lockout length in minutes |
| `DUP_THRESHOLD` | `3` | Distinct users sending the same text before it goes to review; `0` disables |
| `MEDIA_BLOCK` | empty | Blocked media kinds, comma separated: `photo,video,animation,document,audio,voice,video_note,sticker` |

<details>
<summary>Minimal config for Mode A (private chat)</summary>

```toml
[vars]
ADMIN_CHAT_ID = "123456789"   # your own uid, from @userinfobot
BLOCK_FORWARD = "drop"
LINK_POLICY = "review"
BLOCK_VIA_BOT = "1"
VERIFY = "on"
MEDIA_BLOCK = "sticker"
```

```bash
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
```

</details>

<details>
<summary>Minimal config for Mode B (private group with topics)</summary>

```toml
[vars]
ADMIN_CHAT_ID = "-1001234567890"
ADMIN_IDS = "123456789"       # only you can operate; empty means anyone in the group
TOPICS = "auto"
BLOCK_FORWARD = "drop"
LINK_POLICY = "review"
BLOCK_VIA_BOT = "1"
VERIFY = "on"
MEDIA_BLOCK = "sticker"
```

</details>

## Admin commands

Send them in the admin side (your private chat with the bot, or the admin group). You may also **reply to a relayed message**, or send inside **the user's topic** (Mode B only); the target user is resolved automatically and `uid` is optional.

| Command | Description |
|---|---|
| `/ban [uid]` | Ban a user; all their later messages, commands included, are silently ignored |
| `/unban [uid]` | Remove the ban |
| `/trust [uid]` | Permanently trust the user, skipping the captcha |
| `/reset [uid]` | Clear trust and verification so the user solves the captcha again |
| `/info [uid]` | Show nickname, ban state, verification state, bound topic id (`-` in private mode) |
| `/stats` | Today's (UTC+8) pass / review / drop counts and top block reasons |
| `/addkw <word>` | Append to the dynamic keyword list; `/addkw re:pattern` adds a regex |
| `/delkw <word>` | Remove a dynamic keyword |
| `/listkw` | Show env keyword count, remote cache size and dynamic list |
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
| `vf:{uid}` | Wrong-answer counter and lockout | 3 days |
| `rl:{uid}` | Rate-limit window counter | ~2 minutes |
| `kw` / `kwc` | Dynamic keywords / remote wordlist cache | forever / 7 days |
| `dup:{hash}` | Duplicate-text tracker | 1 day |
| `st:{YYYY-MM-DD}` | Daily stats | 8 days |

**Quota note**: the Cloudflare KV free tier allows 1,000 writes per day. Each relayed message costs roughly 4–5 writes (rate window, stats, first nickname cache, and the non-topic message map; enabling Topics in Mode B saves one map write). That comfortably covers roughly **200–250 messages per day**. Beyond that, upgrade to the Workers paid plan (KV writes $0.50 / million) or swap `STATE` for D1 / Upstash.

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
<summary><b>Mode A: typing in the private chat does nothing</b></summary>

In private mode the bot cannot tell who a fresh message is meant for, so you **must use Telegram's Reply**: long-press / right-click the relayed user message → Reply → type. A brand new message is ignored without an error. Also verify `ADMIN_CHAT_ID` holds your numeric uid (not the bot's id, no `-100` prefix); send `/id` to the bot to check the reported `chat_id`.
</details>

<details>
<summary><b>Mode A: two people should handle messages</b></summary>

A private chat maps to one account. For shared handling switch to Mode B: create a private group, add members and the bot, and set `ADMIN_CHAT_ID` to the group id.
</details>

<details>
<summary><b>The bot never responds (user side)</b></summary>

Check the Worker logs with `wrangler tail`, or **Logs → Begin log stream** in the dashboard. If no request arrives at all, the webhook is not registered or `WEBHOOK_SECRET` does not match the `secret_token` given to `setWebhook` (the Worker answers 403). Verify with `getWebhookInfo` that `url` is right and `last_error_message` is empty.
</details>

<details>
<summary><b>Dashboard deploy: changed a variable or re-pasted the code, but nothing changed</b></summary>

Changes made in the dashboard (code in the online editor, KV bindings, variables and secrets under **Settings**) only take effect after you click **Deploy** — saving alone does nothing. Also make sure you pasted the complete `worker.js` (not the GitHub HTML page) and that the KV binding's **Variable name** is exactly `STATE`.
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

Passing the captcha does not replay earlier messages; ask the user to send it again. Then check `/stats` for reason distribution and `/info <uid>` for the user's state (was `/reset` used, did a keyword or rate limit hit).
</details>

<details>
<summary><b>Can one Worker host two bots or role-based admins?</b></summary>

One Worker instance serves one bot and one admin side (one private chat or one group). Multi-bot hosting and role hierarchies are out of scope; deploy one Worker per bot.
</details>

## Security notes

- **Webhook validation**: with `WEBHOOK_SECRET` set, requests without the correct header get a 403. Keep it set.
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
