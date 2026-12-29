#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

let mc = null;
try {
  mc = require('minecraft-protocol');
} catch (err) {
  console.warn('⚠️ Không load được minecraft-protocol:', err.message);
}

const _origLog = console.log;
const _origWarn = console.warn;
const _isDep = (a) => typeof a[0] === 'string' && a[0].includes('mojang auth servers no longer accept');
console.log = (...a) => { if (!_isDep(a)) _origLog(...a); };
console.warn = (...a) => { if (!_isDep(a)) _origWarn(...a); };

const PORT = parseInt(process.env.PORT || '8899', 10);
const HOST = process.env.HOST || '127.0.0.1';
const BASE_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;

const FILE_UNBANNED = path.join(BASE_DIR, 'donut_unbanned.txt');
const FILE_RENAME   = path.join(BASE_DIR, 'donut_need_rename.txt');
const FILE_BANNED   = path.join(BASE_DIR, 'donut_banned.txt');
const FILE_ERRORS   = path.join(BASE_DIR, 'donut_errors.txt');
const FILE_STATS    = path.join(BASE_DIR, 'donut_stats.txt');

const BLOCKED_IGN_PATTERNS = [/^Lin[A-Za-z0-9_]{4,}/i];
const IP_FLAGGED_RE = /illegal activity|ip has been involved|resetting your modem/i;
const TOKEN_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;

const DEFAULTS = {
  host: 'donutsmp.net',
  port: 25565,
  version: '1.21.11',
  delayMs: 3500,
  retryDelayMs: 6000,
  connectTimeout: 16000,
  playSettleMs: 3000,
  configSettleMs: 6500,
  maxAttempts: 2,
  webhookUrl: '',
  sendOnSuccess: true,
  sendOnAnomaly: true,
  skipChecked: true,
  screenshot: true,
  checkStats: true,
};

const state = {
  running: false,
  stopRequested: false,
  inputTotal: 0,
  total: 0,
  processed: 0,
  skipped: 0,
  counts: { UNBANNED: 0, NEED_RENAME: 0, BANNED: 0, ERROR: 0 },
  logs: [],
  sseClients: new Set(),
  activeFinish: null,
  startedAt: 0,
  lastElapsedMs: 0,
  unbannedList: [],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomUUID() {
  if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  return crypto.randomBytes(16).toString('hex');
}

function snapshotState() {
  let elapsedMs = 0;
  let etaMs = 0;
  if (state.running && state.startedAt) {
    elapsedMs = Date.now() - state.startedAt;
    const remaining = Math.max(0, state.total - state.processed);
    if (state.processed > 0 && state.total > 0) {
      etaMs = Math.round((elapsedMs / state.processed) * remaining);
    } else if (state.total > 0) {
      etaMs = remaining * (DEFAULTS.delayMs + 5000);
    }
  } else if (state.lastElapsedMs) {
    elapsedMs = state.lastElapsedMs;
  }
  return {
    running: state.running,
    stopRequested: state.stopRequested,
    inputTotal: state.inputTotal,
    total: state.total,
    processed: state.processed,
    skipped: state.skipped,
    counts: Object.assign({}, state.counts),
    elapsedMs,
    etaMs,
    unbannedCount: state.unbannedList.length,
  };
}

function broadcast(obj) {
  const data = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const res of state.sseClients) {
    try { res.write(data); } catch { state.sseClients.delete(res); }
  }
}

function addLog(level, message) {
  const entry = { t: Date.now(), level, message: String(message) };
  state.logs.push(entry);
  if (state.logs.length > 500) state.logs.shift();
  broadcast({ type: 'log', entry });
  console.log('[' + level + '] ' + message);
}

function emitState() { broadcast({ type: 'state', state: snapshotState() }); }
function emitProgress() { broadcast({ type: 'progress', state: snapshotState() }); }

function toInt(v, def, min) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return def;
  return Math.max(min, n);
}

function normalizeConfig(raw) {
  const cfg = Object.assign({}, DEFAULTS, raw || {});
  cfg.port = toInt(cfg.port, DEFAULTS.port, 1);
  cfg.delayMs = toInt(cfg.delayMs, DEFAULTS.delayMs, 0);
  cfg.retryDelayMs = toInt(cfg.retryDelayMs, DEFAULTS.retryDelayMs, 0);
  cfg.connectTimeout = toInt(cfg.connectTimeout, DEFAULTS.connectTimeout, 2000);
  cfg.playSettleMs = toInt(cfg.playSettleMs, DEFAULTS.playSettleMs, 500);
  cfg.configSettleMs = toInt(cfg.configSettleMs, DEFAULTS.configSettleMs, 1000);
  cfg.maxAttempts = toInt(cfg.maxAttempts, DEFAULTS.maxAttempts, 1);
  cfg.host = String(cfg.host || DEFAULTS.host);
  cfg.version = String(cfg.version || DEFAULTS.version);
  cfg.webhookUrl = String(cfg.webhookUrl || '');
  cfg.sendOnSuccess = !!cfg.sendOnSuccess;
  cfg.sendOnAnomaly = !!cfg.sendOnAnomaly;
  cfg.skipChecked = !!cfg.skipChecked;
  cfg.screenshot = !!cfg.screenshot;
  cfg.checkStats = cfg.checkStats !== false;
  return cfg;
}

function httpRequest(urlStr, opts) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, opts.headers || {});
    const body = opts.body;
    if (body && !headers['Content-Length']) headers['Content-Length'] = body.length;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('Request timeout')));
    if (body) req.write(body);
    req.end();
  });
}

async function fetchMinecraftProfile(token) {
  try {
    const res = await httpRequest('https://api.minecraftservices.com/minecraft/profile', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
    });
    if (res.status === 200) {
      let data;
      try { data = JSON.parse(res.body); } catch (e) { return { ok: false, reason: 'PROFILE_JSON_ERROR' }; }
      return { ok: true, ign: data.name, uuid: String(data.id || '').replace(/-/g, '') };
    }
    if (res.status === 404) return { ok: false, reason: 'NO_MINECRAFT (Acc không sở hữu MC Java)' };
    if (res.status === 401) return { ok: false, reason: 'TOKEN_EXPIRED (Token hết hạn sau 24h)' };
    return { ok: false, reason: 'API_HTTP_' + res.status };
  } catch (err) {
    return { ok: false, reason: 'NETWORK_ERROR: ' + err.message };
  }
}

function captureScreenPng() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const tmpFile = path.join(os.tmpdir(), 'donut_snip_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex') + '.png');
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      'Add-Type -AssemblyName System.Drawing;',
      '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
      '$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height;',
      '$graphics = [System.Drawing.Graphics]::FromImage($bmp);',
      '$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);',
      '$bmp.Save(\'' + tmpFile.replace(/'/g, "''") + '\', [System.Drawing.Imaging.ImageFormat]::Png);',
      '$graphics.Dispose(); $bmp.Dispose();',
    ].join(' ');

    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 6000 }, (err) => {
      if (err || !fs.existsSync(tmpFile)) {
        try { fs.unlinkSync(tmpFile); } catch {}
        return resolve(null);
      }
      try {
        const buf = fs.readFileSync(tmpFile);
        fs.unlinkSync(tmpFile);
        resolve(buf);
      } catch { resolve(null); }
    });
  });
}

async function sendWebhook(webhookUrl, payload, imageBuffer) {
  if (!webhookUrl || !/^https?:\/\//i.test(webhookUrl)) return;
  if (!imageBuffer) {
    await httpRequest(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload), 'utf8'),
    });
    return;
  }
  const boundary = '----DonutBoundary' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(payload) + '\r\n'));
  parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="snip.png"\r\nContent-Type: image/png\r\n\r\n'));
  parts.push(imageBuffer);
  parts.push(Buffer.from('\r\n--' + boundary + '--\r\n'));
  const body = Buffer.concat(parts);
  await httpRequest(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body,
  });
}

async function sendDiscordSnip(cfg, info) {
  if (!cfg.webhookUrl || !/^https?:\/\//i.test(cfg.webhookUrl)) return;
  if (info.kind === 'success' && !cfg.sendOnSuccess) return;
  if (info.kind === 'anomaly' && !cfg.sendOnAnomaly) return;

  let imgBuffer = null;
  if (cfg.screenshot && process.platform === 'win32') imgBuffer = await captureScreenPng();

  const color = info.kind === 'success' ? 0x22c55e : (info.status === 'BANNED' ? 0xef4444 : 0xf59e0b);
  const title = info.kind === 'success'
    ? '✅ Vào thành công: ' + info.ign
    : '⚠️ Trường hợp lạ (' + info.status + '): ' + info.ign;

  const embed = {
    title,
    color,
    fields: [
      { name: 'Tài khoản / Label', value: (info.ign || 'Unknown') + ' (' + info.label + ')', inline: true },
      { name: 'Trạng thái', value: String(info.status), inline: true },
      { name: 'Chi tiết', value: String(info.detail || 'Không có mô tả').slice(0, 1000), inline: false },
    ],
    timestamp: new Date().toISOString(),
  };
  if (imgBuffer) embed.image = { url: 'attachment://snip.png' };

  const payload = { username: 'DonutSMP Snip Logger', embeds: [embed] };
  try {
    await sendWebhook(cfg.webhookUrl, payload, imgBuffer);
  } catch (err) {
    addLog('warn', 'Webhook lỗi: ' + err.message);
  }
}

function parseChatComponent(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { return parseChatComponent(JSON.parse(trimmed)); } catch { return node; }
    }
    return node;
  }
  if (Array.isArray(node)) return node.map(parseChatComponent).join('');
  if (typeof node === 'object') {
    if (typeof node.type === 'string' && 'value' in node) {
      if (node.type === 'string') return String(node.value || '');
      if (node.type === 'compound') return parseChatComponent(node.value);
      if (node.type === 'list' && node.value && Array.isArray(node.value.value)) return parseChatComponent(node.value.value);
    }
    let out = '';
    if (node.text !== undefined) out += parseChatComponent(node.text);
    else if (typeof node.translate === 'string') out += node.translate;
    if (node.with !== undefined) out += ' ' + parseChatComponent(node.with);
    if (node.extra !== undefined) out += parseChatComponent(node.extra);
    return out;
  }
  return String(node);
}

function cleanKickReason(raw) {
  return parseChatComponent(raw)
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/\r?\n+/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isBlockedIgnPattern(ign) {
  return BLOCKED_IGN_PATTERNS.some((rx) => rx.test(ign));
}

function parseEntries(text) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  const seen = new Set();
  let currentLabel = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      currentLabel = line.slice(1, -1).trim();
      continue;
    }
    const m = line.match(TOKEN_RE);
    if (m) {
      const token = m[0];
      if (!seen.has(token)) {
        seen.add(token);
        entries.push({ label: currentLabel || ('Token_' + (entries.length + 1)), token });
      }
      currentLabel = '';
    }
  }
  return entries;
}

function loadAlreadyCheckedTokens() {
  const checked = new Set();
  for (const file of [FILE_UNBANNED, FILE_RENAME, FILE_BANNED]) {
    if (!fs.existsSync(file)) continue;
    try {
      const content = fs.readFileSync(file, 'utf8');
      const matches = content.match(new RegExp(TOKEN_RE.source, 'g')) || [];
      for (const t of matches) checked.add(t);
    } catch {}
  }
  return checked;
}

function loadUnbannedListFromFile() {
  const items = [];
  const seen = new Set();
  if (!fs.existsSync(FILE_UNBANNED)) return items;
  try {
    const content = fs.readFileSync(FILE_UNBANNED, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const m = t.match(TOKEN_RE);
      if (!m) continue;
      const token = m[0];
      if (seen.has(token)) continue;
      seen.add(token);
      const parts = t.split(' | ');
      const ign = parts[0] || '';
      const label = parts[1] || '';
      const stats = parts.length >= 5 ? parts.slice(3, -1).join(' | ') : '';
      items.push({ ign, label, token, stats });
    }
  } catch {}
  return items;
}

function addUnbannedToState(item) {
  const existing = state.unbannedList.find((x) => x.token === item.token);
  if (existing) {
    if (item.stats) existing.stats = item.stats;
    broadcast({ type: 'unbanned_reload', items: state.unbannedList });
    return;
  }
  const entry = { ign: item.ign, label: item.label, token: item.token, stats: item.stats || '' };
  state.unbannedList.push(entry);
  broadcast({ type: 'unbanned_add', item: entry });
}

// ============================================================
// Raw packet builders (exact bytes sniffed from DonutSMP 1.21.11)
// ============================================================
function encodeVarInt(n) {
  const out = [];
  let v = n >>> 0;
  while (true) {
    const b = v & 0x7f;
    v >>>= 7;
    if (v) out.push(b | 0x80);
    else { out.push(b); break; }
  }
  return Buffer.from(out);
}

function mcString(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([encodeVarInt(b.length), b]);
}

// NBT string dùng UInt16BE (KHÔNG phải VarInt)
function nbtStringTag(name, val) {
  const n = Buffer.from(name, 'utf8');
  const v = Buffer.from(val, 'utf8');
  const b = Buffer.alloc(1 + 2 + n.length + 2 + v.length);
  let o = 0;
  b[o++] = 0x08;
  b.writeUInt16BE(n.length, o); o += 2;
  n.copy(b, o); o += n.length;
  b.writeUInt16BE(v.length, o); o += 2;
  v.copy(b, o); o += v.length;
  return b;
}

function buildOpenStatsPacket() {
  return Buffer.concat([
    Buffer.from([0x41]),
    mcString('donutdialogues:stats'),
    Buffer.from([0x01, 0x00]),
  ]);
}

function buildViewStatsPacket(ign) {
  const nbt = Buffer.concat([
    Buffer.from([0x0a]),
    nbtStringTag('args', 'view ' + ign),
    nbtStringTag('cmd', 'stats'),
    Buffer.from([0x00]),
  ]);
  return Buffer.concat([
    Buffer.from([0x41]),
    mcString('donutdialogues:action'),
    encodeVarInt(nbt.length),
    nbt,
  ]);
}

function sendRawPacket(client, buf) {
  try {
    if (typeof client.writeRaw === 'function') {
      client.writeRaw(buf, true);
      return true;
    }
    client.socket.write(buf);
    return true;
  } catch {
    return false;
  }
}

// ============================================================
// Dialog text extraction & stats parsing
// ============================================================
function unwrapNbt(x) {
  if (x && typeof x === 'object' && 'value' in x && ('type' in x || 'name' in x)) {
    return unwrapNbt(x.value);
  }
  return x;
}

function extractTexts(node, out, depth) {
  if (!out) out = [];
  if (depth === undefined) depth = 0;
  if (depth > 40 || node == null) return out;

  const v = unwrapNbt(node);
  if (typeof v === 'string') { out.push(v); return out; }
  if (typeof v === 'number' || typeof v === 'boolean' || Buffer.isBuffer(v)) return out;

  if (Array.isArray(v)) {
    for (const it of v) extractTexts(it, out, depth + 1);
    return out;
  }

  if (typeof v === 'object') {
    // Luôn xử lý text trước rồi mới extra (đúng thứ tự hiển thị của Minecraft)
    if (v.text !== undefined) extractTexts(v.text, out, depth + 1);
    if (v.extra !== undefined) extractTexts(v.extra, out, depth + 1);

    for (const k of Object.keys(v)) {
      if (['text','extra','color','type','name','width','title','bold','italic','underlined','strikethrough','obfuscated'].includes(k)) continue;
      extractTexts(v[k], out, depth + 1);
    }
  }
  return out;
}

function parseStatsFromDialog(data) {
  const joined = extractTexts(data).join(' ')
    .replace(/§[0-9a-fk-or]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/Money:/i.test(joined) && !/Kills:/i.test(joined)) return null;

  const moneyM = joined.match(/Money:\s*\$?\s*([\d,]+)/i);
  const playM = joined.match(/Playtime:\s*([0-9]+\s*[a-zA-Z]+(?:\s+[0-9]+\s*[a-zA-Z]+)*)/i);
  const killsM = joined.match(/Kills:\s*([\d,]+)/i);
  const deathsM = joined.match(/Deaths:\s*([\d,]+)/i);
  const followersM = joined.match(/Followers:\s*([\d,]+)/i);
  const urlM = joined.match(/https?:\/\/donutsmp\.net\/player\/([A-Za-z0-9_]+)/i);

  return {
    money: moneyM ? moneyM[1] : '?',
    playtime: playM ? playM[1].replace(/\s+/g, ' ').trim() : '?',
    kills: killsM ? killsM[1] : '?',
    deaths: deathsM ? deathsM[1] : '?',
    followers: followersM ? followersM[1] : '?',
    url: urlM ? urlM[0] : '',
  };
}

function formatStatsSummary(s) {
  if (!s) return '';
  return '$' + s.money + ' | ' + s.playtime + ' | K:' + s.kills + ' D:' + s.deaths + ' F:' + s.followers;
}

function fetchStatsInGame(client, ign, cfg) {
  return new Promise((resolve) => {
    let done = false;
    let sentStep2 = false;
    let step2Timer = null;
    let timeoutTimer = null;

    const finish = (stats) => {
      if (done) return;
      done = true;
      if (step2Timer) clearTimeout(step2Timer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      client.removeListener('packet', onPacket);
      resolve(stats);
    };

    const sendStep2 = () => {
      if (sentStep2 || done) return;
      sentStep2 = true;
      if (step2Timer) clearTimeout(step2Timer);
      sendRawPacket(client, buildViewStatsPacket(ign));
    };

    const onPacket = (data, meta) => {
      const pname = (meta && meta.name) || '';
      if (!pname.includes('dialog')) return;
      const stats = parseStatsFromDialog(data);
      if (stats) {
        finish(stats);
      } else if (!sentStep2) {
        step2Timer = setTimeout(sendStep2, 600);
      }
    };

    client.on('packet', onPacket);

    const ok = sendRawPacket(client, buildOpenStatsPacket());
    if (!ok) {
      finish(null);
      return;
    }

    step2Timer = setTimeout(sendStep2, 1200);
    timeoutTimer = setTimeout(() => finish(null), 15000);
  });
}

// ============================================================
// DonutSMP Check
// ============================================================
function singleCheckDonutSmp(token, ign, uuid, cfg) {
  return new Promise((resolve) => {
    let settled = false;
    let client = null;
    let inPlayOrConfig = false;
    let settleTimer = null;
    let statsAttempted = false;
    const nameBlockedByPattern = isBlockedIgnPattern(ign);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
      if (state.activeFinish === finish) state.activeFinish = null;
      if (client) { try { client.end(); } catch {} }
      resolve(result);
    };

    state.activeFinish = finish;

    const timer = setTimeout(() => {
      if (inPlayOrConfig) {
        finish(nameBlockedByPattern
          ? { status: 'NEED_RENAME', detail: 'Không bị ban nhưng IGN thuộc nhóm tên bị DonutSMP chặn' }
          : { status: 'UNBANNED', detail: 'Vào server thành công' });
      } else {
        finish({ status: 'ERROR', detail: 'Timeout kết nối tới DonutSMP' });
      }
    }, cfg.connectTimeout);

    if (!mc) {
      finish({ status: 'ERROR', detail: 'Thiếu module minecraft-protocol' });
      return;
    }

    try {
      client = mc.createClient({
        host: cfg.host,
        port: cfg.port,
        username: ign,
        version: cfg.version,
        auth: 'mojang',
        skipValidation: true,
        hideErrors: true,
        session: {
          accessToken: token,
          clientToken: randomUUID(),
          selectedProfile: { name: ign, id: uuid },
        },
      });
    } catch (err) {
      finish({ status: 'ERROR', detail: 'Lỗi khởi tạo client: ' + err.message });
      return;
    }

    const schedulePlayVerdict = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        finish(nameBlockedByPattern
          ? { status: 'NEED_RENAME', detail: 'Không bị ban nhưng IGN thuộc nhóm tên bị DonutSMP chặn' }
          : { status: 'UNBANNED', detail: 'Vào sảnh thành công' });
      }, cfg.playSettleMs);
    };

    const runStatsCheck = async () => {
      if (statsAttempted || settled) return;
      statsAttempted = true;
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      clearTimeout(timer);
      await sleep(800);
      if (settled) return;
      const stats = await fetchStatsInGame(client, ign, cfg);
      finish({
        status: 'UNBANNED',
        detail: 'Vào sảnh thành công' + (stats ? ' | stats OK' : ''),
        stats,
      });
    };

    client.on('state', (newState) => {
      if (newState === 'configuration') {
        inPlayOrConfig = true;
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          finish(nameBlockedByPattern
            ? { status: 'NEED_RENAME', detail: 'Không bị ban nhưng IGN thuộc nhóm tên bị DonutSMP chặn' }
            : { status: 'UNBANNED', detail: 'Vượt qua xác thực server' });
        }, cfg.configSettleMs);
      } else if (newState === 'play') {
        inPlayOrConfig = true;
        if (cfg.checkStats && !nameBlockedByPattern) {
          runStatsCheck();
        } else {
          schedulePlayVerdict();
        }
      }
    });

    client.on('add_resource_pack', (packet) => {
      try {
        if (packet && packet.uuid) {
          client.write('resource_pack_receive', { uuid: packet.uuid, result: 3 });
          client.write('resource_pack_receive', { uuid: packet.uuid, result: 0 });
        }
      } catch {}
    });

    // KHÔNG gọi runStatsCheck ở login — login chạy trước configuration/play.
    client.on('login', () => {
      inPlayOrConfig = true;
      if (!cfg.checkStats || nameBlockedByPattern) {
        schedulePlayVerdict();
      }
    });

    const inspectLobbyText = (raw) => {
      const text = cleanKickReason(raw);
      if (/change your (username|name)|blocked username|inappropriate (username|name)|disallowed name/i.test(text)) {
        finish({ status: 'NEED_RENAME', detail: text });
      }
    };
    client.on('system_chat', (pkt) => inspectLobbyText(pkt && pkt.content));
    client.on('chat', (pkt) => inspectLobbyText(pkt && pkt.message));

    const handleDisconnect = (packet) => {
      const reason = cleanKickReason(packet && packet.reason);

      if (IP_FLAGGED_RE.test(reason)) {
        finish({ status: 'UNBANNED', detail: 'IP_FLAGGED (coi như unbanned): ' + (reason || 'IP bị flag') });
        return;
      }
      if (/already online|connected to proxy/i.test(reason)) {
        finish({ status: 'UNBANNED', detail: 'Đang online trên DonutSMP (Unbanned)' });
        return;
      }
      if (/change your (username|name)|blocked username|inappropriate (username|name)|disallowed name/i.test(reason)) {
        finish({ status: 'NEED_RENAME', detail: reason });
        return;
      }
      const isVpnOrSecurity = /internet provider|vpn|proxy|unauthorized login|security alert/i.test(reason);
      const isBanned = !isVpnOrSecurity && /ban|suspended|blacklisted|punishment|appeal/i.test(reason);
      if (isBanned) {
        finish({ status: 'BANNED', detail: reason || 'Bị cấm khỏi máy chủ' });
      } else if (nameBlockedByPattern && inPlayOrConfig) {
        finish({ status: 'NEED_RENAME', detail: reason || 'IGN thuộc nhóm tên bị chặn' });
      } else {
        finish({ status: 'OTHER_KICK', detail: reason || 'Bị ngắt kết nối không rõ lý do' });
      }
    };

    client.on('kick_disconnect', handleDisconnect);
    client.on('disconnect', handleDisconnect);

    client.on('end', () => {
      if (!settled && !inPlayOrConfig) {
        finish({ status: 'ERROR', detail: 'Kết nối bị đóng' });
      }
    });

    client.on('error', (err) => {
      if (/InsufficientPrivilegesException/i.test(err.message)) {
        finish({ status: 'XBOX_PRIVACY', detail: 'Tài khoản Xbox bị khóa quyền Multiplayer' });
      } else {
        finish({ status: 'ERROR', detail: err.message });
      }
    });
  });
}

async function checkWithRetry(token, ign, uuid, prefix, label, cfg) {
  let last = null;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    if (state.stopRequested) return { status: 'STOPPED', detail: 'Người dùng dừng' };
    last = await singleCheckDonutSmp(token, ign, uuid, cfg);
    if (['UNBANNED', 'NEED_RENAME', 'BANNED', 'XBOX_PRIVACY', 'STOPPED'].includes(last.status)) {
      return last;
    }
    if (attempt < cfg.maxAttempts) {
      addLog('warn', prefix + ' ⏳ ' + ign + ' (' + label + ') bị ' + last.detail + ' -> nghỉ ' + (cfg.retryDelayMs / 1000) + 's thử lại...');
      await sleep(cfg.retryDelayMs);
    }
  }
  return last;
}

async function startRun(cfg, text) {
  try {
    const allEntries = parseEntries(text);
    const alreadyChecked = cfg.skipChecked ? loadAlreadyCheckedTokens() : new Set();
    const entries = allEntries.filter((e) => !alreadyChecked.has(e.token));

    state.inputTotal = allEntries.length;
    state.total = entries.length;
    state.skipped = allEntries.length - entries.length;
    state.processed = 0;
    state.counts = { UNBANNED: 0, NEED_RENAME: 0, BANNED: 0, ERROR: 0 };
    state.startedAt = Date.now();
    state.lastElapsedMs = 0;

    state.unbannedList = loadUnbannedListFromFile();
    broadcast({ type: 'unbanned_reload', items: state.unbannedList });

    try { fs.writeFileSync(FILE_ERRORS, '', 'utf8'); } catch {}

    addLog('info', '📂 Đọc ' + allEntries.length + ' token | Bỏ qua đã check: ' + state.skipped + ' | Cần check: ' + entries.length);
    emitState();

    if (entries.length === 0) {
      addLog('info', 'Không có token mới cần check.');
      return;
    }

    const errors = [];
    const pushError = (line) => {
      errors.push(line);
      try { fs.writeFileSync(FILE_ERRORS, errors.join('\n'), 'utf8'); } catch {}
    };

    for (let i = 0; i < entries.length; i++) {
      if (state.stopRequested) {
        addLog('warn', '⏹ Đã dừng theo yêu cầu.');
        break;
      }

      const { label, token } = entries[i];
      const prefix = '[' + (i + 1) + '/' + entries.length + ']';

      const profile = await fetchMinecraftProfile(token);
      if (!profile.ok) {
        addLog('error', prefix + ' ❌ Bỏ qua (' + label + ') -> ' + profile.reason);
        pushError(label + ' | ' + profile.reason + ' | ' + token);
        state.counts.ERROR++;
        state.processed++;
        emitProgress();
        await sendDiscordSnip(cfg, {
          kind: 'anomaly', ign: label, label,
          status: 'PROFILE_ERR', detail: profile.reason,
        });
        if (i + 1 < entries.length && !state.stopRequested) await sleep(cfg.delayMs);
        continue;
      }

      const check = await checkWithRetry(token, profile.ign, profile.uuid, prefix, label, cfg);
      if (check.status === 'STOPPED') {
        addLog('warn', prefix + ' ⏹ Dừng giữa chừng ở ' + profile.ign);
        break;
      }

      const isIpFlaggedUnbanned = check.status === 'UNBANNED' && /^IP_FLAGGED/i.test(check.detail || '');
      const statsSummary = formatStatsSummary(check.stats);

      if (check.status === 'UNBANNED') {
        state.counts.UNBANNED++;
        const tag = isIpFlaggedUnbanned ? '✅ (IP_FLAGGED→UNBANNED)' : '✅';
        addLog('success', prefix + ' ' + tag + ' ' + profile.ign + ' (' + label + ') -> SẠCH (' + check.detail + ')' + (statsSummary ? ' | ' + statsSummary : ''));
        const line = profile.ign + ' | ' + label + ' | ' + check.detail + (statsSummary ? ' | ' + statsSummary : '') + ' | ' + token;
        try { fs.appendFileSync(FILE_UNBANNED, line + '\n', 'utf8'); } catch {}
        if (check.stats) {
          const statsLine = profile.ign + ' | $' + check.stats.money + ' | ' + check.stats.playtime + ' | K:' + check.stats.kills + ' D:' + check.stats.deaths + ' F:' + check.stats.followers + ' | ' + token;
          try { fs.appendFileSync(FILE_STATS, statsLine + '\n', 'utf8'); } catch {}
        }
        addUnbannedToState({ ign: profile.ign, label, token, stats: statsSummary });
        await sendDiscordSnip(cfg, {
          kind: 'success', ign: profile.ign, label,
          status: check.status, detail: check.detail + (statsSummary ? ' | ' + statsSummary : ''),
        });
      } else if (check.status === 'NEED_RENAME') {
        state.counts.NEED_RENAME++;
        addLog('warn', prefix + ' ✏️ ' + profile.ign + ' (' + label + ') -> CẦN ĐỔI TÊN | ' + check.detail);
        try { fs.appendFileSync(FILE_RENAME, profile.ign + ' | ' + label + ' | ' + check.detail + ' | ' + token + '\n', 'utf8'); } catch {}
        await sendDiscordSnip(cfg, {
          kind: 'anomaly', ign: profile.ign, label,
          status: check.status, detail: check.detail,
        });
      } else if (check.status === 'BANNED') {
        state.counts.BANNED++;
        addLog('error', prefix + ' 🚫 ' + profile.ign + ' (' + label + ') -> BỊ BAN | ' + check.detail);
        try { fs.appendFileSync(FILE_BANNED, profile.ign + ' | ' + label + ' | ' + check.detail + ' | ' + token + '\n', 'utf8'); } catch {}
        await sendDiscordSnip(cfg, {
          kind: 'anomaly', ign: profile.ign, label,
          status: check.status, detail: check.detail,
        });
      } else {
        state.counts.ERROR++;
        addLog('error', prefix + ' ⚠️ ' + profile.ign + ' (' + label + ') -> ' + check.status + ' | ' + check.detail);
        pushError(profile.ign + ' | ' + label + ' | ' + check.status + ': ' + check.detail + ' | ' + token);
        await sendDiscordSnip(cfg, {
          kind: 'anomaly', ign: profile.ign, label,
          status: check.status, detail: check.detail,
        });
      }

      state.processed++;
      emitProgress();

      if (i + 1 < entries.length && !state.stopRequested) {
        const waitMs = check.status === 'ERROR' ? cfg.retryDelayMs : cfg.delayMs;
        await sleep(waitMs);
      }
    }

    addLog('info', '================ TỔNG KẾT ================');
    addLog('success', '✅ Unbanned: ' + state.counts.UNBANNED);
    addLog('warn', '✏️ Need rename: ' + state.counts.NEED_RENAME);
    addLog('error', '🚫 Banned: ' + state.counts.BANNED);
    addLog('error', '⚠️ Lỗi: ' + state.counts.ERROR);
  } catch (err) {
    addLog('error', 'Lỗi không mong muốn: ' + err.message);
  } finally {
    state.lastElapsedMs = state.startedAt ? (Date.now() - state.startedAt) : 0;
    state.running = false;
    state.stopRequested = false;
    state.activeFinish = null;
    broadcast({ type: 'done', state: snapshotState() });
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const max = limit || 8 * 1024 * 1024;
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('Body quá lớn')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveFile(res, file, downloadName) {
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Chưa có dữ liệu');
    return;
  }
  const data = fs.readFileSync(file);
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': 'attachment; filename="' + (downloadName || path.basename(file)) + '"',
  });
  res.end(data);
}

const HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>DonutSMP Ban Checker</title>
<style>
  :root {
    --bg: #0a1220; --card: #111c33; --card-border: #1e3a5f;
    --input: #0d1729; --input-border: #26466e;
    --text: #e2e8f0; --muted: #94a3b8;
    --accent: #3b82f6; --accent-hover: #2563eb;
    --secondary: #1f3557; --secondary-hover: #2c4a75;
    --success: #22c55e; --warn: #f59e0b; --error: #ef4444;
  }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 20px; }
  .container { max-width: 1000px; margin: 0 auto; }
  h1 { color: #60a5fa; font-size: 24px; margin: 0 0 6px; }
  h2 { font-size: 15px; color: #93c5fd; margin: 0 0 12px; font-weight: 600; }
  .subtitle { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
  .card { background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; padding: 16px; margin-bottom: 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  label { display: flex; flex-direction: column; font-size: 12px; color: var(--muted); gap: 4px; }
  input[type="text"], input[type="number"] { background: var(--input); color: var(--text); border: 1px solid var(--input-border); border-radius: 6px; padding: 8px 10px; font-size: 13px; }
  textarea { width: 100%; height: 200px; background: var(--input); color: var(--text); border: 1px solid var(--input-border); border-radius: 8px; padding: 10px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; resize: vertical; }
  .checks { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; font-size: 13px; color: #cbd5e1; }
  .checks label { flex-direction: row; align-items: center; gap: 6px; font-size: 13px; }
  .buttons { display: flex; flex-wrap: wrap; gap: 10px; }
  button { background: var(--accent); color: #fff; border: none; padding: 10px 18px; border-radius: 8px; cursor: pointer; font-size: 14px; font-weight: 600; }
  button:hover:not(:disabled) { background: var(--accent-hover); }
  button.secondary { background: var(--secondary); }
  button.secondary:hover:not(:disabled) { background: var(--secondary-hover); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .stats { display: flex; flex-wrap: wrap; gap: 18px; font-size: 13px; margin-bottom: 12px; color: #cbd5e1; }
  .stats b { color: #fff; }
  .progress { height: 10px; background: var(--input); border-radius: 5px; overflow: hidden; }
  #progressBar { height: 100%; width: 0%; background: var(--accent); transition: width 0.2s; }
  .log-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
  .downloads { display: flex; flex-wrap: wrap; gap: 8px; }
  .downloads a { color: #60a5fa; text-decoration: none; font-size: 12px; background: var(--input); padding: 6px 10px; border-radius: 6px; border: 1px solid var(--input-border); }
  #logBox { background: #060c16; border: 1px solid var(--card-border); border-radius: 8px; padding: 10px; height: 360px; overflow: auto; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; }
  .log-line { margin-bottom: 4px; white-space: pre-wrap; word-break: break-word; }
  .log-info { color: #94a3b8; }
  .log-success { color: var(--success); }
  .log-warn { color: var(--warn); }
  .log-error { color: var(--error); }
  .note { font-size: 12px; color: #64748b; margin-top: 12px; }
  .unbanned-list { max-height: 320px; overflow: auto; margin-top: 12px; border: 1px solid var(--card-border); border-radius: 8px; }
  .unbanned-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--card-border); font-size: 13px; cursor: pointer; }
  .unbanned-item:last-child { border-bottom: none; }
  .unbanned-item:hover { background: var(--secondary); }
  .unbanned-item .ign { color: var(--success); font-weight: 600; }
  .unbanned-item .stats-txt { color: var(--muted); font-size: 11px; flex: 1; text-align: right; margin-right: 8px; }
  .unbanned-item .copy-hint { color: var(--muted); font-size: 11px; }
  .unbanned-empty { padding: 14px; color: var(--muted); font-size: 13px; text-align: center; }
  .unbanned-count { color: var(--muted); font-size: 12px; margin-left: 8px; }
</style>
</head>
<body>
<div class="container">
  <h1>🍩 DonutSMP Ban Checker</h1>
  <div class="subtitle">Local web UI — token chỉ gửi tới Mojang &amp; DonutSMP</div>

  <div class="card">
    <h2>Cấu hình</h2>
    <div class="grid">
      <label>Webhook URL <input id="webhookUrl" type="text" placeholder="https://discord.com/api/webhooks/..."></label>
      <label>Delay (ms) <input id="delayMs" type="number" value="3500"></label>
      <label>Retry delay (ms) <input id="retryDelayMs" type="number" value="6000"></label>
      <label>Connect timeout (ms) <input id="connectTimeout" type="number" value="16000"></label>
      <label>Play settle (ms) <input id="playSettleMs" type="number" value="3000"></label>
      <label>Max attempts <input id="maxAttempts" type="number" value="2"></label>
      <label>Server host <input id="host" type="text" value="donutsmp.net"></label>
      <label>Port <input id="port" type="number" value="25565"></label>
      <label>Version <input id="version" type="text" value="1.21.11"></label>
    </div>
    <div class="checks">
      <label><input id="checkStats" type="checkbox" checked> Check stats qua GUI (Dialog)</label>
      <label><input id="sendOnSuccess" type="checkbox" checked> Gửi webhook khi thành công</label>
      <label><input id="sendOnAnomaly" type="checkbox" checked> Gửi webhook khi bất thường</label>
      <label><input id="skipChecked" type="checkbox" checked> Bỏ qua token đã check</label>
      <label><input id="screenshot" type="checkbox" checked> Chụp màn hình kèm webhook</label>
    </div>
  </div>

  <div class="card">
    <h2>Danh sách token</h2>
    <input id="fileInput" type="file" accept=".txt">
    <textarea id="tokenText" placeholder="Dán nội dung Minecraft_Tokens_Detailed.txt hoặc các dòng token..."></textarea>
  </div>

  <div class="card">
    <div class="buttons">
      <button id="startBtn">▶ Bắt đầu</button>
      <button id="stopBtn" class="secondary" disabled>⏹ Dừng</button>
      <button id="clearLogBtn" class="secondary">Xóa log</button>
      <button id="clearFilesBtn" class="secondary">Xóa file kết quả</button>
    </div>
  </div>

  <div class="card">
    <h2>Tiến độ</h2>
    <div class="stats">
      <div>Tổng file: <b id="statInput">0</b></div>
      <div>Cần check: <b id="statTotal">0</b></div>
      <div>Đã xử lý: <b id="statProcessed">0</b></div>
      <div>Bỏ qua: <b id="statSkipped">0</b></div>
      <div>✅ Unbanned: <b id="statUnbanned">0</b></div>
      <div>✏️ Rename: <b id="statRename">0</b></div>
      <div>🚫 Banned: <b id="statBanned">0</b></div>
      <div>⚠️ Lỗi: <b id="statError">0</b></div>
      <div>⏱ Đã chạy: <b id="statElapsed">00:00</b></div>
      <div>⏳ Còn lại: <b id="statEta">--:--</b></div>
    </div>
    <div class="progress"><div id="progressBar"></div></div>
  </div>

  <div class="card">
    <h2>Acc UNBANNED <span id="unbannedCount" class="unbanned-count">(0)</span></h2>
    <div class="buttons">
      <button id="copyAllIgnToken">Copy all IGN:TOKEN</button>
      <button id="copyAllTokens">Copy all tokens</button>
      <button id="reloadUnbannedBtn" class="secondary">Reload từ file</button>
      <button id="clearUnbannedViewBtn" class="secondary">Xóa list hiển thị</button>
    </div>
    <div id="unbannedList" class="unbanned-list"></div>
    <div class="note">Click vào tên acc để copy token. Danh sách đồng bộ với <code>donut_unbanned.txt</code>.</div>
  </div>

  <div class="card">
    <div class="log-header">
      <h2>Log</h2>
      <div class="downloads">
        <a href="/api/download?type=unbanned">Tải unbanned</a>
        <a href="/api/download?type=rename">Tải rename</a>
        <a href="/api/download?type=banned">Tải banned</a>
        <a href="/api/download?type=errors">Tải errors</a>
        <a href="/api/download?type=stats">Tải stats</a>
      </div>
    </div>
    <div id="logBox"></div>
    <div class="note">Server bind 127.0.0.1 — chỉ máy này truy cập được. Nhớ tắt server sau khi dùng.</div>
  </div>
</div>

<script>
(function() {
  var logBox = document.getElementById('logBox');
  var startBtn = document.getElementById('startBtn');
  var stopBtn = document.getElementById('stopBtn');
  var unbannedListEl = document.getElementById('unbannedList');
  var unbannedCountEl = document.getElementById('unbannedCount');
  var unbannedItems = [];
  var starting = false;
  var NL = String.fromCharCode(10);

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function fmtTime(ms) {
    var s = Math.max(0, Math.floor((ms || 0) / 1000));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
    return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : pad(m) + ':' + pad(sec);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function() {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta);
      });
    }
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    return Promise.resolve();
  }

  function renderUnbannedList() {
    unbannedCountEl.textContent = '(' + unbannedItems.length + ')';
    if (!unbannedItems.length) {
      unbannedListEl.innerHTML = '<div class="unbanned-empty">Chưa có acc unbanned.</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < unbannedItems.length; i++) {
      var it = unbannedItems[i];
      html += '<div class="unbanned-item" data-idx="' + i + '">';
      html += '<span class="ign">' + escapeHtml(it.ign || '?') + '</span>';
      if (it.stats) html += '<span class="stats-txt">' + escapeHtml(it.stats) + '</span>';
      html += '<span class="copy-hint">copy token</span>';
      html += '</div>';
    }
    unbannedListEl.innerHTML = html;

    var items = unbannedListEl.querySelectorAll('.unbanned-item');
    for (var j = 0; j < items.length; j++) {
      (function(el) {
        el.addEventListener('click', function() {
          var idx = parseInt(el.getAttribute('data-idx'), 10);
          var it = unbannedItems[idx];
          if (!it) return;
          copyText(it.token).then(function() {
            var hint = el.querySelector('.copy-hint');
            if (hint) {
              hint.textContent = '✓ Copied!';
              setTimeout(function() { hint.textContent = 'copy token'; }, 1200);
            }
          });
        });
      })(items[j]);
    }
  }

  function addUnbannedItem(item) {
    if (!item || !item.token) return;
    for (var i = 0; i < unbannedItems.length; i++) {
      if (unbannedItems[i].token === item.token) {
        if (item.stats) unbannedItems[i].stats = item.stats;
        renderUnbannedList();
        return;
      }
    }
    unbannedItems.push(item);
    renderUnbannedList();
  }

  function appendLog(entry) {
    var d = document.createElement('div');
    d.className = 'log-line log-' + (entry.level || 'info');
    var ts = new Date(entry.t).toLocaleTimeString();
    d.textContent = '[' + ts + '] ' + entry.message;
    logBox.appendChild(d);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function updateStats(s) {
    if (!s) return;
    document.getElementById('statInput').textContent = s.inputTotal || 0;
    document.getElementById('statTotal').textContent = s.total || 0;
    document.getElementById('statProcessed').textContent = s.processed || 0;
    document.getElementById('statSkipped').textContent = s.skipped || 0;
    var c = s.counts || {};
    document.getElementById('statUnbanned').textContent = c.UNBANNED || 0;
    document.getElementById('statRename').textContent = c.NEED_RENAME || 0;
    document.getElementById('statBanned').textContent = c.BANNED || 0;
    document.getElementById('statError').textContent = c.ERROR || 0;
    document.getElementById('statElapsed').textContent = fmtTime(s.elapsedMs || 0);
    document.getElementById('statEta').textContent = s.etaMs ? fmtTime(s.etaMs) : '--:--';
    var pct = s.total > 0 ? Math.round((s.processed / s.total) * 100) : 0;
    document.getElementById('progressBar').style.width = pct + '%';
  }

  function setRunning(r) {
    startBtn.disabled = !!r || starting;
    stopBtn.disabled = !r;
  }

  function connectSSE() {
    var es = new EventSource('/events');
    es.onmessage = function(e) {
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.type === 'init') {
        logBox.innerHTML = '';
        (msg.logs || []).forEach(appendLog);
        updateStats(msg.state);
        starting = false;
        setRunning(msg.state && msg.state.running);
        if (msg.unbanned) {
          unbannedItems = msg.unbanned.slice();
          renderUnbannedList();
        }
      } else if (msg.type === 'log') {
        appendLog(msg.entry);
      } else if (msg.type === 'state' || msg.type === 'progress') {
        updateStats(msg.state);
        setRunning(msg.state && msg.state.running);
      } else if (msg.type === 'reset') {
        logBox.innerHTML = '';
      } else if (msg.type === 'done') {
        updateStats(msg.state);
        starting = false;
        setRunning(false);
      } else if (msg.type === 'unbanned_add') {
        addUnbannedItem(msg.item);
      } else if (msg.type === 'unbanned_reload') {
        unbannedItems = (msg.items || []).slice();
        renderUnbannedList();
      }
    };
  }

  function readInt(id, def) {
    var v = parseInt(document.getElementById(id).value, 10);
    return isNaN(v) ? def : v;
  }

  function readConfig() {
    return {
      webhookUrl: document.getElementById('webhookUrl').value.trim(),
      delayMs: readInt('delayMs', 3500),
      retryDelayMs: readInt('retryDelayMs', 6000),
      connectTimeout: readInt('connectTimeout', 16000),
      playSettleMs: readInt('playSettleMs', 3000),
      maxAttempts: readInt('maxAttempts', 2),
      host: document.getElementById('host').value.trim() || 'donutsmp.net',
      port: readInt('port', 25565),
      version: document.getElementById('version').value.trim() || '1.21.11',
      checkStats: document.getElementById('checkStats').checked,
      sendOnSuccess: document.getElementById('sendOnSuccess').checked,
      sendOnAnomaly: document.getElementById('sendOnAnomaly').checked,
      skipChecked: document.getElementById('skipChecked').checked,
      screenshot: document.getElementById('screenshot').checked
    };
  }

  startBtn.addEventListener('click', function() {
    var text = document.getElementById('tokenText').value;
    if (!text.trim()) {
      alert('Chưa có token. Hãy upload file hoặc dán vào ô.');
      return;
    }
    if (starting) return;

    var cfg = readConfig();
    cfg.text = text;
    logBox.innerHTML = '';
    starting = true;
    setRunning(false);

    fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg)
    })
    .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
    .then(function(res) {
      starting = false;
      if (!res.ok) {
        alert(res.data.error || 'Lỗi');
        setRunning(false);
      } else {
        setRunning(true);
      }
    })
    .catch(function(err) {
      starting = false;
      alert('Lỗi: ' + err.message);
      setRunning(false);
    });
  });

  stopBtn.addEventListener('click', function() {
    fetch('/api/stop', { method: 'POST' }).catch(function() {});
  });

  document.getElementById('clearLogBtn').addEventListener('click', function() {
    logBox.innerHTML = '';
  });

  document.getElementById('clearFilesBtn').addEventListener('click', function() {
    fetch('/api/clear', { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        if (d.ok) {
          alert('Đã xóa các file kết quả');
          unbannedItems = [];
          renderUnbannedList();
        } else alert(d.error || 'Lỗi');
      })
      .catch(function(err) { alert('Lỗi: ' + err.message); });
  });

  document.getElementById('fileInput').addEventListener('change', function(e) {
    var f = e.target.files[0];
    if (!f) return;
    var fr = new FileReader();
    fr.onload = function() { document.getElementById('tokenText').value = fr.result; };
    fr.readAsText(f);
  });

  document.getElementById('copyAllIgnToken').addEventListener('click', function() {
    if (!unbannedItems.length) { alert('Chưa có acc nào.'); return; }
    var txt = unbannedItems.map(function(it) { return (it.ign || 'unknown') + ':' + it.token; }).join(NL);
    copyText(txt).then(function() { alert('Đã copy ' + unbannedItems.length + ' dòng IGN:TOKEN'); });
  });

  document.getElementById('copyAllTokens').addEventListener('click', function() {
    if (!unbannedItems.length) { alert('Chưa có acc nào.'); return; }
    var txt = unbannedItems.map(function(it) { return it.token; }).join(NL);
    copyText(txt).then(function() { alert('Đã copy ' + unbannedItems.length + ' token'); });
  });

  document.getElementById('reloadUnbannedBtn').addEventListener('click', function() {
    fetch('/api/unbanned/reload', { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        if (d.ok) {
          unbannedItems = (d.items || []).slice();
          renderUnbannedList();
        } else alert(d.error || 'Lỗi');
      })
      .catch(function(err) { alert('Lỗi: ' + err.message); });
  });

  document.getElementById('clearUnbannedViewBtn').addEventListener('click', function() {
    unbannedItems = [];
    renderUnbannedList();
  });

  setRunning(false);
  renderUnbannedList();
  connectSSE();
})();
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const pathname = u.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
      return;
    }

    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.write('\n');
      res.write('data: ' + JSON.stringify({
        type: 'init',
        state: snapshotState(),
        logs: state.logs,
        unbanned: state.unbannedList,
      }) + '\n\n');
      state.sseClients.add(res);
      req.on('close', () => state.sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') return sendJson(res, 200, snapshotState());
    if (req.method === 'GET' && pathname === '/api/unbanned') return sendJson(res, 200, { items: state.unbannedList });

    if (req.method === 'POST' && pathname === '/api/unbanned/reload') {
      state.unbannedList = loadUnbannedListFromFile();
      broadcast({ type: 'unbanned_reload', items: state.unbannedList });
      return sendJson(res, 200, { ok: true, items: state.unbannedList });
    }

    if (req.method === 'GET' && pathname === '/api/download') {
      const type = u.searchParams.get('type');
      const map = {
        unbanned: [FILE_UNBANNED, 'donut_unbanned.txt'],
        rename: [FILE_RENAME, 'donut_need_rename.txt'],
        banned: [FILE_BANNED, 'donut_banned.txt'],
        errors: [FILE_ERRORS, 'donut_errors.txt'],
        stats: [FILE_STATS, 'donut_stats.txt'],
      };
      const item = map[type];
      if (!item) return sendJson(res, 400, { error: 'type không hợp lệ' });
      return serveFile(res, item[0], item[1]);
    }

    if (req.method === 'POST' && pathname === '/api/stop') {
      state.stopRequested = true;
      if (typeof state.activeFinish === 'function') {
        try { state.activeFinish({ status: 'STOPPED', detail: 'Người dùng dừng' }); } catch {}
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/clear') {
      if (state.running) return sendJson(res, 409, { error: 'Đang chạy, không thể xóa file' });
      for (const f of [FILE_UNBANNED, FILE_RENAME, FILE_BANNED, FILE_ERRORS, FILE_STATS]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
      }
      state.unbannedList = [];
      broadcast({ type: 'unbanned_reload', items: state.unbannedList });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/start') {
      if (state.running) return sendJson(res, 409, { error: 'Đang chạy. Bấm Dừng trước khi bắt đầu lại.' });
      if (!mc) return sendJson(res, 500, { error: 'Thiếu module minecraft-protocol. Chạy: npm install minecraft-protocol' });
      let raw;
      try { raw = JSON.parse(await readBody(req)); }
      catch (err) { return sendJson(res, 400, { error: 'JSON không hợp lệ: ' + err.message }); }
      const text = String(raw.text || '');
      if (!text.trim()) return sendJson(res, 400, { error: 'Chưa có token' });
      const cfg = normalizeConfig(raw);
      state.running = true;
      state.stopRequested = false;
      state.logs = [];
      broadcast({ type: 'reset' });
      emitState();
      startRun(cfg, text).catch((err) => {
        addLog('error', 'Lỗi không mong muốn: ' + err.message);
        state.lastElapsedMs = state.startedAt ? (Date.now() - state.startedAt) : 0;
        state.running = false;
        state.stopRequested = false;
        state.activeFinish = null;
        broadcast({ type: 'done', state: snapshotState() });
      });
      return sendJson(res, 200, { ok: true });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (err) {
    sendJson(res, 500, { error: 'Lỗi server: ' + err.message });
  }
});

setInterval(() => {
  for (const res of state.sseClients) {
    try { res.write(': ping\n\n'); } catch {}
  }
}, 15000).unref();

setInterval(() => {
  if (state.running) emitProgress();
}, 1000).unref();

state.unbannedList = loadUnbannedListFromFile();

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('╔════════════════════════════════════════════╗');
  console.log('║   🍩 DonutSMP Ban Checker Web (Blue)       ║');
  console.log('╚════════════════════════════════════════════╝');
  console.log('');
  console.log('✅ Server sẵn sàng: http://' + HOST + ':' + PORT);
  console.log('');
  console.log('📋 Upload file token hoặc dán vào ô, bấm Bắt đầu.');
  console.log('⏹  Ctrl+C để tắt server.');
  console.log('');
  if (!mc) {
    console.log('⚠️ Chưa có minecraft-protocol — chạy: npm install minecraft-protocol');
    console.log('');
  }
  if (state.unbannedList.length) {
    console.log('📦 Đã load ' + state.unbannedList.length + ' acc UNBANNED từ file.');
    console.log('');
  }
});

process.on('SIGINT', () => {
  console.log('\n👋 Đang tắt server...');
  server.close(() => process.exit(0));
});