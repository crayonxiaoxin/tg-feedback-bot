<div align="center">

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
| 管理端 | 默认是**与机器人的私聊**（`ADMIN_CHAT_ID` = 你的 uid）；也可换成**私有群**（`-100` 开头），多人协作或开启话题分区 |
| 消息转发 | `copyMessage` 原样转发，隐藏用户账号；管理员回复同样经 `copyMessage` 发回用户，双方都看不到对方是谁 |
| 话题分区 | 仅私有群模式：开启 Topics 后自动为每个用户创建独立 topic，双向映射，回复无需使用"回复"功能 |
| 三态处置 | `pass` 放行、`review` 待审（带 `✅ 放行` / `🚫 拉黑` 按钮）、`drop` 静默丢弃，逐条计数 |
| 管理员回复 | 私聊/群的普通模式：**回复**那条转发消息；话题模式：直接在用户话题内发言 |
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
    DUP -- "否" --> PASS["copyMessage 到管理端<br/>私聊 / 私有群 / 私有群话题"]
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

前置条件：一个 Cloudflare 账号、一个 Telegram bot。走 3.1（Git 仓库自动部署）或 3.3（面板粘贴代码）**全程在浏览器完成，本地不需要 Node.js**；只有 3.2 的 Wrangler CLI 路线或本地跑测试才需要 [`Node.js 18+`](https://nodejs.org/)（3.1 构建时的 `node scripts/render-config.mjs` 由 Cloudflare 构建环境执行）。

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
> - 这个私聊从此只当管理端：你直接发的新消息不会被当作回复；**必须使用"回复"**，否则机器人会忽略（不会报错）。
> - 该私聊不能同时当普通用户端，测试请用另一个账号或让朋友发消息。
> - 不需要话题，`TOPICS` 保持默认 `auto` 即可（私聊会被自动识别为非论坛）。

#### 方式 B · 私有群作为管理端（可选）

1. **关闭 Group Privacy**：`@BotFather` → `/mybots` → 选择你的 bot → *Bot Settings* → *Group Privacy* → *Turn off*。  
   否则管理员在群里直接输入内容时，机器人收不到这条消息，只能回复机器人转发的消息。
2. 新建一个**私有群**，把机器人拉进群。需要多人轮值时把同事也拉进来，再用 `ADMIN_IDS` 限定哪些人能操作管理命令。
3. 推荐打开群设置里的 **Topics**，并把机器人设为管理员、勾选 *Manage Topics*：每个用户会自动拥有独立话题。不开启也能用，此时和私聊模式一样，需要用"回复"指定对象。
4. 获取群 ID（`-100` 开头）：部署后在群里发 `/id`（或 `/id@你的bot`），或者把 `@RawDataBot` / `@getidsbot` 拉进群查看。填进 `ADMIN_CHAT_ID`。

### 3. 部署 Worker

三条路线任选其一，部署出来的 Worker 功能完全一样：

| 路线 | 本地要装东西 | 后续更新 | 适合 |
|---|---|---|---|
| **3.1 Dashboard 连接 GitHub 仓库** | 不需要 | `git push` 自动部署；Fork 里点 **Sync fork** 即可，不用改文件 | 推荐，免复制粘贴 |
| 3.2 Wrangler CLI | 需要 Node 18+ | `git pull` + `wrangler deploy --config wrangler.local.toml` | 习惯命令行、想本地调试 |
| 3.3 Dashboard 粘贴代码 | 不需要 | 每次手动重新粘贴 | 不想把仓库连到 Cloudflare |

#### 3.1 用 Dashboard 连接 GitHub 仓库（推荐，自动部署）

Cloudflare 会直接拉取仓库里的 `worker.js` 和 `wrangler.toml` 来构建，所以**不用复制代码**，之后每次提交都会自动重新部署。

个人部署值（KV namespace id、你的 uid）有两种放法，任选其一：

| 放法 | 上游更新时 | 适合 |
|---|---|---|
| **方式 1 · 构建时注入（推荐）**：仓库里的 `wrangler.toml` 保持原样，值放在 Workers Builds 的 **Build variables** | Fork 里点 **Sync fork** 即可，永不冲突 | 部署自己的实例，又想跟上游更新 |
| **方式 2 · 直接改 `wrangler.toml`**：把值提交进仓库 | 上游改到同几行时手动合并一次 | 自己就是仓库作者，或不再跟上游 |

**方式 1（零改动）**

1. **创建 KV 命名空间**  
   Dashboard 左侧 **Storage & Databases → KV**（部分界面写作 *Workers KV*）→ **Create instance**，名称随意，例如 `tg-feedback-bot-state`。创建成功后复制它的 **Namespace ID**（32 位十六进制字符，不是名称）。
2. **导入仓库**  
   Dashboard → **Workers & Pages** → **Create application** → **Import a repository** → 授权 GitHub，选择 `crayonxiaoxin/tg-feedback-bot`（或你的 fork）。  
   - **Root directory** 留空（本仓库根目录就是项目根）；若你把项目放在子目录，就填该子目录。
   - **Build command** 填 `node scripts/render-config.mjs`（仓库已自带，无额外依赖）；**Deploy command** 保持默认 `npx wrangler deploy`，非生产分支保持 `npx wrangler versions upload`。
   - Worker 名称取自 `wrangler.toml` 的 `name = "tg-feedback-bot"`。如果账号里已经有一个同名 Worker（例如之前手工建过），先改名或删掉，否则会冲突。
3. **添加 Build variables**  
   若首次构建因缺少 `KV_NAMESPACE_ID` 而退出并打印提示，属预期。进入该 Worker → **Settings → Build → Build variables and secrets**，添加：

   | 名称 | 值 |
   |---|---|
   | `KV_NAMESPACE_ID` | 第 1 步的 Namespace ID |
   | `ADMIN_CHAT_ID` | 方式 A 填你的数字 uid；方式 B 填私有群 `-100…` id |

   然后到 **Deployments** 点 **Retry deployment**（或推一次提交）。构建时脚本会用它们替换 `wrangler.toml` 里的占位 id 和空值，再交给 `npx wrangler deploy`。
   - 其它 `[vars]` 键（`LINK_POLICY`、`KEYWORDS_LOCAL`、`RATE_LIMIT`、`VERIFY`…）同样可加为同名 Build variable 覆盖，未设置的沿用文件里的默认值。
   - Build variables 只在构建阶段可见；最终写进 Worker 的运行时变量以构建生成的 `wrangler.toml` 为准，部署后可在 **Settings → Variables and Secrets** 里核对。
4. **添加两个 Secret**  
   **Settings → Variables and Secrets → Add**：`BOT_TOKEN`、`WEBHOOK_SECRET`，类型都选 **Secret**。保存后按提示 **Deploy**（或推一次提交）生效。之后不要在面板里另加或改明文变量，下一次构建会用 `wrangler.toml` 覆盖掉。
5. **绑定 Webhook**：见下面第 4 步。

以后上游更新：在 GitHub 仓库页点 **Sync fork → Update branch**（或本地 `git merge upstream/main`），Fork 里没有任何对受跟踪文件的修改，不会冲突；同步产生的推送会自动触发重新部署。

<details>
<summary><b>方式 2：直接把个人值提交进 <code>wrangler.toml</code></b></summary>

1. 先创建 KV 拿到 Namespace ID。
2. 编辑仓库里的 `wrangler.toml` 并提交（或直接在 GitHub 网页编辑）：

   ```toml
   [[kv_namespaces]]
   binding = "STATE"
   id = "把 Namespace ID 粘到这里"

   [vars]
   ADMIN_CHAT_ID = "123456789"   # 方式 A 填你的 uid；方式 B 填 -100… 群 id
   ```

   其余 `[vars]` 按需修改，不写就是代码默认值。**不要把 `BOT_TOKEN`、`WEBHOOK_SECRET` 写进这个文件。**  
   （KV namespace id 和 `ADMIN_CHAT_ID` 都不是凭据，提交到公开仓库没有安全风险；介意公开自己的 uid 的话，可以把 `ADMIN_CHAT_ID` 那行从 `[vars]` 删掉，改为在面板里以 Text 类型添加，同名不能同时存在于两边。）
3. **导入仓库**时 **Build command 留空**，**Deploy command** 保持默认；Worker 名称冲突处理同方式 1。
4. 同方式 1 的第 4 步加两个 Secret，第 5 步绑 Webhook。

</details>

> **为什么不是「先导入仓库 → 再在面板绑 KV → 加变量 → 重新部署」？**  
> 那是纯面板建 Worker 的常规顺序，对 3.3 成立；但连了 Git 仓库后，构建时执行的 `npx wrangler deploy` 以构建目录里的 `wrangler.toml` 为准：
> - 仓库里的 KV 绑定是占位 id，第一次构建就会因 id 无效而失败；
> - 就算你先在面板绑好 KV、加好变量并点 Deploy 跑通，下一次 `git push` 构建时，wrangler 会用 `wrangler.toml` 覆盖面板里的**明文变量**，面板里单独添加的 KV 绑定也不会保留（**Secret 不受影响**，会一直保留）。
>
> 所以 Git 路线要么用方式 1 的 Build variables 在构建时把值注入 `wrangler.toml`，要么用方式 2 直接写进文件；如果你更喜欢「面板里点点点」的顺序，直接看 3.3（不连仓库）：建 KV → 建 Worker 并粘贴代码 → 绑定 KV → 加变量与 Secret → Deploy。

#### 3.2 用 Wrangler CLI

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot

npm install -g wrangler        # 或者全程使用 npx wrangler
wrangler login

# 创建 KV，记下返回的 Namespace ID
wrangler kv namespace create STATE

# 渲染一份不进 git 的本地配置（wrangler.local.toml 已在 .gitignore 中）
KV_NAMESPACE_ID="返回的 id" ADMIN_CHAT_ID="你的 uid 或群 id" \
  CONFIG_OUT=wrangler.local.toml node scripts/render-config.mjs

wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET     # 可用 openssl rand -hex 24 生成

wrangler deploy --config wrangler.local.toml
```

以后更新只需：

```bash
git pull --ff-only && wrangler deploy --config wrangler.local.toml
```

工作区始终干净，不会出现合并冲突；要调 `[vars]` 就改渲染命令里的环境变量重新渲染，或直接改 `wrangler.local.toml`（它不进 git）。  
也可以不用渲染脚本，直接把 id 和 `ADMIN_CHAT_ID` 改进仓库的 `wrangler.toml` 再 `wrangler deploy`——适合不打算再 `git pull` 的情况。

#### 3.3 用 Dashboard 粘贴代码（无需命令行、不连仓库）

全程在浏览器里完成。注意 Dashboard 部署**不会读取仓库里的 `wrangler.toml`**：KV 绑定、变量和 Secret 都在面板里单独配置；除必填项外的变量不配就使用代码默认值。

1. **创建 KV 命名空间**  
   左侧 **Storage & Databases → KV**（部分界面写作 *Workers KV*）→ **Create instance**，名称随意，例如 `tg-feedback-bot-state`。稍后在第 3 步绑定为 `STATE`。
2. **创建 Worker 并粘贴代码**  
   **Workers & Pages** → **Create application** → **Start with Hello World!** → *Get started* → 起名（例如 `tg-feedback-bot`）→ **Deploy**。  
   部署完成后点 **Edit code** 打开在线编辑器（部分界面会自动进入编辑器），**全选删除模板代码**，粘贴 `worker.js` 的完整内容（从 GitHub 的 **Raw** 按钮复制，别复制成 Markdown 页面），再点 **Deploy**。
3. **绑定 KV**  
   进入该 Worker → **Settings → Bindings → Add → KV namespace**。**Variable name** 必须填 `STATE`（区分大小写），**KV namespace** 选第 1 步创建的那个。保存后点 **Deploy** 让改动生效。
4. **添加变量与 Secret**  
   **Settings → Variables and Secrets → Add**，逐项添加：

   | 名称 | 类型 | 值 |
   |---|---|---|
   | `ADMIN_CHAT_ID` | Text | 第 2 步拿到的值（你自己的 uid，或私有群 `-100…` id） |
   | `BOT_TOKEN` | Secret | BotFather 给的 token |
   | `WEBHOOK_SECRET` | Secret | 自己生成一段随机串（密码管理器生成即可，后面绑定 Webhook 要填同一个值） |

   其余变量（`BLOCK_FORWARD`、`LINK_POLICY`、`VERIFY` 等）按需添加为 Text，不添加即用默认值。全部改完后同样点 **Deploy**。
5. **绑定 Webhook**：按下面第 4 步操作（没有命令行时可用其中的浏览器方式）。

> **后续怎么更新**：这条路线不和仓库关联，仓库更新后需要重新粘贴 `worker.js` 并 **Deploy**；每次改动绑定、变量或 Secret 也都要再点一次 **Deploy** 才会生效。想省掉这些步骤就改用 3.1。

### 4. 绑定 Webhook

```bash
export BOT_TOKEN="123456:ABC..."
export WORKER_HOST="tg-feedback-bot.<your-subdomain>.workers.dev"
export WEBHOOK_SECRET="与刚才 secret 相同的值"

curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://${WORKER_HOST}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
```

<details>
<summary>没有命令行：用浏览器地址栏也能绑定 Webhook</summary>

在**无痕窗口**打开下面这个地址（`<...>` 替换成实际值；token 会出现在浏览器历史里，所以建议无痕）：

```text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<WORKER_HOST>&secret_token=<WEBHOOK_SECRET>&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D
```

`allowed_updates` 可以省略（默认接收除成员变动外的所有更新，多余类型会被代码忽略）；`secret_token` 必须与 `WEBHOOK_SECRET` 完全一致。返回 `"ok":true` 即成功。Windows 10/11 与 macOS 自带 `curl`，能开终端的话优先用上面的 `curl` 命令。

</details>

返回 `"ok":true` 即成功。确认状态：

```bash
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
```

然后按你选的模式验证：

- 方式 A：用另一个 Telegram 账号给机器人发 `/start`，答完算术题再发一句消息，你的私聊里应出现这条转发；回复它，对方应收到回信。
- 方式 B：在管理群里给该用户的话题（或对转发消息的回复）发一句话，对方应收到回信。

### 5. 从 Livegram 迁移

同一个 bot token 只能有一个消费者（webhook 或 `getUpdates`），迁移前先切断旧链路：

1. 在 `@LivegramBot` 中解绑你的 bot；或在 `@BotFather` 用 `/revoke` 换发新 token 并同步更新 `BOT_TOKEN`。
2. 清理旧 webhook：

   ```bash
   curl -s "https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook?drop_pending_updates=true"
   ```

3. 执行上面的 `setWebhook`。

## 配置项

所有变量都可以写在 `wrangler.toml` 的 `[vars]` 中（3.1 Git 集成与 3.2 CLI 都会读取它）。连 GitHub 仓库部署时，推荐不改仓库里的文件，而是在 Workers Builds 的 **Build variables** 里用同名环境变量覆盖（`scripts/render-config.mjs` 会在构建时写进去）；本地 CLI 则用 `CONFIG_OUT` 渲染一份不进 git 的 `wrangler.local.toml`。敏感变量（`BOT_TOKEN`、`WEBHOOK_SECRET`）用 `wrangler secret put` 或面板里的 Secret 管理。用 Dashboard 手工粘贴部署（3.3）时不读取 `wrangler.toml`，变量直接在 **Settings → Variables and Secrets** 里添加，未添加的项使用下表默认值。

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
| `VERIFY` | `on` | 首次验证开关，`off` 关闭 |
| `VERIFY_TTL_DAYS` | `30` | 验证通过后的有效期（天） |
| `VERIFY_MAX_FAILS` | `3` | 连续答错多少次触发锁定 |
| `VERIFY_LOCK_MIN` | `60` | 锁定时长（分钟） |
| `DUP_THRESHOLD` | `3` | 同一段文案被多少不同用户发送后转待审；`0` 关闭 |
| `MEDIA_BLOCK` | 空 | 禁止的媒体类型，逗号分隔：`photo,video,animation,document,audio,voice,video_note,sticker` |

<details>
<summary>方式 A（私聊）的最小可用配置</summary>

```toml
[vars]
ADMIN_CHAT_ID = "123456789"   # 你自己的 uid，来自 @userinfobot
BLOCK_FORWARD = "drop"
LINK_POLICY = "review"
BLOCK_VIA_BOT = "1"
VERIFY = "on"
MEDIA_BLOCK = "sticker"

# 其余保持默认；私聊模式不需要 TOPICS / ADMIN_IDS / MEDIA_BLOCK 以外的项
```

```bash
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
```

</details>

<details>
<summary>方式 B（私有群 + 话题）的最小可用配置</summary>

```toml
[vars]
ADMIN_CHAT_ID = "-1001234567890"
ADMIN_IDS = "123456789"       # 只有你能操作；留空则群内所有人可操作
TOPICS = "auto"
BLOCK_FORWARD = "drop"
LINK_POLICY = "review"
BLOCK_VIA_BOT = "1"
VERIFY = "on"
MEDIA_BLOCK = "sticker"
```

</details>

## 管理员命令

在管理端（与机器人的私聊，或管理群）中发送。也可以**回复某条转发的消息**，或在**该用户的话题内**发送（仅方式 B），此时会自动找到对应用户，无需填写 uid。

| 命令 | 说明 |
|---|---|
| `/ban [uid]` | 封禁用户，之后其所有消息（含命令）静默忽略 |
| `/unban [uid]` | 解除封禁 |
| `/trust [uid]` | 永久信任，跳过验证 |
| `/reset [uid]` | 清除信任与验证状态，下次需重新答题 |
| `/info [uid]` | 查看昵称、封禁状态、验证状态、绑定的话题 ID（私聊模式下话题为 `-`） |
| `/stats` | 当日（UTC+8）放行 / 待审 / 拦截数量及拦截原因 Top |
| `/addkw <词>` | 向动态词表追加关键词；`/addkw re:正则` 添加正则规则 |
| `/delkw <词>` | 从动态词表删除关键词 |
| `/listkw` | 查看环境变量词数、远程词表缓存条数、动态词表内容 |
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
| `vf:{uid}` | 答错计数与锁定时间 | 3 天 |
| `rl:{uid}` | 频率限制窗口计数 | 约 2 分钟 |
| `kw` / `kwc` | 动态词表 / 远程词表缓存 | 永久 / 7 天 |
| `dup:{hash}` | 重复文案去重记录 | 1 天 |
| `st:{YYYY-MM-DD}` | 当日统计 | 8 天 |

**配额提示**：Cloudflare KV 免费额度为每天 **1,000 次写入**。每条放行消息大约产生 4–5 次写入（频率窗口、统计、首次昵称缓存，以及非话题模式的消息映射；方式 B 开启话题后少一次映射写入），因此日均 **200–250 条消息以内**无需付费。超出后可升级 Workers 付费计划（KV 写入 $0.50 / 百万次），或将 `STATE` 替换为 D1 / Upstash 等存储。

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
├── scripts/
│   └── render-config.mjs # 从环境变量渲染部署配置（构建时注入个人值，仓库零改动）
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

私聊模式下机器人无法判断这句话是发给谁的，所以**必须用 Telegram 的"回复"**：长按 / 右键机器人转发过来的那条用户消息 → 回复 → 输入内容发送。直接发新消息不会转发，也不会报错。

另外确认 `ADMIN_CHAT_ID` 填的是你的数字 uid（不是 bot 的 id，也不要加 `-100`）；可以给 bot 发 `/id` 核对返回的 `chat_id`。
</details>

<details>
<summary><b>方式 A：想让两个人一起处理用户消息</b></summary>

私聊只能对应一个账号。多人协作请换方式 B：建私有群、把成员和机器人都拉进去，`ADMIN_CHAT_ID` 改成群 ID。
</details>

<details>
<summary><b>给机器人发消息完全没反应（用户侧）</b></summary>

先看 Worker 日志：命令行用 `wrangler tail`，Dashboard 则在该 Worker 的 **Logs → Begin log stream**。若日志里连请求都没有，说明 Webhook 未生效或 `WEBHOOK_SECRET` 与 `setWebhook` 的 `secret_token` 不一致（此时 Worker 返回 403）。用 `getWebhookInfo` 确认 `url` 正确且 `last_error_message` 为空。
</details>

<details>
<summary><b>Dashboard 部署：改了变量 / 重新粘贴了代码，但行为没变化</b></summary>

Dashboard 里的改动（在线编辑器里的代码、**Settings** 里的 KV 绑定与变量/Secret）都需要点击 **Deploy** 才会生成新版本；只保存不点 Deploy 是不生效的。另外确认粘进去的是完整的 `worker.js`（不是 GitHub 的 HTML 页面），且 KV 绑定的 **Variable name** 是 `STATE`。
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

验证通过后不会自动补发之前的消息，需要用户重新发送。另外检查是否命中后续规则：`/stats` 查看拦截原因分布，`/info <uid>` 查看该用户状态（是否被 `/reset`、是否命中关键词或频率限制）。
</details>

<details>
<summary><b>能同时接两个 bot 或做多管理员分级吗</b></summary>

一个 Worker 实例对应一个 bot、一个管理端（一个私聊或一个群），不支持多 bot 托管与分级权限。多个 bot 需要各自部署一份。
</details>

## 安全说明

- **Webhook 校验**：设置 `WEBHOOK_SECRET` 后，所有不带正确 `X-Telegram-Bot-Api-Secret-Token` 的请求直接返回 403。建议始终设置。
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
