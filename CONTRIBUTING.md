# Contributing

感谢愿意改进 `tg-feedback-bot`。这个项目刻意保持"单文件 Worker + 零运行时依赖"，提交前请先确认下面几点。

## 开发流程

```bash
git clone https://github.com/crayonxiaoxin/tg-feedback-bot.git
cd tg-feedback-bot
npm test          # 25 条规则单测 + 39 步端到端冒烟
```

修改完规则、词表或判定顺序，请先跑测试；新增规则时同时补充用例。

## 设计约束

1. **保持 `worker.js` 单文件**：不引入运行时 npm 依赖，不拆模块。测试直接 `import` `worker.js` 导出的纯函数（`inspect`、`normalize`、`isForwarded`、`mediaKind`、`textOf`、`makeQuestion`）。
2. **`inspect()` 保持纯函数**：只依赖入参 `msg` 与 `cfg`，不做 KV 读写、不发网络请求。需要状态的检查（频率、验证、重复文案）放在调用方。
3. **新增拦截要能解释**：每个 `drop` / `review` 必须给出稳定的 `reason` 字符串，`/stats` 依赖它统计拦截分布。新增层级时同步更新 README 的风控层级表。
4. **默认动作偏保守**：会造成误杀的新规则默认设为 `review`（可人工放行），而不是无条件 `drop`；仅当触发条件几乎不可能由真人产生（如 2 秒内连发 3 条、20 秒内错开连发 6 条）且提供可关闭开关与中性提示时，才允许默认 `drop` / `review`。
5. **不写入敏感内容**：KV 与日志中不保存消息正文、token 或用户隐私字段。
6. **管理命令三处同步**：新增或改名管理命令时，同时更新 `handleAdminCommand()`、`ADMIN_COMMANDS`（命令菜单）与 README 命令表，并在冒烟测试里覆盖。
7. **drop 优先于 review**：`inspect()` 分两阶段，所有产出 `drop` 的规则先判，全部未命中后才判 `review`；新增软性待审规则时不得抢在硬拦截之前，并补一条优先级用例。
8. **在线设置同步**：新增可在线覆盖的风控变量时，同时更新 `SETTABLE`、`SETTABLE_LABEL`、`CFG_FALLBACK`、`loadCfg()`、`SETTING_GROUPS`、`INT_PRESETS` 与中英文配置表；可一键切换的项再加入 `QUICK_CYCLE`。敏感项（`BOT_TOKEN` / `ADMIN_CHAT_ID` / `WEBHOOK_SECRET` / `ADMIN_IDS` / `TOPICS`）不进 `SETTABLE`。
9. **命令尽量免输入**：目标 uid 能通过回复消息或话题自动定位时不要要求手填；开关与删词优先提供点按面板；需要输入时通过 `ask:{chat_id}` 引导直接发送内容并允许取消（`/cancel` 或「❌ 取消」），不要让管理员先查 `KEY` 再拼命令。
10. **危险操作二次确认**：删除、清空、恢复默认统一走 `cfm:{chat_id}` 确认卡，点「✅ 确认」才执行；确认时比对内容摘要（`digest`），防止旧卡片误删；确认态与引导态互斥。
11. **封禁与验证联动**：封禁必须走 `banUser()`，清除 `v:` / `tr:` / `chl:` / `pd:`；`handleVerifyCallback()` 在写入 `v:` 或补发 `pd:` 之前必须先查 `bn:`，避免旧验证按钮绕过封禁；`/info` 在封禁状态下不得显示仍有效的验证期。

## 提交规范

- 提交信息使用 `type: subject` 形式，例如 `feat: add keyword regex support`、`fix: prevent duplicate topic on concurrent start`、`docs: ...`。
- 一个 PR 只做一件事，说明动机与测试方式；涉及行为变更时附上 `npm test` 输出。
- 新增配置项请在 README 配置表和代码里的 `loadCfg()` 两处保持一致（所有配置都通过 Dashboard 变量或 `wrangler secret` 提供，不写进 `wrangler.toml`）。

## 报告问题

请附上以下信息（**不要包含 BOT_TOKEN 或用户真实隐私**）：

- 期望行为与实际行为；
- 脱敏后的消息样例（例如"带隐藏来源的转发消息"或"含零宽字符的关键词文案"）；
- 相关的 `wrangler tail` 日志片段；
- 相关的环境变量取值（token 除外）。

## 许可

提交 PR 即表示同意以 [MIT License](LICENSE) 授权你的贡献。
