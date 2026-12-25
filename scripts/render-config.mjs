#!/usr/bin/env node
/**
 * Render a deployable Wrangler config from the committed template, filling
 * placeholders and [vars] from environment variables. Lets a fork deploy
 * without editing tracked files, so `Sync fork` / `git pull` never conflicts.
 *
 *   KV_NAMESPACE_ID=... ADMIN_CHAT_ID=... node scripts/render-config.mjs
 *   CONFIG_OUT=wrangler.local.toml KV_NAMESPACE_ID=... ADMIN_CHAT_ID=... node scripts/render-config.mjs
 *
 * Inputs (all optional):
 *   KV_NAMESPACE_ID   id for the [[kv_namespaces]] binding
 *   any [vars] key    overrides that entry, e.g. ADMIN_CHAT_ID, LINK_POLICY,
 *                     KEYWORDS_LOCAL, RATE_LIMIT, VERIFY, ...
 *   CONFIG_TEMPLATE   source file (default: wrangler.toml)
 *   CONFIG_OUT        output file (default: wrangler.toml)
 *
 * Secrets (BOT_TOKEN, WEBHOOK_SECRET) are never written here; set them with
 * `wrangler secret put` or in the Worker's Settings > Variables and Secrets.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PLACEHOLDER = 'REPLACE_WITH_YOUR_KV_NAMESPACE_ID';
const src = resolve(process.env.CONFIG_TEMPLATE || 'wrangler.toml');
const out = resolve(process.env.CONFIG_OUT || 'wrangler.toml');

function fail(msg) {
  console.error(`[render-config] ${msg}`);
  process.exit(1);
}

const escapeToml = (s) =>
  String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');

if (!existsSync(src)) fail(`template not found: ${src}`);

const original = readFileSync(src, 'utf8');
const lines = original.split(/\r?\n/);
const applied = [];
let section = '';
const kv = (process.env.KV_NAMESPACE_ID ?? '').trim();

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];

  const header = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]?\]\s*(?:#.*)?$/);
  if (header) {
    section = header[1].trim();
    continue;
  }

  if (section === 'kv_namespaces') {
    const m = line.match(/^(\s*id\s*=\s*)"([^"]*)"(.*)$/);
    if (m && (m[2] === PLACEHOLDER || (kv && m[2] !== kv))) {
      if (!kv) {
        fail(
          `KV_NAMESPACE_ID is not set and ${src} still contains the placeholder id.\n` +
            'Create a KV namespace and pass its Namespace ID as KV_NAMESPACE_ID (see README step 3).'
        );
      }
      lines[i] = `${m[1]}"${escapeToml(kv)}"${m[3]}`;
      applied.push('kv_namespaces.id');
    }
    continue;
  }

  if (section === 'vars') {
    const m = line.match(/^(\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)"((?:[^"\\]|\\.)*)"(.*)$/);
    if (m) {
      const key = m[2];
      const raw = process.env[key];
      if (raw !== undefined) {
        lines[i] = `${m[1]}"${escapeToml(raw)}"${m[4]}`;
        applied.push(key);
      }
    }
  }
}

let text = lines.join('\n');

// Sanity check: the Worker refuses to start without ADMIN_CHAT_ID.
const admin = text.match(/^\s*ADMIN_CHAT_ID\s*=\s*"([^"]*)"/m);
if (!admin || !admin[1].trim()) {
  fail(
    'ADMIN_CHAT_ID is empty. Pass it as an environment variable or fill it in ' +
      'wrangler.toml (your numeric uid, or a private group id starting with -100).'
  );
}

writeFileSync(out, text, 'utf8');
console.log(
  `[render-config] wrote ${out}` +
    (applied.length ? ` (from env: ${[...new Set(applied)].join(', ')})` : '') +
    (original === text ? ' [unchanged]' : '')
);
