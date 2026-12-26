// tg-feedback-bot — single-file Cloudflare Worker
// Two-way Telegram private-chat relay (Livegram-style) with layered anti-spam.
// Bind a KV namespace as STATE. Everything else is env vars; see README.md.

const API_BASE = 'https://api.telegram.org/bot';

/* ------------------------------ config ------------------------------ */

function intOf(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

function listOf(v) {
  return String(v || '')
    .split(/[\n,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadCfg(env) {
  return {
    blockForward: String(env.BLOCK_FORWARD || 'drop').toLowerCase(), // drop | review | off
    blockViaBot: String(env.BLOCK_VIA_BOT || '1') !== '0',
    linkPolicy: String(env.LINK_POLICY || 'review').toLowerCase(), // review | drop | off
    rateLimit: intOf(env.RATE_LIMIT, 45),
    rateWindow: intOf(env.RATE_WINDOW, 60),
    verify: String(env.VERIFY || 'on').toLowerCase() !== 'off',
    verifyTtlDays: intOf(env.VERIFY_TTL_DAYS, 30),
    verifyMaxFails: intOf(env.VERIFY_MAX_FAILS, 3),
    verifyLockMin: intOf(env.VERIFY_LOCK_MIN, 60),
    mediaBlock: listOf(env.MEDIA_BLOCK).map((s) => s.toLowerCase()),
    dupThreshold: intOf(env.DUP_THRESHOLD, 3),
    envKeywords: listOf(env.KEYWORDS_LOCAL),
    blocklistUrl: env.BLOCKLIST_URL || '',
  };
}

/* ------------------------------ helpers ------------------------------ */

function tg(env, method, payload) {
  return fetch(`${API_BASE}${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload || {}),
  })
    .then(async (r) => {
      let data;
      try {
        data = await r.json();
      } catch (e) {
        data = { ok: false, description: 'invalid json' };
      }
      if (!data.ok) console.log('TG_ERR', method, data.error_code || '', data.description || '');
      return data;
    })
    .catch((e) => {
      console.log('TG_NET_ERR', method, e && e.message);
      return { ok: false, description: 'network' };
    });
}

async function readJson(env, key, fallback) {
  try {
    const raw = await env.STATE.get(key);
    return raw === null || raw === undefined ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function todayCST() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function randHex(bytes) {
  const b = new Uint8Array(bytes || 5);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function cyrb53(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0, ch; i < str.length; i++) {
    ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function displayName(from, uid) {
  if (!from) return `User ${uid}`;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return (name || from.username || `User ${uid}`).replace(/\s+/g, ' ').slice(0, 60);
}

/* --------------------------- message parsing --------------------------- */

export function textOf(msg) {
  return (msg && (msg.text || msg.caption)) || '';
}

export function isForwarded(msg) {
  return !!(
    msg &&
    (msg.forward_origin ||
      msg.forward_from ||
      msg.forward_from_chat ||
      msg.forward_sender_name ||
      msg.forward_date)
  );
}

export function mediaKind(msg) {
  if (!msg) return 'other';
  if (msg.text !== undefined && msg.text !== null) return 'text';
  if (msg.photo) return 'photo';
  if (msg.video) return 'video';
  if (msg.animation) return 'animation';
  if (msg.document) return 'document';
  if (msg.audio) return 'audio';
  if (msg.voice) return 'voice';
  if (msg.video_note) return 'video_note';
  if (msg.sticker) return 'sticker';
  return 'other';
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const VARIATION_RE = /[\uFE00-\uFE0F]/g;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}\u{20E3}]/gu;
const LINK_RE =
  /(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/|joinchat\/)|[a-z0-9-]+\.(?:com|cn|net|org|top|xyz|io|me|cc|vip|link|site|info|shop|club|pro|app|dev|tv|la)\b|@[a-z][a-z0-9_]{3,31}/i;

export function normalize(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(VARIATION_RE, '')
    .replace(EMOJI_RE, '')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function hasLinkEntity(msg) {
  const ents = msg.entities || msg.caption_entities || [];
  return ents.some(
    (e) => e.type === 'url' || e.type === 'text_link' || e.type === 'mention' || e.type === 'phone_number'
  );
}

/**
 * Pure verdict for layers 1-5. Returns { action: 'pass' | 'review' | 'drop', reason }.
 * Two phases: every `drop` rule wins over any `review` rule, so a soft "hold for
 * review" (e.g. LINK_POLICY=review) can never mask a hard block (e.g. a keyword).
 * Within the same phase, checks run in the order below (cheapest / most certain first).
 * Rate limit, captcha, duplicate check and stats are handled by the caller.
 */
export function inspect(msg, cfg) {
  const raw = textOf(msg);
  const verdicts = [];

  // 1. forwarded messages
  if (isForwarded(msg)) {
    if (cfg.blockForward === 'drop') verdicts.push({ action: 'drop', reason: 'forward' });
    else if (cfg.blockForward === 'review') verdicts.push({ action: 'review', reason: 'forward' });
  }
  // 2. sent via another bot / inline bot
  if (cfg.blockViaBot && msg.via_bot) verdicts.push({ action: 'drop', reason: 'via_bot' });
  // 3. blocked media kinds
  const kind = mediaKind(msg);
  if ((cfg.mediaBlock || []).includes(kind)) verdicts.push({ action: 'drop', reason: `media:${kind}` });
  // 4. links / mentions / phone numbers
  if (cfg.linkPolicy && cfg.linkPolicy !== 'off' && (hasLinkEntity(msg) || LINK_RE.test(raw))) {
    verdicts.push(
      cfg.linkPolicy === 'drop'
        ? { action: 'drop', reason: 'link' }
        : { action: 'review', reason: 'link' }
    );
  }
  // 5. keywords (normalized substring, or re: regular expression on raw text)
  if (raw) {
    const n = normalize(raw);
    for (const kwRaw of cfg.keywords || []) {
      const kw = String(kwRaw || '').trim();
      if (!kw) continue;
      if (kw.startsWith('re:')) {
        try {
          if (new RegExp(kw.slice(3), 'i').test(raw)) {
            verdicts.push({ action: 'drop', reason: 'kw' });
            break;
          }
        } catch (e) {
          /* invalid regex in a wordlist: skip */
        }
      } else if (n.includes(normalize(kw))) {
        verdicts.push({ action: 'drop', reason: 'kw' });
        break;
      }
    }
  }
  return (
    verdicts.find((v) => v.action === 'drop') ||
    verdicts.find((v) => v.action === 'review') ||
    { action: 'pass', reason: null }
  );
}

/* ------------------------------ keywords ------------------------------ */

function parseBlocklist(txt) {
  const out = [];
  const push = (w) => {
    if (typeof w !== 'string') return;
    const t = w.trim();
    if (t && !t.startsWith('#')) out.push(t);
  };
  const t = String(txt || '').trim();
  if (!t) return out;
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      if (Array.isArray(j)) j.forEach(push);
      else if (j && Array.isArray(j.words)) j.words.forEach(push);
      if (out.length) return out;
    } catch (e) {
      /* fall through to line parsing */
    }
  }
  t.split(/\r?\n/).forEach(push);
  return out;
}

async function loadKeywords(env, cfg) {
  const added = await readJson(env, 'kw', []);
  const words = [...cfg.envKeywords, ...(Array.isArray(added) ? added : [])];
  if (cfg.blocklistUrl) {
    const cache = await readJson(env, 'kwc', null);
    let remote = cache && Array.isArray(cache.words) ? cache.words : [];
    if (!cache || Date.now() - (cache.at || 0) > 15 * 60 * 1000) {
      try {
        const r = await fetch(cfg.blocklistUrl, { headers: { 'user-agent': 'tg-feedback-bot/1.0' } });
        if (r.ok) {
          const fresh = parseBlocklist(await r.text());
          if (fresh.length) {
            remote = fresh;
            await env.STATE.put('kwc', JSON.stringify({ at: Date.now(), words: remote }), {
              expirationTtl: 7 * 86400,
            });
          }
        }
      } catch (e) {
        console.log('KW_FETCH_ERR', e && e.message);
      }
    }
    words.push(...remote);
  }
  return Array.from(new Set(words));
}

/* ------------------------------ state/rate ------------------------------ */

async function getFail(env, uid) {
  const vf = await readJson(env, `vf:${uid}`, null);
  return vf && typeof vf === 'object' ? { n: vf.n || 0, lock: vf.lock || 0 } : { n: 0, lock: 0 };
}

async function isVerified(env, uid) {
  if (await env.STATE.get(`tr:${uid}`)) return true;
  const raw = await env.STATE.get(`v:${uid}`);
  return !!raw && Number(raw) > Date.now();
}

async function checkRate(env, uid, cfg) {
  const now = Date.now();
  const key = `rl:${uid}`;
  let r = await readJson(env, key, null);
  if (!r || typeof r !== 'object' || now >= (r.r || 0)) {
    r = { c: 0, r: now + cfg.rateWindow * 1000, w: 0 };
  }
  const ttl = Math.max(60, Math.ceil((r.r - now) / 1000) + 5);
  if (r.c >= cfg.rateLimit) {
    const firstWarn = !r.w;
    if (firstWarn) {
      r.w = 1;
      await env.STATE.put(key, JSON.stringify(r), { expirationTtl: ttl });
    }
    return { limited: true, firstWarn };
  }
  r.c += 1;
  await env.STATE.put(key, JSON.stringify(r), { expirationTtl: ttl });
  return { limited: false, firstWarn: false };
}

async function bump(env, action, reason) {
  try {
    const key = `st:${todayCST()}`;
    let s = await readJson(env, key, null);
    if (!s || typeof s !== 'object') s = { p: 0, r: 0, d: 0, x: {} };
    if (action === 'pass') s.p += 1;
    else if (action === 'review') s.r += 1;
    else s.d += 1;
    if (reason) s.x[reason] = (s.x[reason] || 0) + 1;
    await env.STATE.put(key, JSON.stringify(s), { expirationTtl: 8 * 86400 });
  } catch (e) {
    console.log('BUMP_ERR', e && e.message);
  }
}

async function dupHit(env, uid, rawText, threshold) {
  const n = normalize(rawText || '');
  if (n.length < 8) return false;
  const key = `dup:${cyrb53(n)}`;
  let d = await readJson(env, key, null);
  if (!d || typeof d !== 'object') d = { u: [], n: 0 };
  if (d.u.includes(uid)) return false;
  if (d.n >= threshold) return true;
  if (d.u.length < 20) d.u.push(uid);
  d.n = d.u.length;
  await env.STATE.put(key, JSON.stringify(d), { expirationTtl: 86400 });
  return false;
}

/* ------------------------------ forum topics ------------------------------ */

async function isForum(env) {
  const mode = String(env.TOPICS || 'auto').toLowerCase();
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  const cached = await env.STATE.get('forum');
  if (cached === '1') return true;
  if (cached === '0') return false;
  const res = await tg(env, 'getChat', { chat_id: env.ADMIN_CHAT_ID });
  const is = !!(res.ok && res.result && res.result.is_forum);
  await env.STATE.put('forum', is ? '1' : '0', { expirationTtl: 86400 });
  return is;
}

const TOPIC_COLORS = [0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f];

async function getOrCreateTopic(env, uid, name) {
  const existing = await env.STATE.get(`tp:${uid}`);
  if (existing) return Number(existing);
  const res = await tg(env, 'createForumTopic', {
    chat_id: env.ADMIN_CHAT_ID,
    name: `${name} (${uid})`.slice(0, 120),
    icon_color: TOPIC_COLORS[Math.floor(Math.random() * TOPIC_COLORS.length)],
  });
  if (!res.ok || !res.result) return undefined;
  const tid = res.result.message_thread_id;
  await env.STATE.put(`tp:${uid}`, String(tid), { expirationTtl: 180 * 86400 });
  await env.STATE.put(`tu:${env.ADMIN_CHAT_ID}:${tid}`, String(uid), { expirationTtl: 180 * 86400 });
  return tid;
}

/* ------------------------------ delivery ------------------------------ */

async function saveMap(env, adminMsgId, uid) {
  await env.STATE.put(`mp:${env.ADMIN_CHAT_ID}:${adminMsgId}`, String(uid), {
    expirationTtl: 30 * 86400,
  });
}

async function rememberName(env, uid, name) {
  const existing = await env.STATE.get(`un:${uid}`);
  if (!existing) await env.STATE.put(`un:${uid}`, name, { expirationTtl: 180 * 86400 });
}

async function deliver(userMsg, env, uid, reviewReason) {
  const name = displayName(userMsg.from, uid);
  const forum = await isForum(env);
  const adminChat = env.ADMIN_CHAT_ID;
  let thread;
  if (forum) thread = await getOrCreateTopic(env, uid, name);
  const threadOpt = thread ? { message_thread_id: thread } : {};
  await rememberName(env, uid, name);

  if (reviewReason) {
    const header = await tg(env, 'sendMessage', {
      chat_id: adminChat,
      ...threadOpt,
      parse_mode: 'HTML',
      text: `⚠️ <b>待审</b> · 原因: <code>${esc(reviewReason)}</code>\n👤 ${esc(name)} (ID: <code>${uid}</code>)`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ 放行', callback_data: `r|a|${uid}` },
            { text: '🚫 拉黑', callback_data: `r|b|${uid}` },
          ],
        ],
      },
    });
    if (header.ok && !forum) await saveMap(env, header.result.message_id, uid);
  }

  const payload = {
    chat_id: adminChat,
    from_chat_id: userMsg.chat.id,
    message_id: userMsg.message_id,
    ...threadOpt,
  };
  if (!reviewReason && !forum) {
    payload.reply_markup = {
      inline_keyboard: [[{ text: `👤 ${name} · ${uid}`, callback_data: 'noop' }]],
    };
  }
  const sent = await tg(env, 'copyMessage', payload);
  if (sent.ok && !forum) await saveMap(env, sent.result.message_id, uid);
  if (!sent.ok) console.log('DELIVER_FAIL', uid, sent.description);
  return sent;
}

/* ------------------------------ captcha ------------------------------ */

const WELCOME =
  '👋 你好！直接在这里发消息，我会转给管理员，管理员的回复也会送到这里。\n' +
  '⚠️ 广告、推广、转发的广告消息会被自动拦截。\n\n' +
  "👋 Hi! Send a message here and I'll pass it to the admin; replies come back here.\n" +
  '⚠️ Ads and forwarded promos are blocked automatically.';

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function makeQuestion() {
  const ops = ['+', '-', '×'];
  const op = ops[Math.floor(Math.random() * ops.length)];
  let a;
  let b;
  let ans;
  if (op === '×') {
    a = 2 + Math.floor(Math.random() * 8);
    b = 2 + Math.floor(Math.random() * 8);
    ans = a * b;
  } else {
    a = 2 + Math.floor(Math.random() * 30);
    b = 1 + Math.floor(Math.random() * 20);
    if (op === '-') {
      if (a < b) [a, b] = [b, a];
      ans = a - b;
    } else {
      ans = a + b;
    }
  }
  const set = new Set([ans]);
  let guard = 0;
  while (set.size < 4 && guard++ < 60) {
    const d = ans + (Math.floor(Math.random() * 11) - 5);
    if (d >= 0 && d !== ans) set.add(d);
  }
  let pad = 1;
  while (set.size < 4) set.add(ans + pad++);
  const options = shuffle(Array.from(set));
  return { q: `${a} ${op} ${b} = ?`, options, a: options.indexOf(ans) };
}

async function sendChallenge(env, uid, cfg) {
  const vf = await getFail(env, uid);
  if (vf.lock > Date.now()) {
    const mins = Math.max(1, Math.ceil((vf.lock - Date.now()) / 60000));
    await tg(env, 'sendMessage', {
      chat_id: uid,
      text: `⛔ 尝试次数过多，请 ${mins} 分钟后再发送 /start。\n⛔ Too many attempts. Try again in ${mins} min.`,
    });
    return;
  }
  const q = makeQuestion();
  const token = randHex(5);
  const now = Date.now();
  await env.STATE.put(
    `chl:${uid}`,
    JSON.stringify({ a: q.a, t: token, exp: now + 10 * 60000, at: now }),
    { expirationTtl: 660 }
  );
  const kb = {
    inline_keyboard: [
      q.options.map((v, i) => ({ text: String(v), callback_data: `v|${uid}|${i}|${token}` })),
    ],
  };
  await tg(env, 'sendMessage', {
    chat_id: uid,
    text: `🛡 请完成验证（防广告机器人）\n❓ ${q.q}\n👇 点击正确答案 / Tap the correct answer`,
    reply_markup: kb,
  });
}

/* ------------------------------ user side ------------------------------ */

async function handleUserMessage(m, env) {
  const uid = m.chat.id;
  const cfg = loadCfg(env);
  const text = m.text || '';

  // banned users are silently ignored, commands included
  if (await env.STATE.get(`bn:${uid}`)) {
    await bump(env, 'drop', 'banned');
    return;
  }

  if (text.startsWith('/')) {
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (cmd === '/start') {
      if (!cfg.verify || (await isVerified(env, uid))) {
        await tg(env, 'sendMessage', {
          chat_id: uid,
          text: '👋 直接发消息即可。\n👋 Just send your message.',
        });
      } else {
        await tg(env, 'sendMessage', { chat_id: uid, text: WELCOME });
        await sendChallenge(env, uid, cfg);
      }
    }
    return;
  }

  // rate limit
  const rl = await checkRate(env, uid, cfg);
  if (rl.limited) {
    if (rl.firstWarn) {
      await tg(env, 'sendMessage', {
        chat_id: uid,
        text: '⏳ 发送太快了，请稍后再试。\n⏳ Slow down a bit.',
      });
    }
    await bump(env, 'drop', 'rate');
    return;
  }

  // captcha gate
  if (cfg.verify && !(await isVerified(env, uid))) {
    await sendChallenge(env, uid, cfg);
    await bump(env, 'drop', 'verify');
    return;
  }

  // static layers 1-5
  const keywords = await loadKeywords(env, cfg);
  const res = inspect(m, { ...cfg, keywords });
  if (res.action === 'drop') {
    await bump(env, 'drop', res.reason);
    return;
  }

  // layer 6: duplicate text across distinct users
  let reason = res.action === 'review' ? res.reason : null;
  if (!reason && cfg.dupThreshold > 0) {
    if (await dupHit(env, uid, textOf(m), cfg.dupThreshold)) reason = 'dup';
  }

  await deliver(m, env, uid, reason);
  await bump(env, reason ? 'review' : 'pass', reason || undefined);
}

/* ------------------------------ callbacks ------------------------------ */

function answerCallback(env, id, text, alert) {
  return tg(env, 'answerCallbackQuery', {
    callback_query_id: id,
    text: text || '',
    show_alert: !!alert,
  });
}

async function handleVerifyCallback(q, env) {
  const parts = String(q.data || '').split('|');
  const uid = Number(parts[1]);
  const idx = Number(parts[2]);
  const tok = parts[3];
  if (!q.from || q.from.id !== uid) {
    return answerCallback(env, q.id, '这个验证不是发给你的 / Not for you');
  }
  const cfg = loadCfg(env);
  const vf = await getFail(env, uid);
  if (vf.lock > Date.now()) {
    const mins = Math.max(1, Math.ceil((vf.lock - Date.now()) / 60000));
    return answerCallback(env, q.id, `⛔ 请 ${mins} 分钟后再试 / Try again in ${mins} min`, true);
  }
  const ch = await readJson(env, `chl:${uid}`, null);
  if (!ch || ch.t !== tok || Date.now() > ch.exp) {
    return answerCallback(env, q.id, '⌛ 已过期，请发送 /start 重新验证 / Expired, send /start', true);
  }
  if (Date.now() - (ch.at || 0) < 800) {
    return answerCallback(env, q.id, '⏱ 太快了，请看清题目再选 / Too fast, read the question');
  }

  const chatId = q.message && q.message.chat && q.message.chat.id;
  const msgId = q.message && q.message.message_id;

  if (idx === ch.a) {
    const until = Date.now() + cfg.verifyTtlDays * 86400000;
    await env.STATE.put(`v:${uid}`, String(until), {
      expirationTtl: Math.ceil(cfg.verifyTtlDays * 86400) + 60,
    });
    await env.STATE.delete(`chl:${uid}`);
    await env.STATE.delete(`vf:${uid}`);
    if (chatId && msgId) {
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: '✅ 验证通过，请重新发送你的消息。\n✅ Verified! Send your message again.',
        reply_markup: { inline_keyboard: [] },
      });
    }
    return answerCallback(env, q.id, '✅ 通过 / Passed');
  }

  // wrong answer
  vf.n = (vf.n || 0) + 1;
  let locked = false;
  if (vf.n >= cfg.verifyMaxFails) {
    vf.lock = Date.now() + cfg.verifyLockMin * 60000;
    vf.n = 0;
    locked = true;
  }
  await env.STATE.put(`vf:${uid}`, JSON.stringify(vf), { expirationTtl: 3 * 86400 });

  if (locked) {
    await env.STATE.delete(`chl:${uid}`);
    if (chatId && msgId) {
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `⛔ 错误次数过多，请 ${cfg.verifyLockMin} 分钟后再发送 /start。\n⛔ Too many wrong answers. Send /start later.`,
        reply_markup: { inline_keyboard: [] },
      });
    }
    return answerCallback(env, q.id, '⛔ 已暂时锁定 / Locked', true);
  }
  return answerCallback(
    env,
    q.id,
    `❌ 答案不对，再想想（还可试 ${cfg.verifyMaxFails - vf.n} 次）`,
    true
  );
}

async function editReviewCard(env, q, label) {
  const msg = q.message;
  if (!msg) return { ok: false };
  return tg(env, 'editMessageReplyMarkup', {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    reply_markup: { inline_keyboard: [[{ text: label, callback_data: 'noop' }]] },
  });
}

async function handleReviewCallback(q, env) {
  const parts = String(q.data || '').split('|');
  const act = parts[1];
  const uid = Number(parts[2]);
  const msg = q.message;
  const adminIds = listOf(env.ADMIN_IDS).map(Number);
  const fromAdminChat = msg && String(msg.chat.id) === String(env.ADMIN_CHAT_ID);
  const fromAdmin = !adminIds.length || adminIds.includes(q.from && q.from.id);
  if (!fromAdminChat || !fromAdmin) {
    return answerCallback(env, q.id, '无权限 / not allowed', true);
  }
  if (act === 'b') {
    await env.STATE.put(`bn:${uid}`, '1');
    await editReviewCard(env, q, `🚫 已拉黑 ${uid}`);
    return answerCallback(env, q.id, '🚫 已拉黑');
  }
  if (act === 'a') {
    await editReviewCard(env, q, `✅ 已放行 ${uid}`);
    return answerCallback(env, q.id, '✅ 已放行');
  }
  return answerCallback(env, q.id, '');
}

async function handleCallback(q, env) {
  const data = String(q.data || '');
  if (data === 'noop') return answerCallback(env, q.id, '');
  if (data.startsWith('v|')) return handleVerifyCallback(q, env);
  if (data.startsWith('r|')) return handleReviewCallback(q, env);
  return answerCallback(env, q.id, '');
}

/* ------------------------------ admin side ------------------------------ */

async function replyTo(env, m, text) {
  const payload = {
    chat_id: m.chat.id,
    text,
    reply_to_message_id: m.message_id,
    allow_sending_without_reply: true,
  };
  if (m.message_thread_id) payload.message_thread_id = m.message_thread_id;
  return tg(env, 'sendMessage', payload);
}

async function resolveTarget(m, env, arg) {
  if (arg) return /^\d{4,}$/.test(arg) ? Number(arg) : null;
  if (await isForum(env)) {
    if (m.message_thread_id) {
      const u = await env.STATE.get(`tu:${env.ADMIN_CHAT_ID}:${m.message_thread_id}`);
      if (u) return Number(u);
    }
  }
  if (m.reply_to_message) {
    const u = await env.STATE.get(`mp:${env.ADMIN_CHAT_ID}:${m.reply_to_message.message_id}`);
    if (u) return Number(u);
  }
  return null;
}

async function relayToUser(m, env, uid) {
  const res = await tg(env, 'copyMessage', {
    chat_id: uid,
    from_chat_id: m.chat.id,
    message_id: m.message_id,
  });
  if (!res.ok) {
    await replyTo(env, m, `⚠️ 发送给用户 ${uid} 失败: ${res.description || 'unknown'}`);
  }
}

async function handleAdminCommand(m, env) {
  const raw = String(m.text || '').trim().split(/\s+/)[0] || '';
  const cmd = raw.slice(1).split('@')[0].toLowerCase();
  const rest = String(m.text || '').trim().slice(raw.length).trim();
  const arg = rest ? rest.split(/\s+/)[0] : '';

  switch (cmd) {
    case 'ban':
    case 'unban':
    case 'trust':
    case 'reset':
    case 'info': {
      const uid = await resolveTarget(m, env, arg);
      if (!uid) {
        return replyTo(env, m, `用法: /${cmd} <uid>，或回复该用户的消息 / 在其话题内发送`);
      }
      if (cmd === 'ban') {
        await env.STATE.put(`bn:${uid}`, '1');
        return replyTo(env, m, `🚫 已封禁 ${uid}（静默无视其所有消息）`);
      }
      if (cmd === 'unban') {
        await env.STATE.delete(`bn:${uid}`);
        return replyTo(env, m, `✅ 已解封 ${uid}`);
      }
      if (cmd === 'trust') {
        await env.STATE.put(`tr:${uid}`, '1');
        return replyTo(env, m, `🌟 已永久信任 ${uid}（免验证）`);
      }
      if (cmd === 'reset') {
        await env.STATE.delete(`tr:${uid}`);
        await env.STATE.delete(`v:${uid}`);
        await env.STATE.delete(`chl:${uid}`);
        return replyTo(env, m, `🔄 已重置 ${uid} 的验证状态`);
      }
      const [ban, tr, vRaw, un, tp] = await Promise.all([
        env.STATE.get(`bn:${uid}`),
        env.STATE.get(`tr:${uid}`),
        env.STATE.get(`v:${uid}`),
        env.STATE.get(`un:${uid}`),
        env.STATE.get(`tp:${uid}`),
      ]);
      const verified = tr ? '永久信任' : vRaw && Number(vRaw) > Date.now() ? `有效至 ${new Date(Number(vRaw)).toISOString().slice(0, 10)}` : '未验证';
      return replyTo(
        env,
        m,
        `👤 ${uid}\n昵称: ${un || '未知'}\n状态: ${ban ? '🚫 已封禁' : '正常'}\n验证: ${verified}\n话题: ${tp || '-'}`
      );
    }
    case 'stats': {
      const s = (await readJson(env, `st:${todayCST()}`, null)) || { p: 0, r: 0, d: 0, x: {} };
      const xs = Object.entries(s.x || {}).sort((a, b) => b[1] - a[1]);
      const lines = xs.length ? xs.map(([k, v]) => `${k} ${v}`).join(' · ') : '-';
      return replyTo(
        env,
        m,
        `📊 今日 (${todayCST()}, UTC+8)\n放行 ${s.p} · 待审 ${s.r} · 拦截 ${s.d}\n拦截原因: ${lines}`
      );
    }
    case 'addkw': {
      if (!rest) return replyTo(env, m, '用法: /addkw <关键词 或 re:正则>');
      const list = await readJson(env, 'kw', []);
      if (!list.includes(rest)) list.push(rest);
      await env.STATE.put('kw', JSON.stringify(list));
      return replyTo(env, m, `✅ 已添加屏蔽词: ${rest}（共 ${list.length} 条）`);
    }
    case 'delkw': {
      if (!rest) return replyTo(env, m, '用法: /delkw <关键词>');
      const list = await readJson(env, 'kw', []);
      const next = list.filter((w) => w !== rest);
      await env.STATE.put('kw', JSON.stringify(next));
      return replyTo(env, m, next.length === list.length ? `未找到: ${rest}` : `🗑 已删除: ${rest}（剩 ${next.length} 条）`);
    }
    case 'listkw': {
      const list = await readJson(env, 'kw', []);
      const cache = await readJson(env, 'kwc', null);
      const remote = cache && Array.isArray(cache.words) ? cache.words.length : 0;
      const envCount = listOf(env.KEYWORDS_LOCAL).length;
      const shown = list.slice(0, 30).join('、') || '-';
      return replyTo(
        env,
        m,
        `本地: ${envCount} 条 · 远程缓存: ${remote} 条 · 已添加: ${list.length} 条\n${shown}${list.length > 30 ? ' …' : ''}`
      );
    }
    case 'id':
      return replyTo(
        env,
        m,
        `chat_id: ${m.chat.id}\nthread_id: ${m.message_thread_id || '-'}\nuser_id: ${m.from ? m.from.id : '-'}`
      );
    case 'help':
    case 'start':
    default:
      return replyTo(
        env,
        m,
        '命令（在管理群/话题内或回复用户消息时可用）:\n' +
          '/ban [uid] /unban [uid] /trust [uid] /reset [uid] /info [uid]\n' +
          '/stats /addkw <词> /delkw <词> /listkw /id\n' +
          '回复转发的消息或在其话题内发言 = 直接回复用户'
      );
  }
}

async function handleAdminMessage(m, env) {
  if (!m.from || m.from.is_bot) return;
  const adminIds = listOf(env.ADMIN_IDS).map(Number);
  if (adminIds.length && !adminIds.includes(m.from.id)) return;

  const text = m.text || '';
  if (text.startsWith('/')) {
    await handleAdminCommand(m, env);
    return;
  }

  let uid = null;
  if (await isForum(env)) {
    if (m.message_thread_id) {
      uid = await env.STATE.get(`tu:${env.ADMIN_CHAT_ID}:${m.message_thread_id}`);
    }
  }
  if (!uid && m.reply_to_message) {
    uid = await env.STATE.get(`mp:${env.ADMIN_CHAT_ID}:${m.reply_to_message.message_id}`);
  }
  if (!uid) {
    // Mode A: the admin's private chat doubles as the console. Tell the admin why a plain
    // message was not relayed instead of failing silently; groups stay quiet (admins chat there).
    if (m.chat.type === 'private') {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        text: '🛠 这是管理端控制台，普通消息不会转发给任何用户。\n'
          + '回复用户：长按转发来的消息 → Reply。\n'
          + '测试用户端：请用另一个 Telegram 账号，或改用私有群作为管理端（方式 B）。\n\n'
          + 'Admin console: plain messages are not relayed. Reply to a relayed message to answer a user.',
        reply_to_message_id: m.message_id,
      });
    }
    return;
  }
  await relayToUser(m, env, Number(uid));
}

/* ------------------------------ webhook self-registration ------------------------------ */

// Called on GET so that opening the Worker URL once registers (or repairs) the webhook.
// The fingerprint of origin + secret is cached in KV: repeat visits cost one KV read and
// no Telegram call. Dropping pending updates on (re)registration keeps stale backlogs out.
async function ensureWebhook(origin, env) {
  if (!env.STATE || !env.BOT_TOKEN) return '';
  const fp = cyrb53(`${origin}|${env.WEBHOOK_SECRET || ''}`);
  if ((await env.STATE.get('wh')) === fp) return '';
  const payload = {
    url: origin,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  };
  if (env.WEBHOOK_SECRET) payload.secret_token = env.WEBHOOK_SECRET;
  const res = await tg(env, 'setWebhook', payload);
  if (!res.ok) return `webhook register failed: ${res.description || 'unknown'}`;
  await env.STATE.put('wh', fp);
  return `webhook registered: ${origin}`;
}

/* ------------------------------ command menu ------------------------------ */

// setMyCommands is scoped: normal users only see /start, while the admin chat gets the
// full admin command list (Telegram shows the most specific scope). Registered on GET
// together with the webhook, and cached by admin chat + command list.
const USER_COMMANDS = [{ command: 'start', description: '开始使用 / Start' }];

const ADMIN_COMMANDS = [
  { command: 'ban', description: '封禁用户（回复其消息或填 uid）' },
  { command: 'unban', description: '解除封禁' },
  { command: 'trust', description: '永久信任，跳过验证' },
  { command: 'reset', description: '重置该用户的验证状态' },
  { command: 'info', description: '查看用户状态' },
  { command: 'stats', description: '今日放行 / 待审 / 拦截统计' },
  { command: 'addkw', description: '添加屏蔽词或 re:正则' },
  { command: 'delkw', description: '删除屏蔽词' },
  { command: 'listkw', description: '查看词表' },
  { command: 'id', description: '回显 chat_id / user_id' },
  { command: 'help', description: '命令列表与用法' },
];

async function ensureCommands(env) {
  if (!env.STATE || !env.BOT_TOKEN || !env.ADMIN_CHAT_ID) return '';
  const fp = cyrb53(`cm|${env.ADMIN_CHAT_ID}|${JSON.stringify([USER_COMMANDS, ADMIN_COMMANDS])}`);
  if ((await env.STATE.get('cm')) === fp) return '';
  const raw = String(env.ADMIN_CHAT_ID);
  const chatId = /^-?\d+$/.test(raw) ? Number(raw) : raw;
  const userRes = await tg(env, 'setMyCommands', { commands: USER_COMMANDS });
  const adminRes = await tg(env, 'setMyCommands', {
    commands: ADMIN_COMMANDS,
    scope: { type: 'chat', chat_id: chatId },
  });
  const btnRes = await tg(env, 'setChatMenuButton', {
    chat_id: chatId,
    menu_button: { type: 'commands' },
  });
  const failed = [userRes, adminRes, btnRes].find((r) => !r.ok);
  if (failed) return `command menu failed: ${failed.description || 'unknown'}`;
  await env.STATE.put('cm', fp);
  return 'command menu set (admin 11 commands, users /start)';
}

/* ------------------------------ entrypoint ------------------------------ */

async function handleUpdate(update, env) {
  if (update.callback_query) {
    await handleCallback(update.callback_query, env);
    return;
  }
  const m = update.message;
  if (!m || !m.chat) return;
  if (String(m.chat.id) === String(env.ADMIN_CHAT_ID)) {
    await handleAdminMessage(m, env);
    return;
  }
  if (m.chat.type === 'private' && !(m.from && m.from.is_bot)) {
    await handleUserMessage(m, env);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'GET') {
      let note = '';
      try {
        const lines = [];
        const w = await ensureWebhook(new URL(request.url).origin, env);
        if (w) lines.push(w);
        const c = await ensureCommands(env);
        if (c) lines.push(c);
        note = lines.join('\n');
      } catch (e) {
        console.log('SETUP_ERR', (e && e.stack) || e);
      }
      return new Response(`tg-feedback-bot ok${note ? `\n${note}` : ''}`);
    }
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    if (!env.STATE || !env.BOT_TOKEN || !env.ADMIN_CHAT_ID) {
      return new Response('missing env: need STATE KV, BOT_TOKEN, ADMIN_CHAT_ID', { status: 500 });
    }
    if (env.WEBHOOK_SECRET) {
      const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (got !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
    }
    let update;
    try {
      update = await request.json();
    } catch (e) {
      return new Response('bad request', { status: 400 });
    }
    try {
      await handleUpdate(update, env);
    } catch (e) {
      console.log('HANDLER_ERR', (e && e.stack) || e);
    }
    return new Response('OK');
  },
};
