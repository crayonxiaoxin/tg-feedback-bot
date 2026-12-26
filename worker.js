// tg-feedback-bot — single-file Cloudflare Worker
// Two-way Telegram private-chat relay (Livegram-style) with layered anti-spam.
// Bind a KV namespace as STATE. Everything else is env vars; see README.md.

const API_BASE = 'https://api.telegram.org/bot';
const BUILD = '2026-12-27-burst2';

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

// Settings that can be changed at runtime via /set, /unset and the button panels.
// Stored in KV as cfg:<KEY>; when present they override the Dashboard env var.
const SETTABLE = {
  LINK_POLICY: { kind: 'enum', values: ['review', 'drop', 'off'] },
  BLOCK_FORWARD: { kind: 'enum', values: ['drop', 'review', 'off'] },
  BLOCK_VIA_BOT: { kind: 'enum', values: ['1', '0'] },
  VERIFY: { kind: 'enum', values: ['on', 'off'] },
  VERIFY_TTL_DAYS: { kind: 'int', min: 1, max: 3650 },
  VERIFY_MAX_FAILS: { kind: 'int', min: 1, max: 20 },
  VERIFY_LOCK_MIN: { kind: 'int', min: 1, max: 1440 },
  RATE_LIMIT: { kind: 'int', min: 1, max: 1000 },
  RATE_WINDOW: { kind: 'int', min: 1, max: 3600 },
  BURST_WINDOW: { kind: 'int', min: 1, max: 10 },
  BURST_LIMIT: { kind: 'int', min: 2, max: 20 },
  BURST_POLICY: { kind: 'enum', values: ['drop', 'review', 'off'] },
  BURST_MID_WINDOW: { kind: 'int', min: 3, max: 120 },
  BURST_MID_LIMIT: { kind: 'int', min: 2, max: 50 },
  BURST_MID_POLICY: { kind: 'enum', values: ['review', 'drop', 'off'] },
  BURST_RESET_VERIFY: { kind: 'enum', values: ['1', '0'] },
  BURST_NOTIFY: { kind: 'enum', values: ['1', '0'] },
  DUP_THRESHOLD: { kind: 'int', min: 0, max: 100 },
  MEDIA_BLOCK: { kind: 'list' },
  KEYWORDS_LOCAL: { kind: 'list' },
  BLOCKLIST_URL: { kind: 'url' },
  LINK_ALLOW: { kind: 'list' },
};

const SETTABLE_LABEL = {
  LINK_POLICY: '链接策略',
  BLOCK_FORWARD: '转发策略',
  BLOCK_VIA_BOT: '拦截 via_bot',
  VERIFY: '算术验证',
  VERIFY_TTL_DAYS: '验证有效期(天)',
  VERIFY_MAX_FAILS: '验证容错次数',
  VERIFY_LOCK_MIN: '验证锁定时长(分)',
  RATE_LIMIT: '频率上限(条)',
  RATE_WINDOW: '频率窗口(秒)',
  BURST_WINDOW: '突发窗口(秒)',
  BURST_LIMIT: '突发条数',
  BURST_POLICY: '突发策略',
  BURST_MID_WINDOW: '中速突发窗口(秒)',
  BURST_MID_LIMIT: '中速突发条数',
  BURST_MID_POLICY: '中速突发策略',
  BURST_RESET_VERIFY: '突发后重置验证',
  BURST_NOTIFY: '突发提示',
  DUP_THRESHOLD: '重复文案阈值',
  MEDIA_BLOCK: '拦截媒体类型',
  KEYWORDS_LOCAL: '本地词表',
  BLOCKLIST_URL: '远程词表URL',
  LINK_ALLOW: '链接白名单',
};

// One-tap cycling buttons on the /set main panel (no typing needed).
const QUICK_CYCLE = {
  LINK_POLICY: ['review', 'drop', 'off'],
  BLOCK_FORWARD: ['drop', 'review', 'off'],
  VERIFY: ['on', 'off'],
  BLOCK_VIA_BOT: ['1', '0'],
  DUP_THRESHOLD: ['3', '5', '0'],
};

// Remaining settings, grouped for the interactive /set panel.
const SETTING_GROUPS = [
  { id: 'freq', label: '⏱ 验证与频率', keys: ['VERIFY_TTL_DAYS', 'VERIFY_MAX_FAILS', 'VERIFY_LOCK_MIN', 'RATE_LIMIT', 'RATE_WINDOW', 'BURST_WINDOW', 'BURST_LIMIT', 'BURST_POLICY', 'BURST_MID_WINDOW', 'BURST_MID_LIMIT', 'BURST_MID_POLICY', 'BURST_RESET_VERIFY', 'BURST_NOTIFY'] },
  { id: 'link', label: '🔗 链接与媒体', keys: ['LINK_ALLOW', 'MEDIA_BLOCK'] },
  { id: 'list', label: '📝 词表与远程', keys: ['KEYWORDS_LOCAL', 'BLOCKLIST_URL'] },
];

const INT_PRESETS = {
  VERIFY_TTL_DAYS: [7, 30, 90],
  VERIFY_MAX_FAILS: [1, 3, 5],
  VERIFY_LOCK_MIN: [15, 60, 1440],
  RATE_LIMIT: [20, 45, 60, 100],
  RATE_WINDOW: [30, 60, 120],
  BURST_WINDOW: [1, 2, 5],
  BURST_LIMIT: [3, 5, 10],
  BURST_MID_WINDOW: [10, 20, 30],
  BURST_MID_LIMIT: [4, 6, 10],
  DUP_THRESHOLD: [0, 3, 5, 10],
};

const ASK_TTL = 600; // seconds, guided text input
const CONFIRM_TTL = 120; // seconds, destructive-action confirmation

const CFG_FALLBACK = {
  BLOCK_FORWARD: 'drop', BLOCK_VIA_BOT: '1', LINK_POLICY: 'review',
  RATE_LIMIT: '45', RATE_WINDOW: '60', VERIFY: 'on',
  VERIFY_TTL_DAYS: '30', VERIFY_MAX_FAILS: '3', VERIFY_LOCK_MIN: '60',
  BURST_WINDOW: '2', BURST_LIMIT: '3', BURST_POLICY: 'drop',
  BURST_MID_WINDOW: '20', BURST_MID_LIMIT: '6', BURST_MID_POLICY: 'review',
  BURST_RESET_VERIFY: '1', BURST_NOTIFY: '1',
  DUP_THRESHOLD: '3',
};

function effectiveOf(env, key) {
  const v = env[key];
  if (v !== undefined && v !== null && String(v) !== '') return String(v);
  return CFG_FALLBACK[key] || '';
}

async function loadCfg(env) {
  const o = { ...env };
  if (env.STATE) {
    const keys = Object.keys(SETTABLE);
    const vals = await Promise.all(keys.map((k) => env.STATE.get(`cfg:${k}`).catch(() => null)));
    keys.forEach((k, i) => {
      if (vals[i] !== null && vals[i] !== undefined) o[k] = vals[i];
    });
  }
  return {
    blockForward: effectiveOf(o, 'BLOCK_FORWARD').toLowerCase(), // drop | review | off
    blockViaBot: effectiveOf(o, 'BLOCK_VIA_BOT').toLowerCase() !== '0',
    linkPolicy: effectiveOf(o, 'LINK_POLICY').toLowerCase(), // review | drop | off
    rateLimit: intOf(effectiveOf(o, 'RATE_LIMIT'), 45),
    rateWindow: intOf(effectiveOf(o, 'RATE_WINDOW'), 60),
    burstWindow: intOf(effectiveOf(o, 'BURST_WINDOW'), 2),
    burstLimit: intOf(effectiveOf(o, 'BURST_LIMIT'), 3),
    burstPolicy: effectiveOf(o, 'BURST_POLICY').toLowerCase(), // drop | review | off
    burstMidWindow: intOf(effectiveOf(o, 'BURST_MID_WINDOW'), 20),
    burstMidLimit: intOf(effectiveOf(o, 'BURST_MID_LIMIT'), 6),
    burstMidPolicy: effectiveOf(o, 'BURST_MID_POLICY').toLowerCase(), // review | drop | off
    burstResetVerify: effectiveOf(o, 'BURST_RESET_VERIFY').toLowerCase() !== '0',
    burstNotify: effectiveOf(o, 'BURST_NOTIFY').toLowerCase() !== '0',
    verify: effectiveOf(o, 'VERIFY').toLowerCase() !== 'off',
    verifyTtlDays: intOf(effectiveOf(o, 'VERIFY_TTL_DAYS'), 30),
    verifyMaxFails: intOf(effectiveOf(o, 'VERIFY_MAX_FAILS'), 3),
    verifyLockMin: intOf(effectiveOf(o, 'VERIFY_LOCK_MIN'), 60),
    mediaBlock: listOf(o.MEDIA_BLOCK).map((s) => s.toLowerCase()),
    dupThreshold: intOf(effectiveOf(o, 'DUP_THRESHOLD'), 3),
    envKeywords: listOf(o.KEYWORDS_LOCAL),
    blocklistUrl: o.BLOCKLIST_URL || '',
    linkAllow: listOf(o.LINK_ALLOW).map((s) => s.toLowerCase()),
  };
}

function parseSetting(key, value) {
  const spec = SETTABLE[key];
  if (!spec) return { ok: false, msg: `未知配置项: ${key}` };
  const v = String(value || '').trim();
  if (!v) return { ok: false, msg: '用法: /set <KEY> <值>' };
  if (spec.kind === 'enum') {
    const low = v.toLowerCase();
    if (!spec.values.includes(low)) return { ok: false, msg: `可选值: ${spec.values.join(' / ')}` };
    return { ok: true, value: low };
  }
  if (spec.kind === 'int') {
    const n = Number(v);
    if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
      return { ok: false, msg: `需为 ${spec.min}–${spec.max} 的整数` };
    }
    return { ok: true, value: String(n) };
  }
  if (spec.kind === 'url' && !/^https?:\/\//i.test(v)) {
    return { ok: false, msg: '需以 http:// 或 https:// 开头' };
  }
  return { ok: true, value: v };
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

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function linkHit(msg, raw, allow) {
  if (!allow || !allow.length) return hasLinkEntity(msg) || LINK_RE.test(raw);
  // Drop whole tokens (including the URL scheme) that contain a whitelisted entry.
  const allowRe = new RegExp(
    `[^\\s,，;；、)"'<>]*(?:${allow.map(escapeRegExp).join('|')})[^\\s,，;；、)"'<>]*`,
    'gi'
  );
  const text = raw.replace(allowRe, '');
  const ents = msg.entities || msg.caption_entities || [];
  const entityHit = ents.some((e) => {
    if (e.type !== 'url' && e.type !== 'text_link' && e.type !== 'mention' && e.type !== 'phone_number') {
      return false;
    }
    const frag = (e.type === 'text_link' ? e.url || '' : raw.slice(e.offset, e.offset + e.length)).toLowerCase();
    return !allow.some((a) => frag.includes(a));
  });
  return entityHit || LINK_RE.test(text);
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
  // 4. links / mentions / phone numbers (LINK_ALLOW entries are exempt)
  if (cfg.linkPolicy && cfg.linkPolicy !== 'off' && linkHit(msg, raw, cfg.linkAllow)) {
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

// Sliding-window hit: true when the arriving message is the Nth within winSec.
async function burstWindowHit(env, key, winSec, limit) {
  const now = Date.now();
  const win = Math.max(1, winSec) * 1000;
  let d = await readJson(env, key, null);
  if (!d || typeof d !== 'object' || !Array.isArray(d.t)) d = { t: [] };
  d.t = d.t.filter((ts) => now - ts < win);
  const hit = d.t.length + 1 >= limit;
  d.t.push(now);
  await env.STATE.put(key, JSON.stringify(d), { expirationTtl: Math.max(30, winSec + 5) });
  return hit;
}

async function burstNotify(env, uid, m) {
  const warnKey = `bsw:${uid}`;
  if ((await env.STATE.get(warnKey)) !== null) return;
  await env.STATE.put(warnKey, '1', { expirationTtl: 60 });
  const payload = {
    chat_id: uid,
    text: '⏳ 发送太快了，请稍后再试。\n⏳ Slow down a bit.',
    allow_sending_without_reply: true,
  };
  if (m && m.message_id) payload.reply_to_message_id = m.message_id;
  await tg(env, 'sendMessage', payload);
}

// Two sliding windows: a short sharp burst (default 2s/3) and a slower sustained
// burst (default 20s/6) that catches scripts pacing messages just above the short
// window. A hard burst drop can also invalidate the captcha verification.
// Returns null or { action: 'drop' | 'review', reason: 'burst' | 'burst_mid' }.
async function burstHit(env, uid, cfg, m) {
  const shortOn = cfg.burstPolicy !== 'off';
  const midOn = cfg.burstMidPolicy !== 'off';
  if (!shortOn && !midOn) return null;
  const short = shortOn && (await burstWindowHit(env, `bs:${uid}`, cfg.burstWindow, cfg.burstLimit));
  const mid = midOn && (await burstWindowHit(env, `bm:${uid}`, cfg.burstMidWindow, cfg.burstMidLimit));
  if (!short && !mid) return null;

  const dropShort = !!(short && cfg.burstPolicy === 'drop');
  const dropMid = !!(mid && cfg.burstMidPolicy === 'drop');
  const drop = dropShort || dropMid;
  const reason = dropShort ? 'burst' : dropMid ? 'burst_mid' : short ? 'burst' : 'burst_mid';
  if (drop) {
    if (cfg.burstNotify) await burstNotify(env, uid, m);
    if (cfg.burstResetVerify) await env.STATE.delete(`v:${uid}`);
    return { action: 'drop', reason };
  }
  return { action: 'review', reason };
}

async function bump(env, action, reason) {
  try {
    const key = `st:${todayCST()}`;
    let s = await readJson(env, key, null);
    if (!s || typeof s !== 'object') s = { p: 0, r: 0, d: 0, x: {} };
    if (action === 'pass') s.p += 1;
    else if (action === 'review') s.r += 1;
    else if (reason === 'verify') s.v = (s.v || 0) + 1;
    else if (reason === 'rate') s.f = (s.f || 0) + 1;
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
  d.n = (d.n || 0) + 1;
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

async function sendChallenge(env, uid) {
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
  const cfg = await loadCfg(env);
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
        await sendChallenge(env, uid);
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

  // captcha gate (pre-check so the original message can be auto-delivered after verification)
  if (cfg.verify && !(await isVerified(env, uid))) {
    const keywords = await loadKeywords(env, cfg);
    const pre = inspect(m, { ...cfg, keywords });
    if (pre.action !== 'drop') {
      await env.STATE.put(
        `pd:${uid}`,
        JSON.stringify({
          c: m.chat.id,
          m: m.message_id,
          reason: pre.action === 'review' ? pre.reason : null,
          exp: Date.now() + 10 * 60000,
        }),
        { expirationTtl: 660 }
      );
    }
    await sendChallenge(env, uid);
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

  // layer 6: burst detection (short + sustained sliding windows)
  let reason = res.action === 'review' ? res.reason : null;
  const burst = await burstHit(env, uid, cfg, m);
  if (burst) {
    if (burst.action === 'drop') {
      await bump(env, 'drop', burst.reason);
      return;
    }
    reason = burst.reason;
  }

  // layer 7: duplicate text across distinct users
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
  // Banned users must not be able to revive an old challenge (or trigger pd: auto-delivery).
  if (await env.STATE.get(`bn:${uid}`)) {
    await env.STATE.delete(`pd:${uid}`);
    return answerCallback(env, q.id, '', true);
  }
  if (!q.from || q.from.id !== uid) {
    return answerCallback(env, q.id, '这个验证不是发给你的 / Not for you');
  }
  const cfg = await loadCfg(env);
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
        text: '✅ 验证通过，已自动转达你的第一条消息。\n✅ Verified! Your first message has been forwarded.',
        reply_markup: { inline_keyboard: [] },
      });
    }
    // auto-deliver the message that triggered the challenge (only message IDs are stored)
    const pd = await readJson(env, `pd:${uid}`, null);
    await env.STATE.delete(`pd:${uid}`);
    if (pd && pd.c && pd.m && Date.now() < (pd.exp || 0)) {
      const from = q.from || {};
      const pseudo = {
        chat: { id: pd.c },
        message_id: pd.m,
        from: {
          id: uid,
          first_name: [from.first_name, from.last_name].filter(Boolean).join(' '),
          username: from.username,
        },
      };
      await deliver(pseudo, env, uid, pd.reason || null);
      await bump(env, pd.reason ? 'review' : 'pass', pd.reason || undefined);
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
    await env.STATE.delete(`pd:${uid}`);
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

async function isAdminCallback(env, q) {
  const msg = q.message;
  const adminIds = listOf(env.ADMIN_IDS).map(Number);
  const fromAdminChat = msg && String(msg.chat.id) === String(env.ADMIN_CHAT_ID);
  const fromAdmin = !adminIds.length || adminIds.includes(q.from && q.from.id);
  return fromAdminChat && fromAdmin;
}

async function redrawPanel(env, msg, panel) {
  if (!msg || !msg.chat || !msg.message_id) return;
  await tg(env, 'editMessageText', {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    text: panel.text,
    reply_markup: panel.reply_markup || { inline_keyboard: [] },
  });
}

// Banning clears any active verification / pending delivery so a stale challenge
// button can never bypass the ban.
async function banUser(env, uid) {
  await Promise.all([
    env.STATE.put(`bn:${uid}`, '1'),
    env.STATE.delete(`v:${uid}`),
    env.STATE.delete(`tr:${uid}`),
    env.STATE.delete(`chl:${uid}`),
    env.STATE.delete(`pd:${uid}`),
  ]);
}

async function handleReviewCallback(q, env) {
  if (!(await isAdminCallback(env, q))) return answerCallback(env, q.id, '无权限 / not allowed', true);
  const parts = String(q.data || '').split('|');
  const act = parts[1];
  const uid = Number(parts[2]);
  if (act === 'b') {
    await banUser(env, uid);
    await editReviewCard(env, q, `🚫 已拉黑 ${uid}`);
    return answerCallback(env, q.id, '🚫 已拉黑');
  }
  if (act === 'a') {
    await editReviewCard(env, q, `✅ 已放行 ${uid}`);
    return answerCallback(env, q.id, '✅ 已放行');
  }
  return answerCallback(env, q.id, '');
}

async function handleSettingsCallback(q, env) {
  if (!(await isAdminCallback(env, q))) return answerCallback(env, q.id, '无权限 / not allowed', true);
  const parts = String(q.data || '').split('|');
  const act = parts[1];
  const key = parts[2];
  const chatId = q.message.chat.id;
  const { values, overridden } = await currentSettings(env);
  const custom = new Set(overridden);

  if (act === 'c') {
    const cycle = QUICK_CYCLE[key];
    if (!cycle) return answerCallback(env, q.id, '未知项', true);
    const i = cycle.indexOf(values[key]);
    const next = cycle[(i + 1) % cycle.length];
    await env.STATE.put(`cfg:${key}`, next);
    values[key] = next;
    await redrawPanel(env, q.message, await settingsPanel(env, values));
    return answerCallback(env, q.id, `${SETTABLE_LABEL[key]} → ${next}`);
  }
  if (act === 'm' || act === 'b') {
    await redrawPanel(env, q.message, await groupPanel(env, key, values));
    return answerCallback(env, q.id, '');
  }
  if (act === 'h') {
    await redrawPanel(env, q.message, await settingsPanel(env, values));
    return answerCallback(env, q.id, '');
  }
  if (act === 'd') {
    if (!SETTABLE[key]) return answerCallback(env, q.id, '未知项', true);
    await redrawPanel(env, q.message, await detailPanel(env, key, values));
    return answerCallback(env, q.id, '');
  }
  if (act === 'v') {
    const parsed = parseSetting(key, parts.slice(3).join('|'));
    if (!parsed.ok) return answerCallback(env, q.id, parsed.msg, true);
    await env.STATE.put(`cfg:${key}`, parsed.value);
    values[key] = parsed.value;
    await redrawPanel(env, q.message, await detailPanel(env, key, values));
    return answerCallback(env, q.id, `${SETTABLE_LABEL[key]} → ${parsed.value}`);
  }
  if (act === 'i') {
    const spec = SETTABLE[key];
    if (!spec || spec.kind !== 'int') return answerCallback(env, q.id, '未知项', true);
    const step = Number(parts[3]);
    if (!Number.isFinite(step)) return answerCallback(env, q.id, '非法步进', true);
    const next = Math.max(spec.min, Math.min(spec.max, intOf(values[key], spec.min) + step));
    await env.STATE.put(`cfg:${key}`, String(next));
    values[key] = String(next);
    await redrawPanel(env, q.message, await detailPanel(env, key, values));
    return answerCallback(env, q.id, `${SETTABLE_LABEL[key]} → ${next}`);
  }
  if (act === 'p') {
    if (!SETTABLE[key]) return answerCallback(env, q.id, '未知项', true);
    await issueAsk(env, chatId, { kind: 'set', key });
    return answerCallback(env, q.id, '请直接发送内容');
  }
  if (act === 'a') {
    const items = listOf(values[key]);
    const idx = Number(parts[3]);
    if (!SETTABLE[key] || !Number.isInteger(idx) || idx < 0 || idx >= items.length) {
      return answerCallback(env, q.id, '内容已变化，请重新打开', true);
    }
    const res = await issueConfirm(env, chatId, { act: 'list_del', key, idx, val: items[idx] });
    return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
  }
  if (act === 'z') {
    if (!SETTABLE[key] || !custom.has(key)) return answerCallback(env, q.id, '当前没有可清空的内容', true);
    const res = await issueConfirm(env, chatId, { act: 'list_clear', key, n: listOf(values[key]).length });
    return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
  }
  if (act === 'r') {
    if (key === '*') {
      if (!overridden.length) return answerCallback(env, q.id, '已是全部默认');
      const res = await issueConfirm(env, chatId, { act: 'cfg_reset_all', n: overridden.length });
      return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
    }
    if (!SETTABLE[key]) return answerCallback(env, q.id, '未知项', true);
    if (!custom.has(key)) return answerCallback(env, q.id, '已是默认');
    const res = await issueConfirm(env, chatId, { act: 'cfg_reset', key });
    return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
  }
  return answerCallback(env, q.id, '');
}

async function handleKeywordCallback(q, env) {
  if (!(await isAdminCallback(env, q))) return answerCallback(env, q.id, '无权限 / not allowed', true);
  const parts = String(q.data || '').split('|');
  const act = parts[1];
  const chatId = q.message.chat.id;
  const list = await readJson(env, 'kw', []);
  if (act === 'ask') {
    await issueAsk(env, chatId, { kind: 'delkw' });
    return answerCallback(env, q.id, '请直接发送序号或关键词');
  }
  if (act === 'clear') {
    if (!Array.isArray(list) || !list.length) return answerCallback(env, q.id, '词表为空', true);
    const res = await issueConfirm(env, chatId, { act: 'kw_clear', n: list.length });
    return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
  }
  const idx = Number(parts[2]);
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
    return answerCallback(env, q.id, '词表已变化，请重新打开 /delkw', true);
  }
  const res = await issueConfirm(env, chatId, { act: 'kw_del', idx, val: list[idx] });
  return answerCallback(env, q.id, res.ok ? '请确认' : res.msg, !res.ok);
}

async function handleCancelCallback(q, env) {
  if (!(await isAdminCallback(env, q))) return answerCallback(env, q.id, '无权限 / not allowed', true);
  const chatId = q.message.chat.id;
  await Promise.all([clearAsk(env, chatId), clearConfirm(env, chatId)]);
  await redrawPanel(env, q.message, { text: '已取消', reply_markup: { inline_keyboard: [] } });
  return answerCallback(env, q.id, '已取消');
}

async function handleConfirmCallback(q, env) {
  if (!(await isAdminCallback(env, q))) return answerCallback(env, q.id, '无权限 / not allowed', true);
  const act = String(q.data || '').split('|')[1];
  const chatId = q.message.chat.id;
  if (act === 'no') {
    await clearConfirm(env, chatId);
    await redrawPanel(env, q.message, { text: '已取消', reply_markup: { inline_keyboard: [] } });
    return answerCallback(env, q.id, '已取消');
  }
  if (act !== 'ok') return answerCallback(env, q.id, '');
  const st = await readState(env, cfmKey(chatId), CONFIRM_TTL);
  if (!st) {
    await redrawPanel(env, q.message, { text: '⚠️ 确认已过期，请重新操作', reply_markup: { inline_keyboard: [] } });
    return answerCallback(env, q.id, '已过期', true);
  }
  const digest = await confirmDigest(env, st);
  if (digest === null || digest !== st.digest) {
    await clearConfirm(env, chatId);
    await redrawPanel(env, q.message, { text: '⚠️ 内容已变化，请重新操作', reply_markup: { inline_keyboard: [] } });
    return answerCallback(env, q.id, '内容已变化', true);
  }
  await clearConfirm(env, chatId);
  const msg = await applyConfirm(env, st);
  await redrawPanel(env, q.message, { text: msg, reply_markup: { inline_keyboard: [] } });
  return answerCallback(env, q.id, msg);
}

async function handleCallback(q, env) {
  const data = String(q.data || '');
  if (data === 'noop') return answerCallback(env, q.id, '');
  if (data.startsWith('v|')) return handleVerifyCallback(q, env);
  if (data.startsWith('r|')) return handleReviewCallback(q, env);
  if (data.startsWith('s|')) return handleSettingsCallback(q, env);
  if (data.startsWith('k|')) return handleKeywordCallback(q, env);
  if (data.startsWith('x|')) return handleCancelCallback(q, env);
  if (data.startsWith('y|')) return handleConfirmCallback(q, env);
  return answerCallback(env, q.id, '');
}

/* ------------------------------ admin side ------------------------------ */

async function replyTo(env, m, text, reply_markup) {
  const payload = {
    chat_id: m.chat.id,
    text,
    reply_to_message_id: m.message_id,
    allow_sending_without_reply: true,
  };
  if (reply_markup) payload.reply_markup = reply_markup;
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

async function currentSettings(env) {
  const keys = Object.keys(SETTABLE);
  const vals = await Promise.all(keys.map((k) => env.STATE.get(`cfg:${k}`).catch(() => null)));
  const values = {};
  const overridden = [];
  keys.forEach((k, i) => {
    const custom = vals[i] !== null && vals[i] !== undefined;
    values[k] = custom ? String(vals[i]) : effectiveOf(env, k);
    if (custom) overridden.push(k);
  });
  return { values, overridden };
}

/* ---------------------- guided input & confirmations ---------------------- */

const askKey = (chatId) => `ask:${chatId}`;
const cfmKey = (chatId) => `cfm:${chatId}`;

async function readState(env, key, ttlSec) {
  const raw = await env.STATE.get(key);
  if (!raw) return null;
  let st;
  try {
    st = JSON.parse(raw);
  } catch {
    await env.STATE.delete(key);
    return null;
  }
  if (!st || !st.exp || st.exp < Date.now()) {
    await env.STATE.delete(key);
    return null;
  }
  return st;
}

async function clearAsk(env, chatId) {
  if ((await env.STATE.get(askKey(chatId))) !== null) await env.STATE.delete(askKey(chatId));
}

async function clearConfirm(env, chatId) {
  if ((await env.STATE.get(cfmKey(chatId))) !== null) await env.STATE.delete(cfmKey(chatId));
}

async function setAsk(env, chatId, st) {
  await Promise.all([
    env.STATE.delete(cfmKey(chatId)),
    env.STATE.put(askKey(chatId), JSON.stringify({ ...st, exp: Date.now() + ASK_TTL * 1000 }), { expirationTtl: ASK_TTL }),
  ]);
}

async function setConfirm(env, chatId, st) {
  await Promise.all([
    env.STATE.delete(askKey(chatId)),
    env.STATE.put(cfmKey(chatId), JSON.stringify({ ...st, exp: Date.now() + CONFIRM_TTL * 1000 }), { expirationTtl: CONFIRM_TTL }),
  ]);
}

function settingValuesHint(key) {
  const spec = SETTABLE[key];
  if (!spec) return '';
  if (spec.kind === 'enum') return `\n可选: ${spec.values.join(' / ')}`;
  if (spec.kind === 'int') return `\n范围: ${spec.min}–${spec.max} 的整数`;
  if (spec.kind === 'url') return '\n需以 http:// 或 https:// 开头';
  return '\n多项用逗号分隔';
}

function askPanel(st) {
  const hints = {
    addkw: '请直接发送要添加的关键词（支持 re:正则，一行可写多条）',
    delkw: '请发送要删除的序号或关键词原文',
    set: `请发送「${SETTABLE_LABEL[st.key] || st.key}」的值`,
    uid: `请发送要执行 /${st.cmd || 'ban'} 的数字 uid`,
  };
  return {
    text: `✍️ ${hints[st.kind] || '请发送内容'}${st.kind === 'set' ? settingValuesHint(st.key) : ''}\n`
      + '发送 /cancel 或点下方按钮取消（10 分钟内有效）',
    reply_markup: { inline_keyboard: [[{ text: '❌ 取消', callback_data: 'x|c' }]] },
  };
}

async function issueAsk(env, chatId, st) {
  await setAsk(env, chatId, { ...st, chat_id: chatId });
  const p = askPanel(st);
  const res = await tg(env, 'sendMessage', { chat_id: chatId, text: p.text, reply_markup: p.reply_markup });
  const mid = res && res.result && res.result.message_id;
  if (mid) {
    const cur = await readState(env, askKey(chatId), ASK_TTL);
    if (cur) await env.STATE.put(askKey(chatId), JSON.stringify({ ...cur, msg_id: mid }));
  }
}

async function finishPrompt(env, st, text) {
  if (!st || !st.msg_id) return;
  await tg(env, 'editMessageText', {
    chat_id: st.chat_id,
    message_id: st.msg_id,
    text,
    reply_markup: { inline_keyboard: [] },
  });
}

async function confirmDigest(env, st) {
  if (st.act === 'kw_del' || st.act === 'kw_clear') {
    return JSON.stringify(await readJson(env, 'kw', []));
  }
  if (st.act === 'cfg_reset_all') {
    const { overridden } = await currentSettings(env);
    return JSON.stringify(overridden.slice().sort());
  }
  if (st.act === 'list_del' || st.act === 'list_clear') {
    const { values } = await currentSettings(env);
    return String(values[st.key] || '');
  }
  if (st.act === 'cfg_reset') {
    return String((await env.STATE.get(`cfg:${st.key}`)) ?? '');
  }
  return null;
}

function confirmDescriptor(st) {
  if (st.act === 'kw_del') return { label: `删除动态词「${st.val}」`, detail: `序号 ${st.idx + 1}` };
  if (st.act === 'kw_clear') return { label: '清空动态词表', detail: `共 ${st.n} 条` };
  if (st.act === 'list_del') return { label: `删除「${SETTABLE_LABEL[st.key]}」中的「${st.val}」`, detail: st.key };
  if (st.act === 'list_clear') return { label: `清空「${SETTABLE_LABEL[st.key]}」`, detail: `共 ${st.n} 项` };
  if (st.act === 'cfg_reset') return { label: `恢复「${SETTABLE_LABEL[st.key]}」默认`, detail: st.key };
  if (st.act === 'cfg_reset_all') return { label: '恢复全部默认', detail: `清除 ${st.n} 项在线覆盖` };
  return { label: '执行操作', detail: '' };
}

async function issueConfirm(env, chatId, st) {
  const digest = await confirmDigest(env, st);
  if (digest === null) return { ok: false, msg: '操作对象不存在或已变化' };
  await setConfirm(env, chatId, { ...st, digest });
  const { label, detail } = confirmDescriptor(st);
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: `⚠️ 确认${label}？\n${detail}\n\n有效期 ${CONFIRM_TTL} 秒，点确认后执行`,
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ 确认', callback_data: 'y|ok' },
        { text: '❌ 取消', callback_data: 'y|no' },
      ]],
    },
  });
  return { ok: true };
}

async function applyConfirm(env, st) {
  if (st.act === 'kw_del' || st.act === 'kw_clear') {
    const list = await readJson(env, 'kw', []);
    if (st.act === 'kw_clear') {
      await env.STATE.put('kw', '[]');
      return '🗑 已清空动态词表';
    }
    const [removed] = list.splice(st.idx, 1);
    await env.STATE.put('kw', JSON.stringify(list));
    return `🗑 已删除「${removed}」（剩 ${list.length} 条）`;
  }
  if (st.act === 'list_del' || st.act === 'list_clear') {
    const { values } = await currentSettings(env);
    const items = listOf(values[st.key]);
    if (st.act === 'list_clear') {
      await env.STATE.put(`cfg:${st.key}`, '');
      return `🗑 已清空「${SETTABLE_LABEL[st.key]}」`;
    }
    const [removed] = items.splice(st.idx, 1);
    await env.STATE.put(`cfg:${st.key}`, items.join(','));
    return `🗑 已删除「${SETTABLE_LABEL[st.key]}」中的「${removed}」`;
  }
  if (st.act === 'cfg_reset_all') {
    await Promise.all(Object.keys(SETTABLE).map((k) => env.STATE.delete(`cfg:${k}`)));
    return '↩ 已恢复全部默认';
  }
  if (st.act === 'cfg_reset') {
    await env.STATE.delete(`cfg:${st.key}`);
    return `↩ ${SETTABLE_LABEL[st.key]} (${st.key}) 已恢复默认`;
  }
  return '已执行';
}

async function applyUserAction(env, cmd, uid) {
  if (cmd === 'ban') {
    await banUser(env, uid);
    return `🚫 已封禁 ${uid}（静默无视其所有消息）`;
  }
  if (cmd === 'unban') {
    await env.STATE.delete(`bn:${uid}`);
    return `✅ 已解封 ${uid}`;
  }
  if (cmd === 'trust') {
    await env.STATE.put(`tr:${uid}`, '1');
    return `🌟 已永久信任 ${uid}（免验证）`;
  }
  if (cmd === 'reset') {
    await Promise.all([env.STATE.delete(`tr:${uid}`), env.STATE.delete(`v:${uid}`), env.STATE.delete(`chl:${uid}`)]);
    return `🔄 已重置 ${uid} 的验证状态`;
  }
  const [ban, tr, vRaw, un, tp] = await Promise.all([
    env.STATE.get(`bn:${uid}`),
    env.STATE.get(`tr:${uid}`),
    env.STATE.get(`v:${uid}`),
    env.STATE.get(`un:${uid}`),
    env.STATE.get(`tp:${uid}`),
  ]);
  const verified = ban
    ? '已封禁（验证不再生效）'
    : tr
      ? '永久信任'
      : vRaw && Number(vRaw) > Date.now()
        ? `有效至 ${new Date(Number(vRaw)).toISOString().slice(0, 10)}`
        : '未验证';
  return `👤 ${uid}\n昵称: ${un || '未知'}\n状态: ${ban ? '🚫 已封禁' : '正常'}\n验证: ${verified}\n话题: ${tp || '-'}`;
}

async function handleAskInput(m, env, st) {
  const text = String(m.text || '').trim();
  if (!text) return;
  if (st.kind === 'addkw') {
    const words = text.split(/\r\n|\r|\n/).map((s) => s.trim()).filter(Boolean);
    if (!words.length) return replyTo(env, m, '未识别到关键词，请重发或点取消');
    const list = await readJson(env, 'kw', []);
    let added = 0;
    for (const w of words) {
      if (!list.includes(w)) {
        list.push(w);
        added += 1;
      }
    }
    await env.STATE.put('kw', JSON.stringify(list));
    await clearAsk(env, m.chat.id);
    const msg = added ? `✅ 已添加 ${added} 条屏蔽词（共 ${list.length} 条）` : `ℹ️ 关键词已存在（共 ${list.length} 条）`;
    await finishPrompt(env, st, msg);
    return replyTo(env, m, msg);
  }
  if (st.kind === 'delkw') {
    const list = await readJson(env, 'kw', []);
    let idx = -1;
    if (/^\d+$/.test(text)) idx = Number(text) - 1;
    else idx = list.indexOf(text);
    if (idx < 0 || idx >= list.length) {
      return replyTo(env, m, `未找到或序号超出范围（共 ${list.length} 条），请重发或点取消`);
    }
    const res = await issueConfirm(env, m.chat.id, { act: 'kw_del', idx, val: list[idx] });
    if (!res.ok) return replyTo(env, m, res.msg);
    return;
  }
  if (st.kind === 'set') {
    const parsed = parseSetting(st.key, text);
    if (!parsed.ok) return replyTo(env, m, `${parsed.msg}，请重发或点取消`);
    await env.STATE.put(`cfg:${st.key}`, parsed.value);
    await clearAsk(env, m.chat.id);
    const msg = `✅ ${SETTABLE_LABEL[st.key]} (${st.key}) = ${parsed.value}`;
    await finishPrompt(env, st, msg);
    return replyTo(env, m, msg);
  }
  if (st.kind === 'uid') {
    if (!/^\d+$/.test(text)) return replyTo(env, m, '请发送数字 uid，或点取消');
    await clearAsk(env, m.chat.id);
    const msg = await applyUserAction(env, st.cmd, text);
    await finishPrompt(env, st, msg);
    return replyTo(env, m, msg);
  }
}

/* ---------------------- interactive setting panels ---------------------- */

async function settingsPanel(env, values) {
  const v = values || (await currentSettings(env)).values;
  const keyboard = [];
  const quickKeys = Object.keys(QUICK_CYCLE);
  for (let i = 0; i < quickKeys.length; i += 2) {
    keyboard.push(quickKeys.slice(i, i + 2).map((key) => ({
      text: `${SETTABLE_LABEL[key]}: ${v[key]}`,
      callback_data: `s|c|${key}`,
    })));
  }
  keyboard.push([
    { text: '⏱ 验证与频率 ›', callback_data: 's|m|freq' },
    { text: '🔗 链接与媒体 ›', callback_data: 's|m|link' },
  ]);
  keyboard.push([
    { text: '📝 词表与远程 ›', callback_data: 's|m|list' },
    { text: '📋 全部配置', callback_data: 's|m|all' },
  ]);
  keyboard.push([{ text: '↩ 恢复全部默认', callback_data: 's|r|*' }]);
  return {
    text: '⚙️ 设置中心 · 点选即生效\n常用开关一键切换，其余项进分类查看',
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function groupPanel(env, groupId, values) {
  const group = SETTING_GROUPS.find((g) => g.id === groupId);
  const keys = group
    ? group.keys
    : [...Object.keys(QUICK_CYCLE), ...SETTING_GROUPS.flatMap((g) => g.keys)];
  const { values: v, overridden } = await currentSettings(env);
  const custom = new Set(overridden);
  const keyboard = [];
  for (let i = 0; i < keys.length; i += 2) {
    keyboard.push(keys.slice(i, i + 2).map((key) => ({
      text: `${SETTABLE_LABEL[key]}: ${v[key] || '(空)'}${custom.has(key) ? ' *' : ''}`,
      callback_data: `s|d|${key}`,
    })));
  }
  keyboard.push([{ text: '« 返回设置中心', callback_data: 's|h' }]);
  return {
    text: `${group ? group.label : '📋 全部配置'}\n点任意项进入设置（* 表示在线覆盖）`,
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function detailPanel(env, key, values) {
  const spec = SETTABLE[key];
  if (!spec) return null;
  const { values: v, overridden } = await currentSettings(env);
  const cur = values ? values[key] || '(空)' : v[key] || '(空)';
  const custom = new Set(overridden);
  const group = SETTING_GROUPS.find((g) => g.keys.includes(key));
  const back = group ? `s|b|${group.id}` : 's|h';
  const title = `${group ? group.label + ' › ' : '⚡ 快捷开关 › '}${SETTABLE_LABEL[key]}`;
  const header = `${title}\n当前: ${cur}${custom.has(key) ? ' [KV 覆盖]' : ' [默认]'}`;
  const keyboard = [];

  if (spec.kind === 'enum') {
    for (let i = 0; i < spec.values.length; i += 2) {
      keyboard.push(spec.values.slice(i, i + 2).map((x) => ({
        text: `${x === cur ? '✅ ' : ''}${x}`,
        callback_data: `s|v|${key}|${x}`,
      })));
    }
  } else if (spec.kind === 'int') {
    keyboard.push([
      { text: '−1', callback_data: `s|i|${key}|-1` },
      { text: cur, callback_data: 'noop' },
      { text: '+1', callback_data: `s|i|${key}|1` },
    ]);
    const presets = (INT_PRESETS[key] || []).filter((n) => n >= spec.min && n <= spec.max);
    for (let i = 0; i < presets.length; i += 3) {
      keyboard.push(presets.slice(i, i + 3).map((n) => ({
        text: `${String(n) === cur ? '✅ ' : ''}${n}`,
        callback_data: `s|v|${key}|${n}`,
      })));
    }
  } else {
    const items = listOf(cur);
    for (let i = 0; i < items.length; i += 2) {
      keyboard.push(items.slice(i, i + 2).map((it, j) => ({
        text: `🗑 ${String(it).slice(0, 16)}`,
        callback_data: `s|a|${key}|${i + j}`,
      })));
    }
    const row = [{ text: '✏️ 输入内容', callback_data: `s|p|${key}` }];
    if (items.length) row.push({ text: '🗑 清空', callback_data: `s|z|${key}` });
    keyboard.push(row);
  }
  keyboard.push([
    { text: '↩ 恢复默认', callback_data: `s|r|${key}` },
    { text: '« 返回', callback_data: back },
  ]);
  return { text: header, reply_markup: { inline_keyboard: keyboard } };
}

async function configPanel(env) {
  const { values, overridden } = await currentSettings(env);
  const custom = new Set(overridden);
  const lines = Object.keys(SETTABLE).map(
    (k) => `${SETTABLE_LABEL[k]} ${k}: ${values[k] || '(空)'}${custom.has(k) ? ' [KV]' : ''}`
  );
  const buttons = [];
  for (let i = 0; i < overridden.length; i += 2) {
    buttons.push(overridden.slice(i, i + 2).map((k) => ({
      text: `↩ ${SETTABLE_LABEL[k]}`,
      callback_data: `s|r|${k}`,
    })));
  }
  if (overridden.length) buttons.push([{ text: '↩ 恢复全部默认', callback_data: 's|r|*' }]);
  return {
    text: `⚙️ 当前配置\n${lines.join('\n')}\n\n在线修改: /set <KEY> <值> · 恢复: /unset <KEY>`,
    reply_markup: buttons.length ? { inline_keyboard: buttons } : undefined,
  };
}

async function kwPanel(env) {
  const list = await readJson(env, 'kw', []);
  if (!Array.isArray(list) || !list.length) {
    return {
      text: '📝 动态词表为空，可直接发送关键词添加',
      reply_markup: { inline_keyboard: [[{ text: '✍️ 手动输入', callback_data: 'k|ask' }]] },
    };
  }
  const buttons = [];
  for (let i = 0; i < list.length; i += 2) {
    buttons.push(list.slice(i, i + 2).map((w, j) => ({
      text: `🗑 ${i + j + 1}. ${String(w).slice(0, 18)}`,
      callback_data: `k|d|${i + j}`,
    })));
  }
  buttons.push([
    { text: '✍️ 手动输入', callback_data: 'k|ask' },
    { text: '🗑 清空全部', callback_data: 'k|clear' },
  ]);
  return { text: `📝 点按钮删除动态词（共 ${list.length} 条，删除需确认）`, reply_markup: { inline_keyboard: buttons } };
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
        await issueAsk(env, m.chat.id, { kind: 'uid', cmd });
        return;
      }
      return replyTo(env, m, await applyUserAction(env, cmd, uid));
    }
    case 'stats': {
      const s = (await readJson(env, `st:${todayCST()}`, null)) || { p: 0, r: 0, d: 0, v: 0, f: 0, x: {} };
      const xs = Object.entries(s.x || {}).sort((a, b) => b[1] - a[1]);
      const lines = xs.length ? xs.map(([k, v]) => `${k} ${v}`).join(' · ') : '-';
      return replyTo(
        env,
        m,
        `📊 今日 (${todayCST()}, UTC+8)\n放行 ${s.p || 0} · 待审 ${s.r || 0} · 拦截 ${s.d || 0}\n`
          + `验证引导 ${s.v || 0} · 限流 ${s.f || 0}\n原因: ${lines}`
      );
    }
    case 'addkw': {
      if (!rest) {
        await issueAsk(env, m.chat.id, { kind: 'addkw' });
        return;
      }
      const list = await readJson(env, 'kw', []);
      if (!list.includes(rest)) list.push(rest);
      await env.STATE.put('kw', JSON.stringify(list));
      return replyTo(env, m, `✅ 已添加屏蔽词: ${rest}（共 ${list.length} 条）`);
    }
    case 'delkw': {
      const list = await readJson(env, 'kw', []);
      if (!rest) {
        const p = await kwPanel(env);
        return replyTo(env, m, p.text, p.reply_markup);
      }
      let idx = -1;
      if (/^\d+$/.test(rest)) {
        idx = Number(rest) - 1;
        if (idx < 0 || idx >= list.length) return replyTo(env, m, `序号超出范围（共 ${list.length} 条）`);
      } else {
        idx = list.indexOf(rest);
      }
      if (idx < 0) return replyTo(env, m, `未找到: ${rest}`);
      await issueConfirm(env, m.chat.id, { act: 'kw_del', idx, val: list[idx] });
      return;
    }
    case 'listkw': {
      const list = await readJson(env, 'kw', []);
      const cache = await readJson(env, 'kwc', null);
      const remote = cache && Array.isArray(cache.words) ? cache.words.length : 0;
      const cfg = await loadCfg(env);
      const shown = list.slice(0, 30).map((w, i) => `${i + 1}. ${w}`).join('\n') || '-';
      return replyTo(
        env,
        m,
        `本地: ${cfg.envKeywords.length} 条 · 远程缓存: ${remote} 条 · 已添加: ${list.length} 条\n`
          + `${shown}${list.length > 30 ? '\n…' : ''}\n删除: /delkw <序号> 或直接 /delkw`
      );
    }
    case 'config': {
      const p = await configPanel(env);
      return replyTo(env, m, p.text, p.reply_markup);
    }
    case 'set': {
      if (!rest) {
        const p = await settingsPanel(env);
        return replyTo(env, m, p.text, p.reply_markup);
      }
      const parts = rest.split(/\s+/);
      const key = parts[0].toUpperCase();
      if (!SETTABLE[key]) return replyTo(env, m, `未知配置项: ${key}`);
      const val = parts.slice(1).join(' ');
      if (!val) {
        await issueAsk(env, m.chat.id, { kind: 'set', key });
        return;
      }
      const parsed = parseSetting(key, val);
      if (!parsed.ok) return replyTo(env, m, parsed.msg);
      await env.STATE.put(`cfg:${key}`, parsed.value);
      return replyTo(env, m, `✅ ${SETTABLE_LABEL[key]} (${key}) = ${parsed.value}`);
    }
    case 'unset': {
      if (!arg) {
        const p = await configPanel(env);
        return replyTo(env, m, p.text, p.reply_markup);
      }
      const key = arg.toUpperCase();
      if (!SETTABLE[key]) return replyTo(env, m, `未知配置项: ${key}`);
      if ((await env.STATE.get(`cfg:${key}`)) === null) {
        return replyTo(env, m, `↩ ${SETTABLE_LABEL[key]} 已是默认`);
      }
      await issueConfirm(env, m.chat.id, { act: 'cfg_reset', key });
      return;
    }
    case 'cancel': {
      await Promise.all([clearAsk(env, m.chat.id), clearConfirm(env, m.chat.id)]);
      return replyTo(env, m, '已取消');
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
        '命令（uid 可省略：回复用户消息或在其话题内发送即自动识别）:\n' +
          '/stats /ban /unban /info /trust /reset\n' +
          '/addkw [词] /delkw [序号] /listkw\n' +
          '/config /set [KEY 值] /unset [KEY] /cancel /id /help\n' +
          '/addkw 不带参数直接引导输入；/set 与 /delkw 不带参数弹出点按面板\n' +
          '删除 / 清空 / 恢复默认需二次确认\n' +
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
    await clearAsk(env, m.chat.id);
    await handleAdminCommand(m, env);
    return;
  }

  const ask = await readState(env, askKey(m.chat.id), ASK_TTL);
  if (ask) {
    await handleAskInput(m, env, ask);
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
  { command: 'stats', description: '今日放行 / 待审 / 拦截统计' },
  { command: 'ban', description: '封禁（回复用户消息即可，免填 uid）' },
  { command: 'unban', description: '解封（回复用户消息即可）' },
  { command: 'info', description: '查看用户状态（回复用户消息即可）' },
  { command: 'trust', description: '永久信任，跳过验证' },
  { command: 'reset', description: '重置该用户的验证状态' },
  { command: 'addkw', description: '添加屏蔽词（不带参数直接输入）' },
  { command: 'delkw', description: '删除屏蔽词（不带参数点选）' },
  { command: 'listkw', description: '查看词表（带序号）' },
  { command: 'config', description: '查看当前生效配置' },
  { command: 'set', description: '交互式设置中心（点选即生效）' },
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
  return `command menu set (admin ${ADMIN_COMMANDS.length} commands, users /start)`;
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
      return new Response(`tg-feedback-bot ok${note ? `\n${note}` : ''}`, {
        headers: { 'X-Bot-Build': BUILD },
      });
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
