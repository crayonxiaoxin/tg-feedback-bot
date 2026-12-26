// End-to-end smoke test: runs worker.fetch against a fake KV and a stubbed Telegram API.
// Run: node tests/smoke.mjs
import assert from 'node:assert/strict';
import worker from '../worker.js';

const ADMIN_CHAT = '-100123';
const TOKEN = '123:TEST';
const SECRET = 's3cret';

class FakeKV {
  constructor() {
    this.m = new Map();
  }
  async get(k) {
    return this.m.has(k) ? this.m.get(k) : null;
  }
  async put(k, v, opts) {
    this.m.set(k, String(v));
  }
  async delete(k) {
    this.m.delete(k);
  }
}

let calls = [];
let nextId = 900;

const api = (payload) => ({ ok: true, json: async () => payload });

globalThis.fetch = async (url, init) => {
  const method = String(url).split('/').pop();
  const payload = init && init.body ? JSON.parse(init.body) : {};
  let data;
  if (method === 'getChat') {
    data = { ok: true, result: { id: Number(ADMIN_CHAT), type: 'supergroup', is_forum: true } };
  } else if (method === 'createForumTopic') {
    data = { ok: true, result: { message_thread_id: 777 } };
  } else if (method === 'sendMessage' || method === 'copyMessage') {
    data = { ok: true, result: { message_id: ++nextId } };
  } else {
    data = { ok: true, result: true };
  }
  calls.push({ method, payload, data });
  return api(data);
};

const kv = new FakeKV();
const env = {
  BOT_TOKEN: TOKEN,
  ADMIN_CHAT_ID: ADMIN_CHAT,
  WEBHOOK_SECRET: SECRET,
  STATE: kv,
  TOPICS: 'auto',
  VERIFY: 'on',
  BLOCK_FORWARD: 'drop',
  LINK_POLICY: 'review',
  RATE_LIMIT: '45',
  DUP_THRESHOLD: '3',
};

async function post(update, opts = {}) {
  const headers = { 'content-type': 'application/json' };
  if (!opts.noSecret) headers['X-Telegram-Bot-Api-Secret-Token'] = SECRET;
  const req = new Request('https://worker.test/webhook', {
    method: 'POST',
    headers,
    body: JSON.stringify(update),
  });
  return worker.fetch(req, opts.env || env, { waitUntil() {} });
}

const userMsg = (id, text, extra = {}) => ({
  message_id: id,
  date: 1,
  chat: { id: 1001, type: 'private' },
  from: { id: 1001, is_bot: false, first_name: 'Alice', username: 'alice' },
  text,
  ...extra,
});

const adminMsg = (id, text, extra = {}) => ({
  message_id: id,
  date: 1,
  chat: { id: Number(ADMIN_CHAT), type: 'supergroup', is_forum: true },
  from: { id: 9001, is_bot: false, first_name: 'Admin' },
  text,
  ...extra,
});

const callback = (id, uid, data, msgId, chatId) => ({
  callback_query: {
    id,
    from: { id: uid, first_name: uid === 1001 ? 'Alice' : 'x' },
    data,
    message: { message_id: msgId, chat: { id: chatId, type: chatId === 1001 ? 'private' : 'supergroup' } },
  },
});

const todayKey = () => `st:${new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)}`;

let pass = 0;
let fail = 0;
async function step(name, fn) {
  calls = [];
  try {
    await fn();
    pass += 1;
    console.log('ok  -', name);
  } catch (e) {
    fail += 1;
    console.log('FAIL-', name, '\n      ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e);
  }
}

await step('GET health check returns 200, registers the webhook and the command menu', async () => {
  const res = await worker.fetch(new Request('https://worker.test/', { method: 'GET' }), env, {});
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /tg-feedback-bot ok/);
  assert.match(body, /webhook registered: https:\/\/worker\.test/);
  assert.match(body, /command menu set/);
  const reg = calls.filter((c) => c.method === 'setWebhook');
  assert.equal(reg.length, 1);
  assert.equal(reg[0].payload.url, 'https://worker.test');
  assert.equal(reg[0].payload.secret_token, SECRET);
  assert.deepEqual(reg[0].payload.allowed_updates, ['message', 'callback_query']);
  assert.equal(reg[0].payload.drop_pending_updates, true);

  const cmds = calls.filter((c) => c.method === 'setMyCommands');
  assert.equal(cmds.length, 2);
  const userScope = cmds.find((c) => !c.payload.scope);
  assert.deepEqual(userScope.payload.commands, [{ command: 'start', description: '开始使用 / Start' }]);
  const adminScope = cmds.find((c) => c.payload.scope);
  assert.deepEqual(adminScope.payload.scope, { type: 'chat', chat_id: Number(ADMIN_CHAT) });
  assert.deepEqual(
    adminScope.payload.commands.map((c) => c.command),
    ['stats', 'ban', 'unban', 'info', 'trust', 'reset', 'addkw', 'delkw', 'listkw', 'config', 'set', 'unset', 'id', 'help']
  );
  assert.ok(adminScope.payload.commands.every((c) => c.description && c.description.length <= 256));

  const btn = calls.find((c) => c.method === 'setChatMenuButton');
  assert.ok(btn, 'menu button set');
  assert.deepEqual(btn.payload, { chat_id: Number(ADMIN_CHAT), menu_button: { type: 'commands' } });
  assert.ok(await kv.get('cm'), 'command menu fingerprint cached');
});

await step('GET again is a no-op; changed secret or origin re-registers', async () => {
  const hit = (e, url = 'https://worker.test/') =>
    worker.fetch(new Request(url, { method: 'GET' }), e, {});
  assert.match(await (await hit(env)).text(), /^tg-feedback-bot ok$/);
  assert.equal(calls.filter((c) => c.method === 'setWebhook').length, 0, 'same fingerprint skips setWebhook');
  assert.equal(
    calls.filter((c) => c.method === 'setMyCommands' || c.method === 'setChatMenuButton').length,
    0,
    'same command fingerprint skips the menu calls'
  );

  const rotated = { ...env, WEBHOOK_SECRET: 'rotated' };
  assert.match(await (await hit(rotated)).text(), /webhook registered: https:\/\/worker\.test/);
  let reg = calls.filter((c) => c.method === 'setWebhook');
  assert.equal(reg.length, 1);
  assert.equal(reg[0].payload.secret_token, 'rotated');

  calls = [];
  assert.match(await (await hit(rotated, 'https://new.example.org/')).text(), /webhook registered: https:\/\/new\.example\.org/);
  reg = calls.filter((c) => c.method === 'setWebhook');
  assert.equal(reg.length, 1);
  assert.equal(reg[0].payload.url, 'https://new.example.org');

  // restore fingerprint for the default env so later steps see a quiet GET
  await hit(env);
});

await step('command menu re-registers only when the admin chat changes', async () => {
  const hit = (e) => worker.fetch(new Request('https://worker.test/', { method: 'GET' }), e, {});
  const other = { ...env, ADMIN_CHAT_ID: '-100999' };
  const body = await (await hit(other)).text();
  assert.match(body, /^tg-feedback-bot ok\ncommand menu set/m);
  assert.equal(calls.filter((c) => c.method === 'setWebhook').length, 0, 'webhook untouched');
  const scoped = calls.filter((c) => c.method === 'setMyCommands' && c.payload.scope);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].payload.scope.chat_id, -100999);
  const btns = calls.filter((c) => c.method === 'setChatMenuButton');
  assert.equal(btns.length, 1);
  assert.equal(btns[0].payload.chat_id, -100999);

  calls = [];
  await hit(env); // restores the default fingerprint
  const restored = calls.filter((c) => c.method === 'setMyCommands' && c.payload.scope);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].payload.scope.chat_id, Number(ADMIN_CHAT));
});

await step('POST without secret header is rejected', async () => {
  const res = await post(userMsg(1, 'hi'), { noSecret: true });
  assert.equal(res.status, 403);
});

await step('missing env returns 500', async () => {
  const res = await worker.fetch(
    new Request('https://worker.test/', { method: 'POST', body: '{}' }),
    { STATE: kv },
    {}
  );
  assert.equal(res.status, 500);
});

const offEnv = { ...env, TOPICS: 'off' };

await step('unverified user gets a captcha challenge, nothing forwarded', async () => {
  const res = await post({ message: userMsg(10, '你好') }, { env: offEnv });
  assert.equal(res.status, 200);
  const sent = calls.filter((c) => c.method === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.chat_id, 1001);
  assert.match(sent[0].payload.text, /请完成验证/);
  assert.ok(sent[0].payload.reply_markup.inline_keyboard[0].length === 4);
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0);
  assert.ok(await kv.get('chl:1001'));
  assert.ok(await kv.get('pd:1001'), 'pending message stored as IDs only');
});

await step('wrong captcha answer is rejected and counted', async () => {
  const ch = JSON.parse(await kv.get('chl:1001'));
  ch.at = Date.now() - 2000; // bypass the "too fast" guard
  await kv.put('chl:1001', JSON.stringify(ch));
  const wrong = (ch.a + 1) % 4;
  await post(callback('cb-wrong', 1001, `v|1001|${wrong}|${ch.t}`, 71, 1001), { env: offEnv });
  const ans = calls.filter((c) => c.method === 'answerCallbackQuery').pop();
  assert.ok(ans, 'answerCallbackQuery called');
  assert.match(ans.payload.text, /答案不对/);
  const vf = JSON.parse(await kv.get('vf:1001'));
  assert.equal(vf.n, 1);
  assert.equal(await kv.get('v:1001'), null);
});

await step('correct captcha answer verifies the user and auto-delivers the first message', async () => {
  const ch = JSON.parse(await kv.get('chl:1001'));
  await post(callback('cb-ok', 1001, `v|1001|${ch.a}|${ch.t}`, 71, 1001), { env: offEnv });
  const ans = calls.filter((c) => c.method === 'answerCallbackQuery').pop();
  assert.match(ans.payload.text, /通过/);
  assert.ok(Number(await kv.get('v:1001')) > Date.now());
  assert.equal(await kv.get('chl:1001'), null);
  assert.equal(await kv.get('pd:1001'), null);
  const edit = calls.find((c) => c.method === 'editMessageText');
  assert.ok(edit, 'challenge message edited');
  assert.match(edit.payload.text, /验证通过/);
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
  const copied = calls.find((c) => c.method === 'copyMessage');
  assert.ok(copied, 'first message auto-delivered');
  assert.equal(copied.payload.from_chat_id, 1001);
  assert.equal(copied.payload.message_id, 10);
});

await step('verified message creates a forum topic and is copied to admin', async () => {
  await post({ message: userMsg(11, '你好，请问怎么收费？') });
  const created = calls.find((c) => c.method === 'createForumTopic');
  assert.ok(created, 'createForumTopic called');
  assert.match(created.payload.name, /Alice \(1001\)/);
  const copied = calls.find((c) => c.method === 'copyMessage');
  assert.ok(copied, 'copyMessage called');
  assert.deepEqual(
    {
      chat_id: copied.payload.chat_id,
      from_chat_id: copied.payload.from_chat_id,
      message_id: copied.payload.message_id,
      message_thread_id: copied.payload.message_thread_id,
      reply_markup: copied.payload.reply_markup,
    },
    { chat_id: ADMIN_CHAT, from_chat_id: 1001, message_id: 11, message_thread_id: 777, reply_markup: undefined }
  );
  assert.equal(await kv.get('tp:1001'), '777');
  assert.equal(await kv.get(`tu:${ADMIN_CHAT}:777`), '1001');
  assert.equal(await kv.get('un:1001'), 'Alice');
  const st = JSON.parse(await kv.get(todayKey()));
  assert.equal(st.p, 2); // one auto-delivered after captcha + this one
});

await step('forwarded ad from a verified user is dropped silently', async () => {
  await post({
    message: userMsg(12, '推广一下', {
      forward_origin: { type: 'channel', chat: { id: -100999, type: 'channel' }, message_id: 1, date: 1 },
    }),
  });
  assert.equal(calls.length, 0, 'no Telegram calls for a dropped forward');
  const st = JSON.parse(await kv.get(todayKey()));
  assert.equal(st.x.forward, 1);
});

await step('link message goes to review with allow/block buttons', async () => {
  await post({ message: userMsg(13, '看这里 t.me/spam') });
  const header = calls.find((c) => c.method === 'sendMessage');
  assert.ok(header, 'review header sent');
  assert.match(header.payload.text, /待审/);
  assert.match(header.payload.text, /link/);
  assert.deepEqual(
    header.payload.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
    ['r|a|1001', 'r|b|1001']
  );
  const copied = calls.find((c) => c.method === 'copyMessage');
  assert.ok(copied, 'content copied');
  assert.equal(copied.payload.reply_markup, undefined);
  const st = JSON.parse(await kv.get(todayKey()));
  assert.equal(st.r, 1);
  assert.equal(st.x.link, 1);
});

await step('admin reply inside the user topic is relayed back', async () => {
  await post({ message: adminMsg(201, '收到，稍等', { message_thread_id: 777 }) });
  const copied = calls.find((c) => c.method === 'copyMessage');
  assert.ok(copied, 'reply copied to user');
  assert.equal(copied.payload.chat_id, 1001);
  assert.equal(copied.payload.from_chat_id, Number(ADMIN_CHAT));
  assert.equal(copied.payload.message_id, 201);
});

await step('admin plain message in a private console gets a hint, not relayed', async () => {
  const privateEnv = { ...env, ADMIN_CHAT_ID: '9001', TOPICS: 'off' };
  const msg = {
    message_id: 301,
    date: 1,
    chat: { id: 9001, type: 'private' },
    from: { id: 9001, is_bot: false, first_name: 'Admin' },
    text: '在吗',
  };
  await post({ message: msg }, { env: privateEnv });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0, 'nothing relayed');
  const hint = calls.find((c) => c.method === 'sendMessage');
  assert.ok(hint, 'hint sent');
  assert.equal(hint.payload.chat_id, 9001);
  assert.match(hint.payload.text, /管理端/);
});

await step('admin /ban <uid> bans the user', async () => {
  await post({ message: adminMsg(202, '/ban 1001') });
  assert.equal(await kv.get('bn:1001'), '1');
  const sent = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(sent.payload.text, /已封禁 1001/);
});

await step('banned user is silently ignored', async () => {
  await post({ message: userMsg(14, '在吗') });
  assert.equal(calls.length, 0);
  const st = JSON.parse(await kv.get(todayKey()));
  assert.equal(st.x.banned, 1);
});

await step('/unban and /stats work', async () => {
  await post({ message: adminMsg(203, '/unban 1001') });
  assert.equal(await kv.get('bn:1001'), null);
  const unbanReply = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(unbanReply.payload.text, /已解封/);
  calls = [];
  await post({ message: adminMsg(204, '/stats') });
  const stReply = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(stReply.payload.text, /放行 2/);
  assert.match(stReply.payload.text, /拦截/);
  assert.match(stReply.payload.text, /验证引导/);
  assert.match(stReply.payload.text, /forward 1/);
});

await step('review card [block] button bans the user', async () => {
  calls = [];
  await post({ message: userMsg(15, 't.me/another') });
  const header = calls.find((c) => c.method === 'sendMessage');
  assert.ok(header, 'review header sent again');
  const headerId = header.data.result.message_id;
  calls = [];
  await post(callback('cb-ban', 9001, 'r|b|1001', headerId, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('bn:1001'), '1');
  const edit = calls.find((c) => c.method === 'editMessageReplyMarkup');
  assert.ok(edit, 'card edited');
  assert.equal(edit.payload.reply_markup.inline_keyboard[0][0].text, '🚫 已拉黑 1001');
  const ans = calls.find((c) => c.method === 'answerCallbackQuery');
  assert.match(ans.payload.text, /已拉黑/);
});

await step('non-admin callback is refused', async () => {
  await post(callback('cb-x', 5555, 'r|a|1001', 1, 5555));
  const ans = calls.filter((c) => c.method === 'answerCallbackQuery').pop();
  assert.match(ans.payload.text, /not allowed/);
});

await step('/addkw, /listkw, /delkw round-trip', async () => {
  await post({ message: adminMsg(205, '/addkw 刷单') });
  assert.match(JSON.parse(await kv.get('kw'))[0], /刷单/);
  calls = [];
  await post({ message: adminMsg(206, '/listkw') });
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /刷单/);
  await post({ message: adminMsg(207, '/delkw 刷单') });
  assert.deepEqual(JSON.parse(await kv.get('kw')), []);
});

await step('keyword added via /addkw blocks a later message', async () => {
  await post({ message: adminMsg(208, '/unban 1001') });
  await post({ message: adminMsg(209, '/addkw 代刷') });
  calls = [];
  await post({ message: userMsg(16, '专业 代\u200b刷 好评') });
  assert.equal(calls.length, 0, 'keyword hit dropped silently');
  const st = JSON.parse(await kv.get(todayKey()));
  assert.ok(st.x.kw >= 1);
});

await step('/set panel and one-tap cycling work', async () => {
  calls = [];
  await post({ message: adminMsg(210, '/set') });
  const panel = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(panel.payload.text, /快捷开关/);
  const btn = panel.payload.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === 's|c|LINK_POLICY');
  assert.ok(btn, 'link policy button present');
  assert.match(btn.text, /review/);

  calls = [];
  await post(callback('cb-set', 9001, 's|c|LINK_POLICY', panel.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_POLICY'), 'drop');
  const edit = calls.find((c) => c.method === 'editMessageText');
  assert.ok(edit, 'panel redrawn');
  const updated = edit.payload.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === 's|c|LINK_POLICY');
  assert.match(updated.text, /链接策略: drop/);
  const ans = calls.find((c) => c.method === 'answerCallbackQuery');
  assert.match(ans.payload.text, /drop/);
});

await step('non-admin settings callback is refused', async () => {
  await post(callback('cb-sx', 5555, 's|c|VERIFY', 1, 5555));
  const ans = calls.filter((c) => c.method === 'answerCallbackQuery').pop();
  assert.match(ans.payload.text, /not allowed/);
  assert.equal(await kv.get('cfg:VERIFY'), null);
});

await step('/set with arguments, LINK_ALLOW, /config and /unset', async () => {
  await post({ message: adminMsg(211, '/set LINK_ALLOW example.com') });
  assert.equal(await kv.get('cfg:LINK_ALLOW'), 'example.com');
  calls = [];
  await post({ message: userMsg(17, '看看 https://example.com/price') });
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0, 'whitelisted link not held for review');
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 1, 'message relayed');

  calls = [];
  await post({ message: adminMsg(212, '/config') });
  const cfgText = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(cfgText.payload.text, /LINK_ALLOW: example\.com \[KV\]/);
  assert.ok(cfgText.payload.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 's|r|*'));

  calls = [];
  await post(callback('cb-reset', 9001, 's|r|*', 950, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_ALLOW'), null);
  assert.equal(await kv.get('cfg:LINK_POLICY'), null);
  const ans = calls.find((c) => c.method === 'answerCallbackQuery');
  assert.match(ans.payload.text, /恢复默认/);
});

await step('/delkw panel and button deletion', async () => {
  await kv.put('kw', JSON.stringify([]));
  await post({ message: adminMsg(215, '/addkw 引流') });
  await post({ message: adminMsg(216, '/addkw 代发') });
  calls = [];
  await post({ message: adminMsg(217, '/delkw') });
  const panel = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(panel.payload.text, /点按钮删除/);
  const btn = panel.payload.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === 'k|d|0');
  assert.ok(btn);
  calls = [];
  await post(callback('cb-kw', 9001, 'k|d|0', panel.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['代发']);
  await post({ message: adminMsg(218, '/delkw 1') });
  assert.deepEqual(JSON.parse(await kv.get('kw')), []);
});

await step('stats separates verification and rate-limit from hard drops', async () => {
  await kv.put(todayKey(), JSON.stringify({ p: 2, r: 0, d: 3, v: 7, f: 4, x: { kw: 3 } }));
  calls = [];
  await post({ message: adminMsg(219, '/stats') });
  const txt = calls.filter((c) => c.method === 'sendMessage').pop().payload.text;
  assert.match(txt, /放行 2 · 待审 0 · 拦截 3/);
  assert.match(txt, /验证引导 7 · 限流 4/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
