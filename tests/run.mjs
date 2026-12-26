// Unit tests for the pure verdict pipeline. Run: node tests/run.mjs
import assert from 'node:assert/strict';
import { inspect, normalize, isForwarded, mediaKind, makeQuestion, textOf } from '../worker.js';

const cfg = {
  blockForward: 'drop',
  blockViaBot: true,
  linkPolicy: 'review',
  mediaBlock: [],
  keywords: ['加v', '返佣', 'usdt', 're:加.*微'],
};

const from = { id: 1001, first_name: 'Alice' };
const base = (extra = {}) => ({
  message_id: 1,
  chat: { id: 1001, type: 'private' },
  from,
  date: 1,
  ...extra,
});

const fwdOrigin = { type: 'channel', chat: { id: -100, type: 'channel' }, message_id: 9, date: 1 };

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('ok  -', name);
  } catch (e) {
    fail += 1;
    console.log('FAIL-', name, '\n      ', e.message);
  }
}

check('plain text passes', () => {
  assert.deepEqual(inspect(base({ text: '你好，请问怎么收费？' }), cfg), { action: 'pass', reason: null });
});

check('hidden-user forward is dropped', () => {
  const r = inspect(base({ text: '推广', forward_origin: { type: 'hidden_user', sender_user_name: 'x', date: 1 } }), cfg);
  assert.deepEqual(r, { action: 'drop', reason: 'forward' });
});

check('channel forward is dropped', () => {
  assert.deepEqual(inspect(base({ text: 'hi', forward_origin: fwdOrigin }), cfg), { action: 'drop', reason: 'forward' });
});

check('legacy forward fields are detected', () => {
  assert.deepEqual(inspect(base({ text: 'hi', forward_from: { id: 2, is_bot: false, first_name: 'b' } }), cfg), { action: 'drop', reason: 'forward' });
  assert.deepEqual(inspect(base({ text: 'hi', forward_sender_name: 'hidden' }), cfg), { action: 'drop', reason: 'forward' });
  assert.equal(isForwarded(base({ text: 'hi', forward_date: 1 })), true);
  assert.equal(isForwarded(base({ text: 'hi' })), false);
});

check('blockForward=off lets forwarded text pass', () => {
  assert.deepEqual(inspect(base({ text: '你好', forward_origin: fwdOrigin }), { ...cfg, blockForward: 'off' }), { action: 'pass', reason: null });
});

check('blockForward=review marks forwarded for review', () => {
  assert.deepEqual(inspect(base({ text: '你好', forward_origin: fwdOrigin }), { ...cfg, blockForward: 'review' }), { action: 'review', reason: 'forward' });
});

check('via_bot is dropped', () => {
  assert.deepEqual(inspect(base({ text: 'hi', via_bot: { id: 5, is_bot: true, first_name: 'x' } }), cfg), { action: 'drop', reason: 'via_bot' });
});

check('blocked media kinds are dropped', () => {
  assert.deepEqual(inspect(base({ video: { file_id: 'x' } }), { ...cfg, mediaBlock: ['video'] }), { action: 'drop', reason: 'media:video' });
  assert.deepEqual(inspect(base({ photo: [{ file_id: 'x' }] }), { ...cfg, mediaBlock: ['video'] }), { action: 'pass', reason: null });
  assert.deepEqual(inspect(base({ video: { file_id: 'x' } }), cfg), { action: 'pass', reason: null });
});

check('mediaKind covers common types', () => {
  assert.equal(mediaKind(base({ text: 'hi' })), 'text');
  assert.equal(mediaKind(base({ photo: [{}] })), 'photo');
  assert.equal(mediaKind(base({ video: {} })), 'video');
  assert.equal(mediaKind(base({ document: {} })), 'document');
  assert.equal(mediaKind(base({ sticker: {} })), 'sticker');
  assert.equal(mediaKind(base({})), 'other');
  assert.equal(textOf(base({ photo: [{}], caption: 'cap' })), 'cap');
});

check('url entity triggers link review', () => {
  assert.deepEqual(inspect(base({ text: 'see here', entities: [{ type: 'url', offset: 4, length: 4 }] }), cfg), { action: 'review', reason: 'link' });
});

check('plain-text links are caught', () => {
  for (const text of ['join t.me/spamnow', 'www.example.com', 'go to https://x.example/a', '关注 @somechannel 领福利', '看看 abc.vip 这个']) {
    assert.deepEqual(inspect(base({ text }), cfg), { action: 'review', reason: 'link' }, text);
  }
  assert.deepEqual(inspect(base({ text: '价格 9.9 元，合理' }), cfg), { action: 'pass', reason: null });
});

check('linkPolicy=off ignores links', () => {
  assert.deepEqual(inspect(base({ text: 't.me/spam' }), { ...cfg, linkPolicy: 'off' }), { action: 'pass', reason: null });
});

check('linkPolicy=drop drops links', () => {
  assert.deepEqual(inspect(base({ text: 't.me/spam' }), { ...cfg, linkPolicy: 'drop' }), { action: 'drop', reason: 'link' });
});

check('LINK_ALLOW exempts whitelisted domains and mentions', () => {
  const c = { ...cfg, linkAllow: ['example.com', '@mybot'] };
  assert.deepEqual(inspect(base({ text: '详情看 https://example.com/a 或 @mybot' }), c), { action: 'pass', reason: null });
  assert.deepEqual(inspect(base({ text: '详情看 https://example.com/a 和 t.me/spam' }), c), { action: 'review', reason: 'link' });
});

check('keyword hits are dropped', () => {
  assert.deepEqual(inspect(base({ text: '加v领福利' }), cfg), { action: 'drop', reason: 'kw' });
  assert.deepEqual(inspect(base({ text: '稳定返佣渠道' }), cfg), { action: 'drop', reason: 'kw' });
});

check('zero-width and full-width evasion is normalized', () => {
  assert.equal(normalize('加\u200bＶ 😀 a'), '加va');
  assert.deepEqual(inspect(base({ text: '加\u200bV信' }), cfg), { action: 'drop', reason: 'kw' });
  assert.deepEqual(inspect(base({ text: '加 Ｖ 领福利' }), cfg), { action: 'drop', reason: 'kw' });
  assert.deepEqual(inspect(base({ text: '加😀V' }), cfg), { action: 'drop', reason: 'kw' });
  assert.deepEqual(inspect(base({ text: '加  v' }), cfg), { action: 'drop', reason: 'kw' });
});

check('re: keyword matches raw text', () => {
  assert.deepEqual(inspect(base({ text: '加我微 信号' }), cfg), { action: 'drop', reason: 'kw' });
});

check('caption keywords are caught on media', () => {
  const m = base({ photo: [{}], caption: '加V看片' });
  assert.deepEqual(inspect(m, cfg), { action: 'drop', reason: 'kw' });
});

check('priority: forward beats link and keyword', () => {
  const m = base({ text: '加v t.me/spam', forward_origin: fwdOrigin });
  assert.deepEqual(inspect(m, cfg), { action: 'drop', reason: 'forward' });
});

check('priority: via_bot beats keyword', () => {
  const m = base({ text: '加v', via_bot: { id: 1, is_bot: true, first_name: 'b' } });
  assert.deepEqual(inspect(m, cfg), { action: 'drop', reason: 'via_bot' });
});

check('priority: any drop beats any review (keyword vs link review)', () => {
  const c = { ...cfg, keywords: [...cfg.keywords, '引流'] };
  const m = base({ text: '专做TG广告代发引流，咨询联系 @Ls1885' });
  assert.deepEqual(inspect(m, c), { action: 'drop', reason: 'kw' });
});

check('priority: keyword drop beats forward review', () => {
  const c = { ...cfg, blockForward: 'review' };
  const m = base({ text: '加v t.me/spam', forward_origin: fwdOrigin });
  assert.deepEqual(inspect(m, c), { action: 'drop', reason: 'kw' });
});

check('priority: link drop beats forward review', () => {
  const c = { ...cfg, blockForward: 'review', linkPolicy: 'drop' };
  const m = base({ text: 'see t.me/spam', forward_origin: fwdOrigin });
  assert.deepEqual(inspect(m, c), { action: 'drop', reason: 'link' });
});

check('priority: within drop phase, cheaper rule still wins', () => {
  const c = { ...cfg, linkPolicy: 'drop' };
  const m = base({ text: '加v t.me/spam' });
  assert.deepEqual(inspect(m, c), { action: 'drop', reason: 'link' });
});

check('makeQuestion always yields 4 unique non-negative options', () => {
  for (let i = 0; i < 200; i++) {
    const q = makeQuestion();
    assert.equal(q.options.length, 4);
    assert.equal(new Set(q.options).size, 4);
    assert.ok(q.options.every((v) => Number.isInteger(v) && v >= 0));
    assert.ok(q.a >= 0 && q.a < 4);
    assert.match(q.q, /^\d+ [+-×] \d+ = \?$/);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
