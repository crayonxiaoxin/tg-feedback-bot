<div align="center">

# tg-feedback-bot

**运行在 Cloudflare Workers 上的 Telegram 双向私聊机器人，Livegram 的自托管替代品，默认拦截转发广告。**

用户发消息 → 机器人转发到你的管理群 → 你回复 → 用户收到回信。全程不暴露你的账号，无服务器、零依赖、单一文件。

[English](README.en.md) · 简体中文

[![License](https://img.shields.io/github/license/crayonxiaoxin/tg-feedback-bot?color=blue)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram%20Bot%20API-7.0%2B-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Dependencies](https://img.shields.io/badge/dependencies-0-success)](package.json)
[![Tests](https://img.shields.io/badge/tests-37%20passing-success)](tests)
[![Stars](https://img.shields.io/github/stars/crayonxiaoxin/tg-feedback-bot?style=social)](https://github.com/crayonxiaoxin/tg-feedback-bot/stargazers)

</div>

---

## 为什么是它

官方 Livegram 能把私聊转给你，但对**转发广告、推广链接、群发文案**没有任何拦截能力，也没有开关注释或日志。`tg-feedback-bot` 把"过滤"放在转发之前，并且所有判定都是可读、可测的纯函数：

- **转发即拦截**：优先识别 `forward_origin`（含隐藏来源、旧版 `forward_from*` 字段），从源头挡掉频道/用户转发。
- **不止拦截转发**：`via_bot`、链接与 `@mention`、归一化关键词、频率限制、算术验证、重复文案共六层兜底。
- **可解释**：每条消息的处置结果都带原因码，`/stats` 直接看当日拦截分布；日志只记原因不存正文。
- **可测试**：`inspect()` 是纯函数，`npm test` 覆盖 20 条规则用例 + 17 步端到端冒烟。
- **自托管、无锁定**：单个 `worker.js`（约 880 行），只依赖 Cloudflare KV，MIT 许可。

## 目录

- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [快速开始](#快速开始)
- [配置项](#配置项)
- [管理员命令](#管理员命令)
- [待审工作流](#待审工作流)
- [数据模型与 KV 配额](#数据模型与-kv-配额)
- [本地开发与测试](#本地开发与测试)
- [常见问题](#常见问题)
- [安全说明](#安全说明)
- [已知限制与路线图](#已知限制与路线图)
- [贡献](#贡献)
- [许可](#许可)

## 功能特性

| 模块 | 能力 |
|---|---|
| 消息接收 | 用户私聊的文本、图片、视频、文件、语音、贴纸等全部媒体类型 |
| 消息转发 | `copyMessage` 原样转发到管理群，隐藏用户端与管理员端的账号信息；论坛群自动为每个用户创建独立 topic |
| 三态处置 | `pass` 放行、`review` 待审（带 `✅ 放行` / `🚫 拉黑` 按钮）、`drop` 静默丢弃，逐条计数 |
| 管理员回复 | 回复转发消息，或在用户话题内直接发言，`copyMessage` 回传给用户 |
| 入口风控 | 转发消息、`via_bot`、媒体类型开关、链接/提及/手机号、关键词（归一化 + 正则）、频率限制、算术验证、重复文案 |
| 首次验证 | 本地生成四选一算术题，800ms 内点击判为脚本；答错 3 次锁定 1 小时；通过后 30 天免验证 |
| 关键词 | `KEYWORDS_LOCAL` 环境变量、`/addkw` 动态词表、`BLOCKLIST_URL` 远程词表（15 分钟懒刷新、KV 缓存 7 天） |
| 管理命令 | `/ban` `/unban` `/trust` `/reset` `/info` `/stats` `/addkw` `/delkw` `/listkw` `/id` `/help` |
| 安全 | 校验 `X-Telegram-Bot-Api-Secret-Token` 请求头；管理员操作仅限 `ADMIN_CHAT_ID`；`ADMIN_IDS` 可细分管理员 |
| 运行环境 | Cloudflare Workers 免费套餐 + KV，无需服务器、数据库或外部 API |

## 工作原理

```mermaid
flowchart TD
    U["用户私聊消息"] --> BAN{"已封禁?"}
    BAN -- "是" --> DROP["静默丢弃并计数"]
    BAN -- "否" --> CMD{"是 /start ?"}
    CMD -- "是" --> START["回欢迎语 / 重发验证题"]
    CMD -- "否" --> RATE{"频率限制<br/>默认 45 条 / 60 秒"}
    RATE -- "超限" --> DROP
    RATE -- "正常" --> VER{"已验证?"}
    VER -- "否" --> CH["发送算术验证题"]
    VER -- "是" --> INSPECT["inspect() 静态规则层<br/>转发 / via_bot / 媒体 / 链接 / 关键词"]
    INSPECT -- "drop" --> DROP
    INSPECT -- "review" --> REV["待审卡片<br/>✅ 放行 · 🚫 拉黑"]
    INSPECT -- "pass" --> DUP{"重复文案?<br/>≥3 个不同用户发送"}
    DUP -- "是" --> REV
    DUP -- "否" --> PASS["copyMessage 到管理群<br/>话题模式: 每用户独立 topic"]
    PASS --> REPLY["管理员回复"]
    REPLY --> BACK["copyMessage 发回用户"]
```

### 风控层级

判定按成本从低到高逐层执行，任一层命中即返回，不再继续：

| # | 层级 | 检测内容 | 默认动作 | 开关 |
|---|---|---|---|---|
| 1 | 黑名单 | `bn:{uid}` 存在 | `drop` | `/ban` `/unban` |
| 2 | 频率 | 每用户每 `RATE_WINDOW` 秒最多 `RATE_LIMIT` 条；超限只提示一次 | `drop` | `RATE_LIMIT` / `RATE_WINDOW` |
| 3 | 验证 | 首次使用需完成算术题；`VERIFY_TTL_DAYS` 天过期 | 发题不转发 | `VERIFY` / `VERIFY_TTL_DAYS` |
| 4 | 转发 | `forward_origin`、`forward_from`、`forward_from_chat`、`forward_sender_name`、`forward_date` | `drop` | `BLOCK_FORWARD=drop\|review\|off` |
| 5 | 机器人来源 | 消息带 `via_bot`（经内联或第三方 bot 发送） | `drop` | `BLOCK_VIA_BOT=1\|0` |
| 6 | 媒体 | 命中的媒体类型（`photo`、`video`、`sticker` 等） | `drop` | `MEDIA_BLOCK` |
| 7 | 链接 | `url` / `text_link` / `mention` / `phone_number` 实体，或域名、`t.me`、`@username` 正则 | `review` | `LINK_POLICY=review\|drop\|off` |
| 8 | 关键词 | 本地词 + 动态词 + 远程词表，归一化后匹配；`re:` 前缀按正则匹配原文 | `drop` | `KEYWORDS_LOCAL` / `/addkw` / `BLOCKLIST_URL` |
| 9 | 重复文案 | 归一化后长度 ≥ 8 的文本，被 `DUP_THRESHOLD` 个不同用户发送 | `review` | `DUP_THRESHOLD`（`0` 关闭） |
| 10 | 放行 | 以上均未命中 | `pass` | — |

> 归一化流程：`NFKC` 折叠 → 去除零宽/方向控制字符 → 去除变体选择符 → 去除 emoji → 转小写 → 去除空白。用于绕过词表的"加\u200bV""加 V""加⚡V"都会被折叠成同一串。

## 快速开始

前置条件：一个 Cloudflare 账号、[`Node.js 18+`](https://nodejs.org/)、一个 Telegram bot。

### 1. 准备 Bot 与管理群

1. 在 `@BotFather` 发送 `/newbot`，拿到 **BOT_TOKEN**。
2. **关闭 Group Privacy**：`/mybots` → 选择你的 bot → *Bot Settings* → *Group Privacy* → *Turn off*。  
   否则管理员在群里直接输入内容时，机器人收不到这条消息，只能回复机器人转发的消息。
3. 建一个**私有群**作为管理收件箱。推荐在群设置里开启 **Topics**，然后把机器人设为管理员并授予 *Manage Topics* 权限，效果是每个用户自动拥有独立话题。
4. 获取群的 chat id（以 `-100` 开头）：把 `@RawDataBot` 或 `@getidsbot` 拉进群，或部署后直接在群里发 `/id`。

> 也可以用自己的私聊当管理端（`ADMIN_CHAT_ID` 填自己的 uid），但该私聊就只作为管理员端使用，不能再当作用户端。

### 2. 部署 Worker

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npm install -g wrangler        # 或者全程使用 npx wrangler
wrangler login

# 创建 KV，把返回的 id 填进 wrangler.toml 的 [[kv_namespaces]] 段
wrangler kv namespace create STATE

# 把 wrangler.toml 中的 ADMIN_CHAT_ID 填为第 1 步拿到的群 id

wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET     # 可用 openssl rand -hex 24 生成

wrangler deploy
```

### 3. 绑定 Webhook

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="与刚才 secret 相同的值"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
```

返回 `"ok":true` 即成功。确认状态：

```bash
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
```

然后给机器人发 `/start`：会先收到欢迎语和一道算术题，答对后重新发送消息即可进入转发流程。

<details>
<summary>不使用 CLI，在 Cloudflare Dashboard 中部署</summary>

1. *Workers & Pages* → *Create Worker*，把 `worker.js` 的内容粘贴进去并保存部署。
2. *Settings* → *Bindings* 添加 KV namespace，变量名填 `STATE`。
3. *Settings* → *Variables and Secrets* 添加 `BOT_TOKEN`、`WEBHOOK_SECRET`（加密类型）和 `ADMIN_CHAT_ID`。
4. 按第 3 步绑定 Webhook。

</details>

### 4. 从 Livegram 迁移

同一个 bot token 只能有一个消费者（webhook 或 `getUpdates`），迁移前先切断旧链路：

1. 在 `@LivegramBot` 中解绑你的 bot；或在 `@BotFather` 用 `/revoke` 换发新 token 并同步更新 `BOT_TOKEN`。
2. 清理旧 webhook：

   ```bash
   curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
   ```

3. 执行上面的 `setWebhook`。

## 配置项

所有变量都可以写在 `wrangler.toml` 的 `[vars]` 中；敏感变量（`BOT_TOKEN`、`WEBHOOK_SECRET`）用 `wrangler secret put` 管理。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BOT_TOKEN` | — | **必填**（secret）。BotFather 颁发的 token |
| `ADMIN_CHAT_ID` | — | **必填**。管理员群或私聊的 chat id；只有这个 chat 内的消息会被当成管理员操作 |
| `WEBHOOK_SECRET` | — | 建议设置（secret）。校验请求头 `X-Telegram-Bot-Api-Secret-Token`；未设置时不校验 |
| `ADMIN_IDS` | 空 | 逗号分隔的管理员 uid；留空表示管理群内所有成员都可操作，可防止群内其他人误操作 |
| `TOPICS` | `auto` | `auto` 通过 `getChat.is_forum` 自动检测并发起缓存；`on` / `off` 强制开关 |
| `BLOCK_FORWARD` | `drop` | 转发消息处置：`drop` 丢弃 / `review` 转待审 / `off` 不处理 |
| `BLOCK_VIA_BOT` | `1` | `1` 拦截经其它 bot 发送的消息，`0` 放行 |
| `LINK_POLICY` | `review` | 链接、`@mention`、手机号的处置：`review` / `drop` / `off` |
| `KEYWORDS_LOCAL` | 空 | 本地关键词，逗号或换行分隔；`re:正则` 形式按正则匹配原文 |
| `BLOCKLIST_URL` | 空 | 远程词表地址，支持每行一词的纯文本、JSON 数组或 `{"words":[]}`；15 分钟懒刷新，KV 缓存 7 天，拉取失败沿用缓存 |
| `RATE_LIMIT` | `45` | 每用户每个窗口内允许的消息数 |
| `RATE_WINDOW` | `60` | 频率窗口长度（秒） |
| `VERIFY` | `on` | 首次验证开关，`off` 关闭 |
| `VERIFY_TTL_DAYS` | `30` | 验证通过后的有效期（天） |
| `VERIFY_MAX_FAILS` | `3` | 连续答错多少次触发锁定 |
| `VERIFY_LOCK_MIN` | `60` | 锁定时长（分钟） |
| `DUP_THRESHOLD` | `3` | 同一段文案被多少不同用户发送后转待审；`0` 关闭 |
| `MEDIA_BLOCK` | 空 | 禁止的媒体类型，逗号分隔：`photo,video,animation,document,audio,voice,video_note,sticker` |

<details>
<summary>推荐的最小可用配置</summary>

```toml
[vars]
ADMIN_CHAT_ID = "-1001234567890"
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

## 管理员命令

在管理员群中发送；也可以**回复某条转发的消息**，或在**该用户的话题内**发送，此时会按对应关系找到用户，无需填写 uid。

| 命令 | 说明 |
|---|---|
| `/ban [uid]` | 封禁用户，之后其所有消息（含命令）静默忽略 |
| `/unban [uid]` | 解除封禁 |
| `/trust [uid]` | 永久信任，跳过验证 |
| `/reset [uid]` | 清除信任与验证状态，下次需重新答题 |
| `/info [uid]` | 查看昵称、封禁状态、验证状态、绑定的话题 ID |
| `/stats` | 当日（UTC+8）放行 / 待审 / 拦截数量及拦截原因 Top |
| `/addkw <词>` | 向动态词表追加关键词；`/addkw re:正则` 添加正则规则 |
| `/delkw <词>` | 从动态词表删除关键词 |
| `/listkw` | 查看环境变量词数、远程词表缓存条数、动态词表内容 |
| `/id` | 回显当前 `chat_id` / `thread_id` / `user_id`，首次配置时用 |
| `/help` | 命令列表与用法提示 |

用户侧只识别 `/start`，其余 `/xxx` 一律静默丢弃，不会打扰管理员。

## 待审工作流

命中 `review` 的消息不会混入放行消息流，而是单独生成一张带按钮的卡片发到管理群（话题模式下发到对应用户的话题）：

```text
⚠️ 待审 · 原因: link
👤 Alice (ID: 1001)
[✅ 放行]  [🚫 拉黑]
—— 下方为原消息 copy ——
```

- 点击按钮后按钮区被替换为 `✅ 已放行 1001` / `🚫 已拉黑 1001`，避免重复点击。
- `🚫 拉黑` 会写入封禁标记，该用户之后的消息全部静默忽略。
- 回调来源做了双重校验：必须来自管理员群，且操作者在 `ADMIN_IDS` 白名单内（白名单为空时视为群内所有管理员）。

## 数据模型与 KV 配额

所有状态都存在绑定名为 `STATE` 的 KV namespace 中：

| 键 | 内容 | TTL |
|---|---|---|
| `forum` | 管理群是否为论坛群 | 1 天 |
| `mp:{chat}:{msg}` | 非话题模式：管理员消息 id → 用户 uid 映射 | 30 天 |
| `tp:{uid}` / `tu:{chat}:{thread}` | 话题模式：用户 ↔ 话题双向映射 | 180 天 |
| `un:{uid}` | 用户昵称缓存 | 180 天 |
| `v:{uid}` | 验证过期时间戳 | 按 `VERIFY_TTL_DAYS` |
| `tr:{uid}` / `bn:{uid}` | 永久信任 / 封禁标记 | 永久 |
| `chl:{uid}` | 当前验证题答案、token 与过期时间 | 11 分钟 |
| `vf:{uid}` | 答错计数与锁定时间 | 3 天 |
| `rl:{uid}` | 频率限制窗口计数 | 约 2 分钟 |
| `kw` / `kwc` | 动态词表 / 远程词表缓存 | 永久 / 7 天 |
| `dup:{hash}` | 重复文案去重记录 | 1 天 |
| `st:{YYYY-MM-DD}` | 当日统计 | 8 天 |

**配额提示**：Cloudflare KV 免费额度为每天 **1,000 次写入**。每条放行消息大约产生 4–5 次写入（频率窗口、统计、首次昵称缓存、以及非话题模式的消息映射；话题模式会少一次映射写入），因此日均 **200–250 条消息以内**无需付费。超出后可升级 Workers 付费计划（KV 写入 $0.50 / 百万次），或将 `STATE` 替换为 D1 / Upstash 等存储。

## 本地开发与测试

```bash
npm test
```

| 测试 | 内容 |
|---|---|
| `tests/run.mjs` | 20 条 `inspect()` 纯函数用例：普通转发、隐藏来源转发、旧版字段、`via_bot`、媒体类型、链接与提及、归一化绕过、关键词与正则、层级优先级 |
| `tests/smoke.mjs` | 17 步端到端冒烟：桩掉 Telegram API 与 KV，串起「验证 → 放行 → 转发 → 待审 → 回复 → 封禁 → 统计 → 动态词表」完整链路 |

修改规则、词表或判定顺序时请先跑一遍测试。新增规则建议同时补充用例，并保持 `inspect()` 无副作用。

仓库结构：

```text
.
├── worker.js            # 全部运行逻辑（单文件 Worker）
├── wrangler.toml        # Workers 配置、KV 绑定与变量说明
├── tests/
│   ├── run.mjs          # 规则单元测试
│   └── smoke.mjs        # 端到端冒烟测试
├── package.json         # 仅用于 npm test，无运行时依赖
├── README.md / README.en.md
├── CONTRIBUTING.md
└── LICENSE
```

## 常见问题

<details>
<summary><b>给机器人发消息完全没反应</b></summary>

先看 Worker 日志：`wrangler tail`。若日志里连请求都没有，说明 Webhook 未生效或 `WEBHOOK_SECRET` 与 `setWebhook` 的 `secret_token` 不一致（此时 Worker 返回 403）。用 `getWebhookInfo` 确认 `url` 正确且 `last_error_message` 为空。
</details>

<details>
<summary><b>管理员群里直接打字，用户收不到，机器人也没反应</b></summary>

两个条件要同时满足：

1. 机器人已**关闭 Group Privacy**（或把机器人设为群管理员），否则收不到群内普通消息。
2. 该消息必须是**回复机器人转发的消息**，或位于**该用户的话题**内。机器人只通过这些关联确定回复对象，不会把群里聊天内容误发给用户。
</details>

<details>
<summary><b>话题模式没有为每个用户创建 topic</b></summary>

确认管理群是超级群且在群设置中开启了 Topics；机器人需要管理员权限并勾选 *Manage Topics*；`TOPICS` 没有被设为 `off`。`TOPICS=auto` 会把 `getChat.is_forum` 结果缓存 1 天，改完群设置后可等待缓存过期，或临时设为 `on`。
</details>

<details>
<summary><b>Worker 返回 500 或 403</b></summary>

- `500 missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID`：KV 绑定名不是 `STATE`，或缺少 `BOT_TOKEN` / `ADMIN_CHAT_ID`。
- `403 forbidden`：请求头 `X-Telegram-Bot-Api-Secret-Token` 与 `WEBHOOK_SECRET` 不一致。
</details>

<details>
<summary><b>用户答对了验证题，消息还是没转发</b></summary>

验证通过后不会自动补发之前的消息，需要用户重新发送。另外检查是否命中后续规则：`/stats` 查看拦截原因分布，`/info <uid>` 查看该用户状态（是否被 `/reset`、是否命中关键词或频率限制）。
</details>

<details>
<summary><b>能同时接两个 bot 或做多管理员分级吗</b></summary>

一个 Worker 实例对应一个 bot、一个管理群，不支持多 bot 托管与分级权限。多个 bot 需要各自部署一份。
</details>

## 安全说明

- **Webhook 校验**：设置 `WEBHOOK_SECRET` 后，所有不带正确 `X-Telegram-Bot-Api-Secret-Token` 的请求直接返回 403。建议始终设置。
- **管理员边界**：仅 `ADMIN_CHAT_ID` 对应的 chat 视为管理员端；设置 `ADMIN_IDS` 后，其他群成员发送的命令与回调会被忽略或拒绝。
- **回复对象校验**：`/ban` `/info` 等命令通过话题映射或消息映射定位用户；验证回调校验 `from.id` 与目标用户一致，避免他人代答；待审回调校验来源 chat 与操作者。
- **不存储敏感内容**：KV 只保存计数、映射、哈希（重复文案用 `cyrb53` 只存摘要）与昵称缓存，日志不写入消息正文。
- **凭据管理**：`BOT_TOKEN` 与 `WEBHOOK_SECRET` 只放在 `wrangler secret`（或本地未提交的 `.dev.vars`），`.gitignore` 已排除 `.dev.vars` 与 `.wrangler/`。不要把 token 写进 `wrangler.toml` 或提交到仓库。

## 已知限制与路线图

**限制**

- 不读取图片中的文字，图片里的小字广告无法识别（OCR 不在范围内）。
- 用户**复制粘贴**的纯文本广告没有 `forward_origin`，只能依赖链接、关键词、重复文案与验证兜底。
- 关键词是规则匹配，广告主换词、拆字、换 emoji 需要持续维护词表；建议结合 `/stats` 每周复盘一次。
- 免费额度下没有并发去重保护：同一新用户的第一条消息并发时理论上可能创建两个 topic，概率极低，可手动关闭多余话题。
- 不提供多 bot 托管、管理员权限分级、消息编辑/撤回同步。

**路线图**

- [x] 转发 / `via_bot` / 链接 / 关键词 / 频率 / 验证 / 重复文案七层风控
- [x] 待审卡片（放行 / 拉黑）
- [x] 论坛话题模式与双向映射
- [x] 动态词表与远程词表缓存
- [x] 纯函数判定与自动化测试
- [ ] D1 / Upstash 存储适配，突破 KV 写入额度
- [ ] 图片 OCR（可选接入）
- [ ] 多管理员角色与操作审计
- [ ] Web 面板（统计与词表管理）

## 贡献

欢迎提交 Issue 与 Pull Request。提交前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，并确保 `npm test` 全部通过。如果你使用了本项目并发现了新的广告规避手法，欢迎附上脱敏后的样例文本提 Issue，这是最有价值的反馈。

## 许可

本项目基于 [MIT License](LICENSE) 开源。

## 致谢

- 设计思路参考 [Livegram Bot](https://t.me/LivegramBot) 的双向私聊模型。
- 同类开源项目：[jikssha/telegram_private_chatbot](https://github.com/jikssha/telegram_private_chatbot)、[oldfriendme/Minigram](https://github.com/oldfriendme/Minigram)、[moistrr/TGbot](https://github.com/moistrr/TGbot)，在此一并致谢。
