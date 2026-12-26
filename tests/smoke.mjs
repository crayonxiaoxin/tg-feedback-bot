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
    ['stats', 'ban', 'unban', 'info', 'trust', 'reset', 'addkw', 'delkw', 'listkw', 'config', 'set', 'id', 'help']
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

await step('admin /ban <uid> bans the user and clears verification', async () => {
  await kv.put('v:1001', String(Date.now() + 86400000));
  await post({ message: adminMsg(202, '/ban 1001') });
  assert.equal(await kv.get('bn:1001'), '1');
  assert.equal(await kv.get('v:1001'), null, 'verification cleared on ban');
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
  // Re-verify after ban so the following review-card tests start from a verified user.
  await kv.put('v:1001', String(Date.now() + 86400000));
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
  assert.equal(await kv.get('v:1001'), null, 'review-card ban clears verification');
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

await step('/addkw, /listkw, /delkw round-trip with confirmation', async () => {
  await post({ message: adminMsg(205, '/addkw 刷单') });
  assert.match(JSON.parse(await kv.get('kw'))[0], /刷单/);
  calls = [];
  await post({ message: adminMsg(206, '/listkw') });
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /刷单/);
  calls = [];
  await post({ message: adminMsg(207, '/delkw 刷单') });
  const card = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card.payload.text, /确认删除动态词/);
  assert.equal(JSON.parse(await kv.get('kw')).length, 1, 'not deleted before confirmation');
  calls = [];
  await post(callback('cb-delkw-ok', 9001, 'y|ok', card.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), []);
});

await step('keyword added via /addkw blocks a later message', async () => {
  await post({ message: adminMsg(208, '/unban 1001') });
  await kv.put('v:1001', String(Date.now() + 86400000));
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
  assert.match(panel.payload.text, /设置中心/);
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
  await kv.delete('bs:1001');
  await kv.delete('bsw:1001'); // simulate a pause between messages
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
  const card = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card.payload.text, /确认恢复全部默认/);
  assert.equal(await kv.get('cfg:LINK_ALLOW'), 'example.com', 'still present before confirmation');
  calls = [];
  await post(callback('cb-reset-ok', 9001, 'y|ok', card.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_ALLOW'), null);
  assert.equal(await kv.get('cfg:LINK_POLICY'), null);
  assert.match(calls.find((c) => c.method === 'editMessageText').payload.text, /已恢复全部默认/);
});

await step('/delkw panel and confirmed button deletion', async () => {
  await kv.put('kw', JSON.stringify([]));
  await post({ message: adminMsg(215, '/addkw 引流') });
  await post({ message: adminMsg(216, '/addkw 代发') });
  calls = [];
  await post({ message: adminMsg(217, '/delkw') });
  const panel = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(panel.payload.text, /点按钮删除/);
  const flat = panel.payload.reply_markup.inline_keyboard.flat();
  assert.ok(flat.some((b) => b.callback_data === 'k|d|0'));
  assert.ok(flat.some((b) => b.callback_data === 'k|ask'));
  assert.ok(flat.some((b) => b.callback_data === 'k|clear'));
  calls = [];
  await post(callback('cb-kw', 9001, 'k|d|0', panel.data.result.message_id, Number(ADMIN_CHAT)));
  const card = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card.payload.text, /确认删除动态词「引流」/);
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['引流', '代发'], 'not deleted before confirmation');
  calls = [];
  await post(callback('cb-kw-ok', 9001, 'y|ok', card.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['代发']);
  calls = [];
  await post({ message: adminMsg(218, '/delkw 1') });
  const card2 = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card2.payload.text, /确认删除动态词「代发」/);
  await post(callback('cb-kw-ok2', 9001, 'y|ok', card2.data.result.message_id, Number(ADMIN_CHAT)));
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

await step('/addkw guided input supports multiple lines and cancel button', async () => {
  await kv.put('kw', JSON.stringify([]));
  calls = [];
  await post({ message: adminMsg(230, '/addkw') });
  const prompt = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(prompt.payload.text, /请直接发送要添加的关键词/);
  assert.equal(prompt.payload.reply_markup.inline_keyboard[0][0].callback_data, 'x|c');
  assert.ok(await kv.get('ask:-100123'));

  calls = [];
  await post({ message: adminMsg(231, '引流\nre:代发.*推广') });
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['引流', 're:代发.*推广']);
  assert.equal(await kv.get('ask:-100123'), null);
  assert.match(calls.find((c) => c.method === 'editMessageText').payload.text, /已添加 2 条/);

  calls = [];
  await post({ message: adminMsg(232, '/addkw') });
  const prompt2 = calls.filter((c) => c.method === 'sendMessage').pop();
  calls = [];
  await post(callback('cb-cancel', 9001, 'x|c', prompt2.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('ask:-100123'), null);
  assert.match(calls.find((c) => c.method === 'editMessageText').payload.text, /已取消/);
});

await step('/set <KEY> guided input validates and keeps waiting on bad input', async () => {
  calls = [];
  await post({ message: adminMsg(233, '/set RATE_LIMIT') });
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /范围: 1–1000/);
  await post({ message: adminMsg(234, 'abc') });
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /需为 1–1000/);
  assert.equal(await kv.get('cfg:RATE_LIMIT'), null);
  assert.ok(await kv.get('ask:-100123'), 'still waiting after invalid input');
  await post({ message: adminMsg(235, '60') });
  assert.equal(await kv.get('cfg:RATE_LIMIT'), '60');
  assert.equal(await kv.get('ask:-100123'), null);

  await post({ message: adminMsg(236, '/addkw') });
  await post({ message: adminMsg(237, '/cancel') });
  assert.equal(await kv.get('ask:-100123'), null);
});

await step('/ban without target guides for a numeric uid', async () => {
  calls = [];
  await post({ message: adminMsg(238, '/ban') });
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /数字 uid/);
  await post({ message: adminMsg(239, '1001') });
  assert.equal(await kv.get('bn:1001'), '1');
  assert.equal(await kv.get('ask:-100123'), null);
  await post({ message: adminMsg(240, '/unban 1001') });
});

await step('guided input is not relayed to a user inside a user topic', async () => {
  await post({ message: adminMsg(241, '/addkw') });
  calls = [];
  await post({ message: adminMsg(242, '测试关键词', { message_thread_id: 777 }) });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0, 'not relayed');
  assert.ok(JSON.parse(await kv.get('kw')).includes('测试关键词'));
  await post({ message: adminMsg(243, '/cancel') });
});

await step('/set category, all-config, enum select and integer step panels', async () => {
  calls = [];
  await post({ message: adminMsg(244, '/set') });
  const main = calls.filter((c) => c.method === 'sendMessage').pop();
  const mId = main.data.result.message_id;
  assert.ok(main.payload.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 's|m|all'));

  calls = [];
  await post(callback('cb-all', 9001, 's|m|all', mId, Number(ADMIN_CHAT)));
  const all = calls.find((c) => c.method === 'editMessageText');
  assert.match(all.payload.text, /全部配置/);
  assert.equal(all.payload.reply_markup.inline_keyboard.flat().filter((b) => b.callback_data.startsWith('s|d|')).length, 22);

  calls = [];
  await post(callback('cb-det', 9001, 's|d|LINK_POLICY', mId, Number(ADMIN_CHAT)));
  assert.ok(calls.find((c) => c.method === 'editMessageText').payload.reply_markup.inline_keyboard.flat()
    .some((b) => b.callback_data === 's|v|LINK_POLICY|off'));

  calls = [];
  await post(callback('cb-val', 9001, 's|v|LINK_POLICY|off', mId, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_POLICY'), 'off');
  assert.match(calls.find((c) => c.method === 'editMessageText').payload.text, /当前: off \[KV 覆盖\]/);

  calls = [];
  await post(callback('cb-det-int', 9001, 's|d|RATE_LIMIT', mId, Number(ADMIN_CHAT)));
  assert.ok(calls.find((c) => c.method === 'editMessageText').payload.reply_markup.inline_keyboard.flat()
    .some((b) => b.callback_data === 's|i|RATE_LIMIT|1'));
  await post(callback('cb-step', 9001, 's|i|RATE_LIMIT|1', mId, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:RATE_LIMIT'), '61');
  await post(callback('cb-min', 9001, 's|i|RATE_LIMIT|-1000', mId, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:RATE_LIMIT'), '1', 'clamped to min');
});

await step('/set list detail supports guided add, confirmed delete and clear', async () => {
  await kv.put('cfg:LINK_ALLOW', 'example.com, my.site');
  calls = [];
  await post({ message: adminMsg(245, '/set') });
  const mId = calls.filter((c) => c.method === 'sendMessage').pop().data.result.message_id;
  await post(callback('cb-det-list', 9001, 's|d|LINK_ALLOW', mId, Number(ADMIN_CHAT)));
  calls = [];
  await post(callback('cb-add-prompt', 9001, 's|p|LINK_ALLOW', mId, Number(ADMIN_CHAT)));
  assert.match(calls.filter((c) => c.method === 'sendMessage').pop().payload.text, /链接白名单/);
  await post({ message: adminMsg(246, 'new.site') });
  assert.equal(await kv.get('cfg:LINK_ALLOW'), 'new.site');
  assert.equal(await kv.get('ask:-100123'), null);

  calls = [];
  await post({ message: adminMsg(247, '/set') });
  const mId2 = calls.filter((c) => c.method === 'sendMessage').pop().data.result.message_id;
  await post(callback('cb-det-list2', 9001, 's|d|LINK_ALLOW', mId2, Number(ADMIN_CHAT)));
  calls = [];
  await post(callback('cb-list-del', 9001, 's|a|LINK_ALLOW|0', mId2, Number(ADMIN_CHAT)));
  const card = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card.payload.text, /确认删除「链接白名单」/);
  assert.equal(await kv.get('cfg:LINK_ALLOW'), 'new.site', 'unchanged before confirmation');
  calls = [];
  await post(callback('cb-list-del-ok', 9001, 'y|ok', card.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_ALLOW'), '');

  await kv.put('cfg:LINK_ALLOW', 'a.com,b.com');
  calls = [];
  await post({ message: adminMsg(248, '/set') });
  const mId3 = calls.filter((c) => c.method === 'sendMessage').pop().data.result.message_id;
  await post(callback('cb-det-list3', 9001, 's|d|LINK_ALLOW', mId3, Number(ADMIN_CHAT)));
  calls = [];
  await post(callback('cb-list-clear', 9001, 's|z|LINK_ALLOW', mId3, Number(ADMIN_CHAT)));
  const card2 = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(card2.payload.text, /确认清空「链接白名单」/);
  await post(callback('cb-list-clear-ok', 9001, 'y|ok', card2.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:LINK_ALLOW'), '');
});

await step('confirmation cancel, expiry and stale digest are handled', async () => {
  await kv.put('kw', JSON.stringify(['甲', '乙']));
  calls = [];
  await post({ message: adminMsg(249, '/delkw 甲') });
  const c1 = calls.filter((c) => c.method === 'sendMessage').pop();
  calls = [];
  await post(callback('cb-no', 9001, 'y|no', c1.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['甲', '乙']);
  assert.equal(await kv.get('cfm:-100123'), null);

  calls = [];
  await post({ message: adminMsg(250, '/delkw 甲') });
  const c2 = calls.filter((c) => c.method === 'sendMessage').pop();
  const st = JSON.parse(await kv.get('cfm:-100123'));
  st.exp = Date.now() - 1000;
  await kv.put('cfm:-100123', JSON.stringify(st));
  calls = [];
  await post(callback('cb-exp', 9001, 'y|ok', c2.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['甲', '乙']);
  assert.match(calls.find((c) => c.method === 'answerCallbackQuery').payload.text, /已过期/);

  calls = [];
  await post({ message: adminMsg(251, '/delkw 甲') });
  const c3 = calls.filter((c) => c.method === 'sendMessage').pop();
  await kv.put('kw', JSON.stringify(['甲', '乙', '丙']));
  calls = [];
  await post(callback('cb-stale', 9001, 'y|ok', c3.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), ['甲', '乙', '丙']);
  assert.match(calls.find((c) => c.method === 'answerCallbackQuery').payload.text, /内容已变化/);
});

await step('/unset, /delkw clear-all and manual input require confirmation', async () => {
  await kv.put('cfg:VERIFY', 'off');
  calls = [];
  await post({ message: adminMsg(252, '/unset VERIFY') });
  const c1 = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(c1.payload.text, /确认恢复「算术验证」默认/);
  assert.equal(await kv.get('cfg:VERIFY'), 'off');
  await post(callback('cb-unset-ok', 9001, 'y|ok', c1.data.result.message_id, Number(ADMIN_CHAT)));
  assert.equal(await kv.get('cfg:VERIFY'), null);

  await kv.put('kw', JSON.stringify(['甲', '乙', '丙']));
  calls = [];
  await post({ message: adminMsg(253, '/delkw') });
  const panel = calls.filter((c) => c.method === 'sendMessage').pop();
  await post(callback('cb-clear', 9001, 'k|clear', panel.data.result.message_id, Number(ADMIN_CHAT)));
  const c2 = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(c2.payload.text, /确认清空动态词表/);
  await post(callback('cb-clear-ok', 9001, 'y|ok', c2.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), []);

  await post({ message: adminMsg(254, '/addkw 手工删') });
  calls = [];
  await post({ message: adminMsg(255, '/delkw') });
  const panel2 = calls.filter((c) => c.method === 'sendMessage').pop();
  await post(callback('cb-ask', 9001, 'k|ask', panel2.data.result.message_id, Number(ADMIN_CHAT)));
  await post({ message: adminMsg(256, '手工删') });
  const c3 = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(c3.payload.text, /确认删除动态词「手工删」/);
  await post(callback('cb-ask-ok', 9001, 'y|ok', c3.data.result.message_id, Number(ADMIN_CHAT)));
  assert.deepEqual(JSON.parse(await kv.get('kw')), []);

  calls = [];
  await post(callback('cb-n admin', 5555, 'y|ok', 1, 5555));
  assert.match(calls.find((c) => c.method === 'answerCallbackQuery').payload.text, /not allowed/);
  await post(callback('cb-n admin2', 5555, 'x|c', 1, 5555));
  assert.match(calls.find((c) => c.method === 'answerCallbackQuery').payload.text, /not allowed/);
});

await step('burst detection drops 3+ messages in 2s with one neutral notice', async () => {
  await kv.delete('bs:1001');
  await kv.delete('bm:1001');
  await kv.delete('bsw:1001');
  await kv.delete('rl:1001');
  await kv.delete('cfg:RATE_LIMIT'); // earlier step clamped it to 1
  await kv.delete('bn:1001');
  await post({ message: adminMsg(266, '/set BURST_MID_POLICY off') });
  await post({ message: adminMsg(267, '/set BURST_RESET_VERIFY 0') });
  await kv.put('v:1001', String(Date.now() + 86400000));
  await kv.delete(todayKey());
  calls = [];
  await post({ message: userMsg(301, '第一条') });
  await post({ message: userMsg(302, '第二条') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 2);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);
  calls = [];
  await post({ message: userMsg(303, '第三条') });
  await post({ message: userMsg(304, '第四条') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0, 'burst dropped');
  const notices = calls.filter((c) => c.method === 'sendMessage');
  assert.equal(notices.length, 1, 'notice sent once per burst');
  assert.equal(notices[0].payload.chat_id, 1001, 'notice goes to the user chat');
  assert.equal(notices[0].payload.reply_to_message_id, 303);
  assert.match(notices[0].payload.text, /发送太快了/);
  const st = JSON.parse(await kv.get(todayKey()));
  assert.equal(st.x.burst, 2);
});

await step('burst policy review/off and slow messages', async () => {
  await kv.delete('bs:1001');
  await kv.delete('bsw:1001');
  await post({ message: adminMsg(260, '/set BURST_POLICY review') });
  assert.equal(await kv.get('cfg:BURST_POLICY'), 'review');
  calls = [];
  await post({ message: userMsg(310, '慢速一') });
  await kv.delete('bs:1001');
  await post({ message: userMsg(311, '慢速二') });
  await kv.delete('bs:1001');
  await post({ message: userMsg(312, '慢速三') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 3, 'slow messages pass');
  calls = [];
  await post({ message: userMsg(313, '突发一') });
  await post({ message: userMsg(314, '突发二') });
  await post({ message: userMsg(315, '突发三') });
  const review = calls.filter((c) => c.method === 'sendMessage').find((c) => /待审/.test(c.payload.text));
  assert.ok(review, 'third message goes to review');
  assert.match(review.payload.text, /原因: <code>burst<\/code>/);
  const cards = calls.filter((c) => c.method === 'sendMessage');
  assert.equal(cards.length, 2, 'third and fourth messages go to review');
  assert.ok(cards.every((c) => /待审/.test(c.payload.text)), 'no user notice in review mode');
  await post({ message: adminMsg(261, '/set BURST_POLICY off') });
  await kv.delete('bs:1001');
  calls = [];
  await post({ message: userMsg(316, '一') });
  await post({ message: userMsg(317, '二') });
  await post({ message: userMsg(318, '三') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 3, 'off disables burst');
  await post({ message: adminMsg(262, '/set BURST_POLICY drop') });
  await post({ message: adminMsg(268, '/set BURST_MID_POLICY review') });
  await post({ message: adminMsg(269, '/set BURST_RESET_VERIFY 1') });
});

await step('mid-window burst reviews paced messages (avoids 2s short window)', async () => {
  for (const k of ['bs:1001', 'bm:1001', 'bsw:1001', 'rl:1001', 'bn:1001']) await kv.delete(k);
  await post({ message: adminMsg(270, '/set BURST_MID_LIMIT 4') });
  await kv.put('v:1001', String(Date.now() + 86400000));
  calls = [];
  for (const t of ['中速一', '中速二', '中速三']) {
    await kv.delete('bs:1001'); // simulate >2s spacing
    await post({ message: userMsg(320, t) });
  }
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 3, 'first 3 relayed');
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0, 'no review yet');
  calls = [];
  await kv.delete('bs:1001');
  await post({ message: userMsg(323, '中速四') });
  await kv.delete('bs:1001');
  await post({ message: userMsg(324, '中速五') });
  const reviews = calls.filter((c) => c.method === 'sendMessage' && /待审/.test(c.payload.text));
  assert.equal(reviews.length, 2, '4th and 5th held for review');
  assert.ok(reviews.every((c) => /原因: <code>burst_mid<\/code>/.test(c.payload.text)));
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 2, 'review cards are still copied with a review label');
  await post({ message: adminMsg(271, '/set BURST_MID_LIMIT 6') });
});

await step('mid-window drop sends one notice and resets verification', async () => {
  for (const k of ['bs:1001', 'bm:1001', 'bsw:1001', 'rl:1001', 'bn:1001', 'chl:1001', 'pd:1001']) await kv.delete(k);
  await post({ message: adminMsg(272, '/set BURST_MID_LIMIT 4') });
  await post({ message: adminMsg(273, '/set BURST_MID_POLICY drop') });
  await kv.put('v:1001', String(Date.now() + 86400000));
  calls = [];
  for (const t of ['慢一', '慢二', '慢三']) {
    await kv.delete('bs:1001');
    await post({ message: userMsg(330, t) });
  }
  assert.equal(await kv.get('v:1001') !== null, true, 'still verified before threshold');
  calls = [];
  await kv.delete('bs:1001');
  await post({ message: userMsg(333, '慢四') });
  await kv.delete('bs:1001');
  await post({ message: userMsg(334, '慢五') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0, 'dropped');
  const notices = calls.filter((c) => c.method === 'sendMessage' && /发送太快了/.test(c.payload.text));
  assert.equal(notices.length, 1, 'single neutral notice');
  assert.equal(await kv.get('v:1001'), null, 'verification reset on burst drop');
  calls = [];
  await kv.delete('bs:1001');
  await post({ message: userMsg(335, '重置后首条') });
  assert.ok(calls.some((c) => c.method === 'sendMessage' && /请完成验证/.test(c.payload.text)), 'challenge re-triggered');
  await post({ message: adminMsg(274, '/set BURST_MID_POLICY review') });
  await post({ message: adminMsg(275, '/set BURST_MID_LIMIT 6') });
});

await step('short burst resets verification when BURST_RESET_VERIFY=1', async () => {
  for (const k of ['bs:1001', 'bm:1001', 'bsw:1001', 'rl:1001', 'bn:1001', 'chl:1001', 'pd:1001']) await kv.delete(k);
  await kv.put('v:1001', String(Date.now() + 86400000));
  calls = [];
  await post({ message: userMsg(340, '快一') });
  await post({ message: userMsg(341, '快二') });
  await post({ message: userMsg(342, '快三') });
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 2);
  assert.equal(await kv.get('v:1001'), null, 'verification reset');
  calls = [];
  await post({ message: userMsg(343, '快四') });
  assert.ok(calls.some((c) => c.method === 'sendMessage' && /请完成验证/.test(c.payload.text)), 'challenge re-triggered');
});

await step('ban cannot be bypassed by a stale verification button, and /info reflects it', async () => {
  for (const k of ['bn:1001', 'v:1001', 'tr:1001', 'chl:1001', 'pd:1001', 'bs:1001', 'bm:1001', 'rl:1001']) {
    await kv.delete(k);
  }
  calls = [];
  await post({ message: userMsg(401, '触发验证的首条消息') });
  const challenge = calls.find((c) => c.method === 'sendMessage' && /请完成验证/.test(c.payload.text));
  assert.ok(challenge, 'challenge sent');
  assert.ok(await kv.get('chl:1001'), 'challenge stored');
  assert.ok(await kv.get('pd:1001'), 'pending message stored');
  const cbData = challenge.payload.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(cbData, /^v\|1001\|/);

  await post({ message: adminMsg(263, '/ban 1001') });
  assert.equal(await kv.get('pd:1001'), null, 'pending message cleared on ban');
  assert.equal(await kv.get('chl:1001'), null, 'challenge cleared on ban');

  calls = [];
  await post(callback('cb-stale-verify', 1001, cbData, challenge.data.result.message_id, 1001));
  assert.equal(calls.filter((c) => c.method === 'copyMessage').length, 0, 'no message delivered');
  assert.equal(calls.filter((c) => c.method === 'editMessageText').length, 0, 'challenge not marked passed');
  assert.equal(await kv.get('v:1001'), null, 'no verification written');
  const ans = calls.find((c) => c.method === 'answerCallbackQuery');
  assert.ok(ans && ans.payload.show_alert === true, 'stale callback silently rejected');

  calls = [];
  await post({ message: adminMsg(264, '/info 1001') });
  const info = calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(info.payload.text, /状态: 🚫 已封禁/);
  assert.match(info.payload.text, /验证: 已封禁（验证不再生效）/);
  await post({ message: adminMsg(265, '/unban 1001') });
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
