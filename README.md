<div align="center">

<img src="assets/logo.png" alt="tg-feedback-bot logo" width="140">

# tg-feedback-bot

**运行在 Cloudflare Workers 上的 Telegram 双向私聊机器人，Livegram 的自托管替代品，默认拦截转发广告。**

用户发消息 → 机器人转发到你的私聊或管理群 → 你回复 → 用户收到回信。全程不暴露你的账号，无服务器、零依赖、单一文件。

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

官方 Livegram 能把私聊转给你，但对**转发广告、推广链接、群发文案**没有任何拦截能力，也没有开关或日志。`tg-feedback-bot` 把"过滤"放在转发之前，并且所有判定都是可读、可测的纯函数：

- **转发即拦截**：优先识别 `forward_origin`（含隐藏来源、旧版 `forward_from*` 字段），从源头挡掉频道/用户转发。
- **不止拦截转发**：`via_bot`、链接与 `@mention`、归一化关键词、频率限制、算术验证、重复文案共六层兜底。
- **默认极简部署**：直接用你和机器人的私聊当管理端，不需要建群、不需要关 Group Privacy、不需要开 Topics。
- **可解释**：每条消息的处置结果都带原因码，`/stats` 直接看当日拦截分布；日志只记原因不存正文。
- **可测试**：`inspect()` 是纯函数，`npm test` 覆盖 25 条规则用例 + 39 步端到端冒烟。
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
| 管理端 | 默认是**与机器人的私聊**（`ADMIN_CHAT_ID` = 你的 uid）；也可换成**私有群**（`-100` 开头），多人协作或开启话题分区 |
| 消息转发 | `copyMessage` 原样转发，隐藏用户账号；管理员回复同样经 `copyMessage` 发回用户，双方都看不到对方是谁 |
| 话题分区 | 仅私有群模式：开启 Topics 后自动为每个用户创建独立 topic，双向映射，回复无需使用"回复"功能 |
| 三态处置 | `pass` 放行、`review` 待审（带 `✅ 放行` / `🚫 拉黑` 按钮）、`drop` 静默丢弃，逐条计数 |
| 管理员回复 | 私聊/群的普通模式：**回复**那条转发消息；话题模式：直接在用户话题内发言 |
| 入口风控 | 转发消息、`via_bot`、媒体类型开关、链接/提及/手机号、关键词（归一化 + 正则）、频率限制、算术验证、重复文案 |
| 首次验证 | 本地生成四选一算术题，800ms 内点击判为脚本；答错 3 次锁定 1 小时；通过后 30 天免验证 |
| 关键词 | `KEYWORDS_LOCAL` 环境变量、`/addkw` 动态词表、`BLOCKLIST_URL` 远程词表（15 分钟懒刷新、KV 缓存 7 天） |
| 管理命令 | `/stats` `/ban` `/unban` `/info` `/trust` `/reset` `/addkw` `/delkw` `/listkw` `/config` `/set` `/unset` `/id` `/help`；交互式设置中心、引导输入与二次确认，尽量免输入；打开 Worker 网址时自动注册命令菜单（管理端 13 条，普通用户仅 `/start`） |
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
    VER -- "是" --> INSPECT["inspect() 阶段一: 所有 drop 规则<br/>转发 / via_bot / 媒体 / 链接(drop) / 关键词"]
    INSPECT -- "命中 drop" --> DROP
    INSPECT -- "未命中" --> REVCHECK["inspect() 阶段二: review 规则<br/>转发(review) / 链接(review)"]
    REVCHECK -- "命中 review" --> REV["待审卡片<br/>✅ 放行 · 🚫 拉黑"]
    REVCHECK -- "pass" --> DUP{"重复文案?<br/>已有 3 个不同用户发过"}
    DUP -- "是" --> REV
    DUP -- "否" --> PASS["copyMessage 到管理端<br/>私聊 / 私有群 / 私有群话题"]
    PASS --> REPLY["管理员回复"]
    REPLY --> BACK["copyMessage 发回用户"]
```

### 风控层级

分两阶段判定：**先执行所有产出 `drop` 的规则**（按表中顺序，命中即返回），全部未命中后才执行产出 `review` 的规则；`review` 永远不会抢在 `drop` 前面。因此一条带链接/ `@mention` 的广告，只要命中关键词就会被直接丢弃，不会因为链接默认待审而漏进待审队列。

例如消息 `专做TG广告代发引流，咨询联系 @Ls1885` 在已添加 `引流` 关键词后：`@Ls1885` 触发 `link` 待审，但关键词触发 `kw` 硬拦截，最终结果为 `drop`（原因 `kw`）。

| # | 层级 | 检测内容 | 默认动作 | 开关 |
|---|---|---|---|---|
| 1 | 黑名单 | `bn:{uid}` 存在 | `drop` | `/ban` `/unban` |
| 2 | 频率 | 每用户每 `RATE_WINDOW` 秒最多 `RATE_LIMIT` 条；超限只提示一次 | `drop` | `RATE_LIMIT` / `RATE_WINDOW` |
| 3 | 验证 | 首次使用需完成算术题；`VERIFY_TTL_DAYS` 天过期 | 发题不转发 | `VERIFY` / `VERIFY_TTL_DAYS` |
| 4 | 转发 | `forward_origin`、`forward_from`、`forward_from_chat`、`forward_sender_name`、`forward_date` | `drop` | `BLOCK_FORWARD=drop\|review\|off` |
| 5 | 机器人来源 | 消息带 `via_bot`（经内联或第三方 bot 发送） | `drop` | `BLOCK_VIA_BOT=1\|0` |
| 6 | 媒体 | 命中的媒体类型（`photo`、`video`、`sticker` 等） | `drop` | `MEDIA_BLOCK` |
| 7 | 关键词 | 本地词 + 动态词 + 远程词表，归一化后匹配；`re:` 前缀按正则匹配原文 | `drop` | `KEYWORDS_LOCAL` / `/addkw` / `BLOCKLIST_URL` |
| 8 | 突发消息 | 双滑动窗口：短窗 `BURST_WINDOW` 秒内发到第 `BURST_LIMIT` 条（`burst`），中窗 `BURST_MID_WINDOW` 秒内发到第 `BURST_MID_LIMIT` 条（`burst_mid`），堵住刻意错开秒级连发的脚本；即使在验证有效期内也生效，硬拦截时同轮只给用户发一次中性提示，并可重置验证强制重验 | `drop` / `review` | `BURST_WINDOW` / `BURST_LIMIT` / `BURST_POLICY` / `BURST_MID_WINDOW` / `BURST_MID_LIMIT` / `BURST_MID_POLICY` / `BURST_RESET_VERIFY` / `BURST_NOTIFY` |
| 9 | 链接 | `url` / `text_link` / `mention` / `phone_number` 实体，或域名、`t.me`、`@username` 正则；`LINK_ALLOW` 中的域名/账号豁免 | `review` | `LINK_POLICY=review\|drop\|off` / `LINK_ALLOW` |
| 10 | 重复文案 | 归一化后长度 ≥ 8 的文本，已有 `DUP_THRESHOLD` 个不同用户发过时，下一个不同用户发送即触发 | `review` | `DUP_THRESHOLD`（`0` 关闭） |
| 11 | 放行 | 以上均未命中 | `pass` | — |

> 归一化流程：`NFKC` 折叠 → 去除零宽/方向控制字符 → 去除变体选择符 → 去除 emoji → 转小写 → 去除空白。用于绕过词表的"加\u200bV""加 V""加⚡V"都会被折叠成同一串。

## 快速开始

前置条件：一个 Cloudflare 账号、一个 Telegram bot。按 3.1 部署全程在浏览器完成，不需要本地安装 Node.js（3.2 的 CLI 路线和本地跑测试才需要 [`Node.js 18+`](https://nodejs.org/)）。

`ADMIN_CHAT_ID` 决定你把"管理端"放在哪里。两种模式共用同一份 Worker 代码，只在配置和日常操作方式上不同，按需要二选一即可：

| | 方式 A · 私聊（默认，推荐） | 方式 B · 私有群 |
|---|---|---|
| 适合 | 自己一个人管理 | 多人轮值、需要按用户分区 |
| 准备成本 | 填自己的数字 uid 即可 | 建群、拉机器人、关 Group Privacy |
| 日常回复 | 在私聊里**回复**那条转发消息 | 回复转发消息，或在用户话题内直接发言 |
| 消息组织 | 所有用户混在一个对话里，靠每条消息的身份标注区分 | 可让每个用户独占一个话题，互不干扰 |
| 额外配置 | 无 | 需群 ID（`-100` 开头）、Topics、机器人管理权限 |

### 1. 创建 Bot

在 `@BotFather` 发送 `/newbot` 按提示创建，保存返回的 **BOT_TOKEN**。

- 方式 A（私聊）到这里就够了，**不需要改 Group Privacy**（隐私模式只影响群聊）。
- 方式 B（私有群）继续做完下面第 2 步的方式 B，那一步会要求关闭它。

### 2. 获取 ADMIN_CHAT_ID

#### 方式 A · 私聊作为管理端（默认）

1. 获取你自己的 Telegram 数字 uid：给 `@userinfobot` 发任意消息，返回的 `Id` 即 uid（例如 `123456789`）。
2. 把这个数字填进 `ADMIN_CHAT_ID`（纯数字，没有 `-100` 前缀）。
3. 部署并绑定 Webhook 后，**用你自己的账号直接给机器人发消息**（或发 `/id` 核对返回的 `chat_id` 是否与填的一致）。之后所有用户消息都会以机器人消息的形式出现在**你和机器人的这个私聊**里。
4. 回复时，**长按 / 右键那条转发消息 → 回复**，输入内容发送，用户就会收到你的回复。

> **注意**
> - 这个私聊从此只当管理端：你直接发的新消息不会被当作回复（机器人会回一条提示，不会转发给任何用户）；**必须使用"回复"**。
> - 该私聊不能同时当普通用户端，测试请用另一个账号或让朋友发消息。
> - 不需要话题，`TOPICS` 保持默认 `auto` 即可（私聊会被自动识别为非论坛）。

#### 方式 B · 私有群作为管理端（可选）

1. **关闭 Group Privacy**：`@BotFather` → `/mybots` → 选择你的 bot → *Bot Settings* → *Group Privacy* → *Turn off*。  
   否则管理员在群里直接输入内容时，机器人收不到这条消息，只能回复机器人转发的消息。
2. 新建一个**私有群**，把机器人拉进群。需要多人轮值时把同事也拉进来，再用 `ADMIN_IDS` 限定哪些人能操作管理命令。
3. 推荐打开群设置里的 **Topics**，并把机器人设为管理员、勾选 *Manage Topics*：每个用户会自动拥有独立话题。不开启也能用，此时和私聊模式一样，需要用"回复"指定对象。
4. 获取群 ID（`-100` 开头）：部署后在群里发 `/id`（或 `/id@你的bot`），或者把 `@RawDataBot` / `@getidsbot` 拉进群查看。填进 `ADMIN_CHAT_ID`。

### 3. 部署 Worker

两条路线任选其一：

| 路线 | 本地要装东西 | 后续更新 | 适合 |
|---|---|---|---|
| **3.1 Dashboard 连接 GitHub 仓库** | 不需要 | `git push` 自动部署 | 推荐，全程在浏览器完成 |
| 3.2 Wrangler CLI | 需要 Node 18+ | 本地 `wrangler deploy` | 习惯命令行、想本地调试 |

#### 3.1 用 Dashboard 连接 GitHub 仓库（推荐）

1. **导入仓库并部署**  
   Dashboard → **Workers & Pages** → **Create application** → **Import a repository** → 选择 `crayonxiaoxin/tg-feedback-bot`（或你的 fork）。**Build command** 留空，**Deploy command** 保持默认 `npx wrangler deploy`，点 **Deploy**。  
   `wrangler.toml` 里只声明了 KV 绑定名 `STATE`，没写 id，Wrangler 会在首次部署时**自动创建并绑定**这个 KV 命名空间，之后每次部署一直复用——不需要手工建 KV。  
   > Worker 名称取自 `wrangler.toml` 的 `name = "tg-feedback-bot"`；账号里已有同名 Worker 的话，先改名或删掉再导入。
2. **添加变量和 Secret**  
   部署完成后进入该 Worker → **Settings → Variables and Secrets → Add**：

   | 名称 | 类型 | 值 |
   |---|---|---|
   | `ADMIN_CHAT_ID` | Text | 第 2 步拿到的值（你自己的 uid，或私有群 `-100…` id） |
   | `BOT_TOKEN` | Secret | BotFather 给的 token |
   | `WEBHOOK_SECRET` | Secret | 自己生成一段随机串（后面绑定 Webhook 要填同一个值） |

   其余可选变量（`BLOCK_FORWARD`、`LINK_POLICY`、`VERIFY` 等，见[配置项](#配置项)）按需添加为 Text。保存后按提示 **Deploy** 生效。
3. **绑定 Webhook**：见下面第 4 步。

之后每次 `git push` 都会自动重新部署。`wrangler.toml` 里设了 `keep_vars = true`，自动部署不会覆盖面板里的变量；Secret 本来就不受部署影响。Fork 里不需要改任何文件，上游更新时点 **Sync fork → Update branch** 即可，不会冲突。  
如果自动创建 KV 失败（少见），到 **Storage & Databases → KV** 手动建一个，把它的 Namespace ID 填进 `wrangler.toml` 的 `[[kv_namespaces]]`（`id = "..."`）再提交即可。

#### 3.2 用 Wrangler CLI（可选）

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npx wrangler login
npx wrangler deploy            # 自动创建并绑定 STATE 的 KV（id 会写回本地 wrangler.toml）

npx wrangler secret put ADMIN_CHAT_ID
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET     # 可用 openssl rand -hex 24 生成
```

然后绑定 Webhook（第 4 步）。本地调试用 `npx wrangler dev`；不想装 Node 就直接走 3.1。

### 4. 绑定 Webhook（打开一次 Worker 网址）

部署并填好变量后，用浏览器打开 Worker 地址即可：

```text
https://tg-feedback-bot.<your-subdomain>.workers.dev
```

- 页面显示 `tg-feedback-bot ok` 和一行 `webhook registered: https://…`：首次打开时它已用 `BOT_TOKEN` 调 `setWebhook`，把当前网址登记为 Webhook，`secret_token` 取 `WEBHOOK_SECRET`，`allowed_updates` 限定为 `message` / `callback_query`。同时还调 `setMyCommands` 注册命令菜单：管理端聊天是 13 条管理命令（并设好菜单按钮），其他用户只看到 `/start`。
- 只有一行 `tg-feedback-bot ok`：之前已登记过，且访问地址、Secret、管理员 chat 与命令列表都没变，这次不做任何操作。
- 出现 `webhook register failed: …` 或 `command menu failed: …`：`BOT_TOKEN` / `WEBHOOK_SECRET` / `ADMIN_CHAT_ID` 有问题，改完点 **Deploy** 后再打开一次。

登记结果按「访问地址 + Secret」的指纹记在 KV 的 `wh` 键。以后**换了域名、改了 `WEBHOOK_SECRET` 或换了 token**，点完 **Deploy** 再打开一次 Worker 网址就会自动重新登记，不用命令行。登记时带 `drop_pending_updates`，会清掉切换前积压的更新。命令菜单按「管理员 chat + 命令列表」的指纹记在 `cm` 键，换了 `ADMIN_CHAT_ID` 或升级到命令列表不同的版本后，同样再打开一次 Worker 网址即可重新注册。

<details>
<summary>手动登记（不打开页面 / 排查时对照）</summary>

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="与 Worker 变量相同的值"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
```

没有终端时，用无痕窗口打开 `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<WORKER_HOST>&secret_token=<WEBHOOK_SECRET>&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D`（token 会留在浏览器历史里）。`getWebhookInfo` 应显示 `url` 正确、`pending_update_count` 为 0、没有 `last_error_message`。

</details>

完成后用 5 分钟按下面的表过一遍自检。

### 5. 部署后自检

按顺序做：① ② 不用发消息就能排掉大部分配置问题；③ ④ 需要一个**第二个 Telegram 账号**（没有就临时把 `ADMIN_CHAT_ID` 改成某个私有群 id，自己的私聊立刻变成用户端，测完改回）。

**① 配置是否生效**

| 检查 | 怎么做 | 预期 | 不符时 |
|---|---|---|---|
| Worker 在线 | 打开 `https://<worker>.workers.dev` | 显示 `tg-feedback-bot ok`（首次还会多一行 `webhook registered: …`） | 地址不对，去 Worker 页面复制实际地址 |
| `WEBHOOK_SECRET` 已生效 | `curl -i -X POST https://<worker>.workers.dev -d '{}'` | `403 forbidden` | 返回 `200 OK`：Secret 没保存上或改完没点 **Deploy**；此时任何人都能伪造更新，必须修 |
| Secret 值一致 | 上条命令加上 `-H "X-Telegram-Bot-Api-Secret-Token: <你的值>" -H 'content-type: application/json' -d '{"update_id":1}'` | `200 OK` | `403`：两边值不一致（留意首尾空格）；改完 Secret 点 **Deploy**，再打开一次 Worker 网址重新登记 |
| Webhook 状态 | `getWebhookInfo` | `url` 是 Worker 地址，`pending_update_count` 为 0，没有 `last_error_message` | `Wrong response 403` → secret 不一致；`Wrong response 500` → 缺变量，看下条 |
| 绑定与变量 | Worker → **Settings → Bindings**、**Variables and Secrets** | 有 `STATE` → KV；`ADMIN_CHAT_ID`、`BOT_TOKEN`、`WEBHOOK_SECRET` 三项齐全 | 缺 `STATE` 按 3.1 末段手动建 KV 补 id；缺变量补加后再点 **Deploy** |

**② 管理端能收能发**（方式 A 在自己的私聊里发，方式 B 在群里发）

| 发送 | 预期 |
|---|---|
| `/id` | 回复 `chat_id: …`、`thread_id: -`、`user_id: …`；`chat_id` 必须和 `ADMIN_CHAT_ID` 完全一致 |
| `/stats` | `📊 今日 (…, UTC+8) 放行 0 · 待审 0 · 拦截 0`（刚部署应为 0） |
| `/help` | 命令列表 |
| 输入 `/` | 弹出 13 条管理命令菜单（没看到就重开一次对话） |

三条都没回应（且 ① 全部通过）：`ADMIN_CHAT_ID` 填错（最常见是填成了 bot 的 id，或 uid 前多了 `-`）；方式 B 还可能是没关 Group Privacy。

**③ 双向链路**（第二个账号）

| 步骤 | 用户做什么 | 管理端应看到 | 用户端应收到 |
|---|---|---|---|
| 1 | 发 `/start` | 无 | 欢迎语 + 一道算术题（4 个按钮） |
| 2 | 点对答案 | 无 | 卡片变为 `✅ 验证通过，已自动转达你的第一条消息`（连错 3 次锁 1 小时，`/reset <uid>` 立即解锁） |
| 3 | 发一句普通文字 | 一条来自 bot 的消息，下方带 `👤 昵称 · uid` 按钮（话题模式则出现在该用户的 topic 里） | — |
| 4 | — | **长按/右键第 3 步那条消息 → Reply**，回一句话 | 收到这条回复（来自 bot，看不到你的账号） |
| 5 | 发图片或文件 | 同样被转发（媒体默认全放行） | — |
| 6 | 发 `/xxx`（非 `/start`） | 无 | 无 |

**④ 风控逐层验证**（第二个账号，每步后在管理端发 `/stats` 看计数和原因码）

| 操作 | 预期 | `/stats` |
|---|---|---|
| 转发一条频道或别的聊天的消息 | 管理端无反应（默认 `BLOCK_FORWARD=drop`） | `拦截` 原因 `forward` |
| 发 `看看 https://example.com` | 管理端先出现 `⚠️ 待审 · 原因: link` 卡片（✅ 放行 / 🚫 拉黑），下面紧跟原消息 | `待审` 原因 `link` |
| 点 ✅ 放行 / 🚫 拉黑 | 卡片变成 `✅ 已放行 <uid>` / `🚫 已拉黑 <uid>`；拉黑后该用户发什么都无反应 | 拉黑后 `拦截` 原因 `banned` |
| 管理端发 `/addkw 代刷`，用户发 `专业代刷`（在“代”和“刷”之间插一个零宽字符再发） | 无反应（先归一化再匹配） | `拦截` 原因 `kw` |
| 用户发 `代刷联系 @somechannel`（同时含关键词和 `@mention`） | 无反应（`kw` 硬拦截优先于 `link` 待审） | `拦截` 原因 `kw` |
| 未验证用户直接发普通消息，再点对答案 | 先只有验证题；答对后这条消息自动补发到管理端（无需重发） | `验证引导` 原因 `verify`，补发计入 `放行` |
| 1 分钟内连发 46 条以上 | 第 46 条起不再转发，用户只收到一次 `⏳ 发送太快了` | `限流` 原因 `rate` |
| 2 秒内连发 3 条以上不同文案（已验证用户） | 第 3 条起直接丢弃，用户侧只收到一次 `⏳ 发送太快了`（回复其中第一条被丢的消息），并清除其验证有效期，下一条会重新触发验证 | `拦截` 原因 `burst` |
| 20 秒内错开连发 6 条以上（每条间隔 >2 秒，绕开短窗） | 第 6 条起带 `⚠️ 待审 · 原因: burst_mid` 转发；若把 `BURST_MID_POLICY` 设为 `drop` 则直接丢弃并同样重置验证 | `待审` 原因 `burst_mid` |
| 多个不同账号发同一段 ≥8 字文案 | 已有 3 个不同账号发过后，第 4 个进待审（同一人重复发不计数） | `待审` 原因 `dup` |
| 管理端发 `/set`（无参数）→ 点「链接策略」按钮 → 点「📋 全部配置」→ 点「链接策略」→ 选 `drop` → 点「↩ 恢复默认」并确认 | 一键切换或点选即生效；`/config` 显示 `[KV]` 标记；删除 / 清空 / 恢复默认都需点「✅ 确认」才执行 | — |
| 管理端发 `/addkw`（无参数）→ 直接发送一个新词；再发一次并点「❌ 取消」或发 `/cancel` | 引导输入直接生效，取消则不写入 | — |

**⑤ 收尾**

- 日志：Worker → **Logs → Begin log stream**（或 `npx wrangler tail`），发消息时应能看到请求；异常会打印 `TG_ERR`、`DELIVER_FAIL`、`HANDLER_ERR`。
- KV：**Storage & Databases → KV → STATE** 里，跑过消息后应有 `st:<日期>`（当日统计）、`v:<uid>`（验证有效期）、`un:<uid>`（昵称）、`mp:<ADMIN_CHAT_ID>:<msg_id>`（话题模式是 `tu:` / `tp:`）；`bn:<uid>` 只在拉黑后出现，`bs:<uid>` / `bm:<uid>` 在触发消息节奏检测时出现。KV 里不存消息正文。
- 清掉自检痕迹：`/unban <uid>`、`/reset <uid>`、`/delkw 代刷`（确认后生效）；临时改过 `ADMIN_CHAT_ID` 记得改回并点 **Deploy**。

### 6. 从 Livegram 迁移

同一个 bot token 只能有一个消费者（webhook 或 `getUpdates`），迁移前先切断旧链路：

1. 在 `@LivegramBot` 中解绑你的 bot；或在 `@BotFather` 用 `/revoke` 换发新 token 并同步更新 `BOT_TOKEN`。
2. 清理旧 webhook：

   ```bash
   curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
   ```

3. 打开一次 Worker 网址让它自动登记（第 4 步；登记时同样带 `drop_pending_updates`），或执行上面的手动 `setWebhook`。

## 配置项

所有变量都在 Worker 的 **Settings → Variables and Secrets** 里设置（CLI 用户也可以用 `npx wrangler secret put <名称>`）；`wrangler.toml` 里不写个人配置。`BOT_TOKEN`、`WEBHOOK_SECRET` 选 **Secret** 类型，其余选 **Text**；下表没填的项使用代码里的默认值。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BOT_TOKEN` | — | **必填**（secret）。BotFather 颁发的 token |
| `ADMIN_CHAT_ID` | — | **必填**。管理端 ID：方式 A 填你自己的数字 uid；方式 B 填私有群 id（`-100` 开头）。只有这个 chat 内的消息会被当成管理员操作 |
| `WEBHOOK_SECRET` | — | 建议设置（secret）。校验请求头 `X-Telegram-Bot-Api-Secret-Token`；未设置时不校验 |
| `ADMIN_IDS` | 空 | 逗号分隔的管理员 uid；仅群组模式有意义（私聊模式该 chat 只有你本人）。留空表示群内所有成员都可操作 |
| `TOPICS` | `auto` | `auto` 通过 `getChat.is_forum` 自动检测（私聊恒为非论坛）；`on` / `off` 强制开关 |
| `BLOCK_FORWARD` | `drop` | 转发消息处置：`drop` 丢弃 / `review` 转待审 / `off` 不处理 |
| `BLOCK_VIA_BOT` | `1` | `1` 拦截经其它 bot 发送的消息，`0` 放行 |
| `LINK_POLICY` | `review` | 链接、`@mention`、手机号的处置：`review` / `drop` / `off` |
| `KEYWORDS_LOCAL` | 空 | 本地关键词，逗号或换行分隔；`re:正则` 形式按正则匹配原文 |
| `BLOCKLIST_URL` | 空 | 远程词表地址，支持每行一词的纯文本、JSON 数组或 `{"words":[]}`；15 分钟懒刷新，KV 缓存 7 天，拉取失败沿用缓存 |
| `RATE_LIMIT` | `45` | 每用户每个窗口内允许的消息数 |
| `RATE_WINDOW` | `60` | 频率窗口长度（秒） |
| `BURST_WINDOW` | `2` | 突发检测窗口（秒） |
| `BURST_LIMIT` | `3` | 同一用户在突发窗口内发到第几条时触发（第 3 条起） |
| `BURST_POLICY` | `drop` | 短窗突发处置：`drop` 丢弃 / `review` 转待审 / `off` 关闭 |
| `BURST_MID_WINDOW` | `20` | 中速突发检测窗口（秒），用于抓刻意错开短窗的连发 |
| `BURST_MID_LIMIT` | `6` | 同一用户在中速突发窗口内发到第几条时触发（第 6 条起） |
| `BURST_MID_POLICY` | `review` | 中速突发处置：`review` 转待审（原因 `burst_mid`）/ `drop` 丢弃 / `off` 关闭 |
| `BURST_RESET_VERIFY` | `1` | 突发硬拦截时是否清除 `v:{uid}` 强制重新验证（`0` 关闭） |
| `BURST_NOTIFY` | `1` | 突发 `drop` 时是否给用户发一次中性提示（`0` 静默） |
| `VERIFY` | `on` | 首次验证开关，`off` 关闭 |
| `VERIFY_TTL_DAYS` | `30` | 验证通过后的有效期（天） |
| `VERIFY_MAX_FAILS` | `3` | 连续答错多少次触发锁定 |
| `VERIFY_LOCK_MIN` | `60` | 锁定时长（分钟） |
| `DUP_THRESHOLD` | `3` | 同一段文案已有多少个不同用户发过后，下一个不同用户发送即转待审（同一人重复发不计数）；`0` 关闭 |
| `MEDIA_BLOCK` | 空 | 禁止的媒体类型，逗号分隔：`photo,video,animation,document,audio,voice,video_note,sticker` |
| `LINK_ALLOW` | 空 | 链接白名单，逗号分隔域名或 `@username`，命中后跳过链接层 |

最小可用配置：方式 A 只填 `ADMIN_CHAT_ID`、`BOT_TOKEN`、`WEBHOOK_SECRET` 三项即可，其余全部用默认值；方式 B 再加上 `ADMIN_IDS`（限制谁能操作，可选）。想收紧风控就按上表加，例如 `MEDIA_BLOCK = sticker` 禁止贴纸。

**在线覆盖**：上表除 `BOT_TOKEN` / `ADMIN_CHAT_ID` / `WEBHOOK_SECRET` / `ADMIN_IDS` / `TOPICS` 外的风控变量，都可在管理端用 `/set` 交互式设置中心点选修改，或用 `/set <KEY> <值>` 精确覆盖（写入 KV 的 `cfg:<KEY>`，即时生效、无需重新 Deploy）；点「↩ 恢复默认」或 `/unset <KEY>` 回到环境变量默认值。发 `/config` 可查看当前全部生效值与来源（带 `[KV]` 标记）。

## 管理员命令

在管理端（与机器人的私聊，或管理群）中发送。设计原则是**能省就省、能点就不打**：

- `/ban` `/unban` `/info` `/trust` `/reset` 的 `uid` 可省略：**回复该用户的消息**，或在**该用户的话题内**发送（仅方式 B），即自动定位用户；两者都没有时 bot 会引导直接输入数字 uid。
- `/addkw` **不带参数**会引导直接发送关键词（支持 `re:正则`、一行一条批量添加），不想输就点「❌ 取消」或发 `/cancel`。
- `/set` **不带参数**打开交互式设置中心：主面板 5 个高频开关一键切换，其余 9 项按分类进入详情页，用单选 / 步进 / 增删点选，全部 14 项都不用记 `KEY`；`/set <KEY>` 只给键名也会引导输入值。
- `/delkw` **不带参数**弹按钮面板点选删除，另有「✍️ 手动输入」与「🗑 清空全部」。
- **危险操作二次确认**：删除、清空、恢复默认（含 `/delkw` `/unset` 与面板内按钮）都会先弹确认卡，点「✅ 确认」才执行；120 秒有效，并校验内容未变化，避免误点旧卡片。
- `/stats` `/config` `/listkw` `/id` `/help` 直接发送即可，无需参数；精确模式 `/addkw <词>` 与 `/set <KEY> <值>` 仍保留。

打开过 Worker 网址后，管理端聊天输入 `/` 会弹出这 13 条命令的菜单（按「观测 → 用户处置 → 词表 → 开关 → 辅助」排序），并出现菜单按钮（Telegram 客户端有缓存，没看到就重开一次该对话）；普通用户的输入提示里只有 `/start`。

| 命令 | 说明 |
|---|---|
| `/stats` | 当日（UTC+8）放行 / 待审 / 硬拦截数量，验证引导与限流单独计数，附原因分布 |
| `/ban [uid]` | 封禁用户，之后其所有消息（含命令）静默忽略；同时清除验证/永久信任与待补发消息，防止旧验证按钮绕过封禁；省略 uid 时引导输入 |
| `/unban [uid]` | 解除封禁（解封后需重新验证） |
| `/info [uid]` | 查看昵称、封禁状态、验证状态、绑定的话题 ID（私聊模式下话题为 `-`；封禁时验证显示「已封禁（验证不再生效）」） |
| `/trust [uid]` | 永久信任，跳过验证 |
| `/reset [uid]` | 清除信任与验证状态，下次需重新答题 |
| `/addkw [词]` | 不带参数引导直接输入（支持多行与 `re:正则`）；带参数精确添加一个词 |
| `/delkw [序号]` | 不带参数弹按钮面板点选删除（含手动输入与清空）；也可传序号或完整词，删除需确认 |
| `/listkw` | 带序号查看环境变量词数、远程词表缓存条数、动态词表内容 |
| `/config` | 查看当前全部生效配置与来源（`[KV]` 表示在线覆盖），带「恢复默认」按钮（需确认） |
| `/set [KEY 值]` | 不带参数打开交互式设置中心（14 项全分组）；只给 `KEY` 引导输入值；带参数精确设置 |
| `/unset [KEY]` | 恢复指定项的默认值（需确认）；不带参数等同 `/config`；菜单中已移除，仍可直接输入 |
| `/cancel` | 取消当前引导输入或待确认操作（也可点「❌ 取消」） |
| `/id` | 回显当前 `chat_id` / `thread_id` / `user_id`，首次配置时用 |
| `/help` | 命令列表与用法提示 |

用户侧只识别 `/start`，其余 `/xxx` 一律静默丢弃，不会打扰管理员。

## 待审工作流

命中 `review` 的消息不会混入放行消息流，而是单独生成一张带按钮的卡片发到管理端：方式 A 发到你的私聊，方式 B 发到管理群（开启话题时发到该用户的话题里）。

```text
⚠️ 待审 · 原因: link
👤 Alice (ID: 1001)
[✅ 放行]  [🚫 拉黑]
—— 下方为原消息 copy ——
```

- 点击按钮后按钮区被替换为 `✅ 已放行 1001` / `🚫 已拉黑 1001`，避免重复点击。
- `🚫 拉黑` 会写入封禁标记，该用户之后的消息全部静默忽略。
- 「放行」只是把卡片标记为已处理，原消息的副本就在卡片下方，需要回复时直接回复那份副本即可。
- 回调来源做了双重校验：必须来自 `ADMIN_CHAT_ID`，且操作者在 `ADMIN_IDS` 白名单内（白名单为空时视为该 chat 内所有管理员）。

## 数据模型与 KV 配额

所有状态都存在绑定名为 `STATE` 的 KV namespace 中：

| 键 | 内容 | TTL |
|---|---|---|
| `forum` | 管理端是否为论坛群；私聊模式恒为 `0` | 1 天 |
| `mp:{chat}:{msg}` | 非话题模式（私聊或未开 Topics 的群）：管理员消息 id → 用户 uid 映射 | 30 天 |
| `tp:{uid}` / `tu:{chat}:{thread}` | 话题模式（仅方式 B 且开启 Topics）：用户 ↔ 话题双向映射 | 180 天 |
| `un:{uid}` | 用户昵称缓存 | 180 天 |
| `v:{uid}` | 验证过期时间戳 | 按 `VERIFY_TTL_DAYS` |
| `tr:{uid}` / `bn:{uid}` | 永久信任 / 封禁标记 | 永久 |
| `chl:{uid}` | 当前验证题答案、token 与过期时间 | 11 分钟 |
| `pd:{uid}` | 触发验证的那条消息的 `chat_id` / `message_id` / 预检原因（不存正文），答对后自动补发 | 11 分钟 |
| `vf:{uid}` | 答错计数与锁定时间 | 3 天 |
| `cfg:{KEY}` | `/set` 在线覆盖的风控变量值，优先于环境变量 | 永久 |
| `ask:{chat_id}` | 引导输入的待处理状态（命令、目标键、引导消息 ID；不存正文） | 10 分钟 |
| `cfm:{chat_id}` | 危险操作的待确认状态与内容摘要（点确认时比对，防止误删） | 2 分钟 |
| `rl:{uid}` | 频率限制窗口计数 | 约 2 分钟 |
| `bs:{uid}` / `bm:{uid}` / `bsw:{uid}` | 短窗 / 中速突发检测最近消息时间戳 / 单次提示去重标记（不存正文） | 30 秒 / 约 25 秒 / 1 分钟 |
| `kw` / `kwc` | 动态词表 / 远程词表缓存 | 永久 / 7 天 |
| `dup:{hash}` | 重复文案去重记录 | 1 天 |
| `st:{YYYY-MM-DD}` | 当日统计 | 8 天 |
| `wh` | 自动登记 Webhook 的指纹（访问地址 + Secret），变化时才重新 `setWebhook` | 永久 |
| `cm` | 自动登记命令菜单的指纹（管理员 chat + 命令列表），变化时才重新 `setMyCommands` / `setChatMenuButton` | 永久 |

**配额提示**：Cloudflare KV 免费额度为每天 **1,000 次写入**。每条放行消息大约产生 5–6 次写入（频率窗口、突发检测时间戳、统计、首次昵称缓存，以及非话题模式的消息映射；方式 B 开启话题后少一次映射写入），因此日均 **200–250 条消息以内**无需付费。超出后可升级 Workers 付费计划（KV 写入 $0.50 / 百万次），或将 `STATE` 替换为 D1 / Upstash 等存储。

## 本地开发与测试

```bash
npm test
```

| 测试 | 内容 |
|---|---|
| `tests/run.mjs` | 25 条 `inspect()` 纯函数用例：普通转发、隐藏来源转发、旧版字段、`via_bot`、媒体类型、链接与提及、链接白名单、归一化绕过、关键词与正则、drop 优先于 review 的层级优先级 |
| `tests/smoke.mjs` | 39 步端到端冒烟：桩掉 Telegram API 与 KV，串起「验证与补发 → 放行 → 转发 → 待审 → 回复 → 封禁与绕过防护 → 统计拆分 → 双窗突发与验证重置 → 动态词表 → 交互式设置中心 → 引导输入 → 二次确认」完整链路 |

修改规则、词表或判定顺序时请先跑一遍测试。新增规则建议同时补充用例，并保持 `inspect()` 无副作用。

仓库结构：

```text
.
├── worker.js            # 全部运行逻辑（单文件 Worker）
├── wrangler.toml        # Workers 配置（KV 自动创建、keep_vars）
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
<summary><b>方式 A：在私聊里直接发消息，用户没收到</b></summary>

私聊模式下机器人无法判断这句话是发给谁的，所以**必须用 Telegram 的"回复"**：长按 / 右键机器人转发过来的那条用户消息 → 回复 → 输入内容发送。直接发新消息不会转发，机器人只会回一条提示说明原因。

另外确认 `ADMIN_CHAT_ID` 填的是你的数字 uid（不是 bot 的 id，也不要加 `-100`）；可以给 bot 发 `/id` 核对返回的 `chat_id`。
</details>

<details>
<summary><b>方式 A：想让两个人一起处理用户消息</b></summary>

私聊只能对应一个账号。多人协作请换方式 B：建私有群、把成员和机器人都拉进去，`ADMIN_CHAT_ID` 改成群 ID。
</details>

<details>
<summary><b>给机器人发消息完全没反应（用户侧）</b></summary>

先看 Worker 日志：命令行用 `wrangler tail`，Dashboard 则在该 Worker 的 **Logs → Begin log stream**。若日志里连请求都没有，说明 Webhook 未生效或 `WEBHOOK_SECRET` 与 `setWebhook` 的 `secret_token` 不一致（此时 Worker 返回 403）。用 `getWebhookInfo` 确认 `url` 正确且 `last_error_message` 为空；最省事的修法是打开一次 Worker 网址，让它按当前地址和 Secret 重新登记。
</details>

<details>
<summary><b>在面板里加了变量或 Secret，但没生效 / 报 <code>missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID</code></b></summary>

在 **Settings → Variables and Secrets** 里添加或修改后，按提示点 **Deploy** 才会生成新版本；之后 `git push` 的自动部署不会覆盖它们（`wrangler.toml` 里设了 `keep_vars = true`，Secret 本身也不受部署影响）。如果仍提示缺 `STATE`，到 **Settings → Bindings** 确认有一个名为 `STATE` 的 KV 绑定：正常情况下首次部署时 Wrangler 会自动创建并绑定；没有的话手动建一个 KV 并把它的 id 填进 `wrangler.toml` 的 `[[kv_namespaces]]`。
</details>

<details>
<summary><b>方式 B：管理员群里直接打字，用户收不到，机器人也没反应</b></summary>

两个条件要同时满足：

1. 机器人已**关闭 Group Privacy**（或把机器人设为群管理员），否则收不到群内普通消息。
2. 该消息必须是**回复机器人转发的消息**，或位于**该用户的话题**内。机器人只通过这些关联确定回复对象，不会把群里聊天内容误发给用户。
</details>

<details>
<summary><b>方式 B：话题模式没有为每个用户创建 topic</b></summary>

确认管理群是超级群且在群设置中开启了 Topics；机器人需要管理员权限并勾选 *Manage Topics*；`TOPICS` 没有被设为 `off`。`TOPICS=auto` 会把 `getChat.is_forum` 结果缓存 1 天，改完群设置后可等待缓存过期，或临时设为 `on`。
</details>

<details>
<summary><b>Worker 返回 500 或 403</b></summary>

- `500 missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID`：KV 绑定名不是 `STATE`，或缺少 `BOT_TOKEN` / `ADMIN_CHAT_ID`。
- `403 forbidden`：请求头 `X-Telegram-Bot-Api-Secret-Token` 与 `WEBHOOK_SECRET` 不一致。
</details>

<details>
<summary><b>用户答对了验证题，消息还是没转发</b></summary>

验证通过后 bot 会自动补发触发验证的那条消息（10 分钟内有效，且已预先经过关键词/转发等规则检查），无需用户重发；如果超过 10 分钟才答对，或那条消息本身就是硬拦截内容，则需要用户重新发送。另外检查是否命中后续规则：`/stats` 查看拦截原因分布，`/info <uid>` 查看该用户状态（是否被 `/reset`、是否命中关键词或频率限制）。
</details>

<details>
<summary><b>能同时接两个 bot 或做多管理员分级吗</b></summary>

一个 Worker 实例对应一个 bot、一个管理端（一个私聊或一个群），不支持多 bot 托管与分级权限。多个 bot 需要各自部署一份。
</details>

## 安全说明

- **Webhook 校验**：设置 `WEBHOOK_SECRET` 后，所有不带正确 `X-Telegram-Bot-Api-Secret-Token` 的请求直接返回 403。建议始终设置。
- **自动登记不接收外部参数**：`GET` 触发的 `setWebhook` 只用 Worker 自己的 `BOT_TOKEN`、`WEBHOOK_SECRET` 和本次访问的域名，不接受查询参数；重复访问只在指纹变化时才调用 Telegram。
- **管理员边界**：只有 `ADMIN_CHAT_ID` 对应的 chat 被视为管理员端。方式 A 下该 chat 就是你和 bot 的私聊，只有你本人；方式 B 下设置 `ADMIN_IDS` 可限定群内哪些成员能执行命令与点击回调。
- **回复对象校验**：`/ban` `/info` 等命令通过话题映射或消息映射定位用户；验证回调校验 `from.id` 与目标用户一致，避免他人代答；待审回调校验来源 chat 与操作者。
- **不存储敏感内容**：KV 只保存计数、映射、哈希（重复文案用 `cyrb53` 只存摘要）与昵称缓存，日志不写入消息正文。
- **凭据管理**：`BOT_TOKEN` 与 `WEBHOOK_SECRET` 只放在 `wrangler secret`（或本地未提交的 `.dev.vars`），`.gitignore` 已排除 `.dev.vars` 与 `.wrangler/`。不要把 token 写进 `wrangler.toml` 或提交到仓库。

## 已知限制与路线图

**限制**

- 不读取图片中的文字，图片里的小字广告无法识别（OCR 不在范围内）。
- 用户**复制粘贴**的纯文本广告没有 `forward_origin`，只能依赖链接、关键词、重复文案与验证兜底。
- 关键词是规则匹配，广告主换词、拆字、换 emoji 需要持续维护词表；建议结合 `/stats` 每周复盘一次。
- 方式 A（私聊）所有用户消息混在同一个对话里，用户多了之后更适合切到方式 B 的话题分区。
- 免费额度下没有并发去重保护：同一新用户的第一条消息并发时理论上可能创建两个 topic（仅方式 B），概率极低，可手动关闭多余话题。
- 不提供多 bot 托管、管理员权限分级、消息编辑/撤回同步。

**路线图**

- [x] 转发 / `via_bot` / 链接 / 关键词 / 频率 / 验证 / 重复文案七层风控
- [x] 待审卡片（放行 / 拉黑）
- [x] 私聊与私有群两种管理端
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
