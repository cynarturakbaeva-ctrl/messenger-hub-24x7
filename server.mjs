#!/usr/bin/env node
import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import readline from 'node:readline';

const makeWASocket = baileys.makeWASocket || baileys.default?.default || baileys.default;
const { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers } = baileys;

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const WA_AUTH_DIR = path.join(DATA_DIR, 'wa_auth');
const MSG_LOG_PATH = path.join(DATA_DIR, 'messages.jsonl');
const SELF_INBOX_PATH = path.join(DATA_DIR, 'self_inbox.jsonl');
const REPLY_MAP_PATH = path.join(DATA_DIR, 'reply_map.json');
const OWNER_PHONE = (process.env.OWNER_PHONE || '').replace(/\D/g, '');
const OWNER_JID = `${OWNER_PHONE}@s.whatsapp.net`;
const MCP_SECRET = process.env.MCP_SECRET || '';
const NOTIFY_SELF = (process.env.NOTIFY_SELF || 'true').toLowerCase() !== 'false';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

// Bootstrap WhatsApp auth from WA_AUTH_B64 only if volume is empty
function bootstrapWaAuth() {
  const credsFile = path.join(WA_AUTH_DIR, 'creds.json');
  if (fs.existsSync(credsFile)) {
    console.log('[WA] Using existing auth on volume:', WA_AUTH_DIR);
    return true;
  }
  const b64 = process.env.WA_AUTH_B64;
  if (!b64) {
    console.log('[WA] No WA_AUTH_B64 and no existing creds.json');
    return false;
  }
  try {
    const tmpTar = path.join(DATA_DIR, '_wa_bootstrap.tar.gz');
    fs.writeFileSync(tmpTar, Buffer.from(b64.trim(), 'base64'));
    execSync(`tar -xzf "${tmpTar}" -C "${WA_AUTH_DIR}"`);
    fs.unlinkSync(tmpTar);
    console.log('[WA] Bootstrapped auth_info from WA_AUTH_B64');
    return fs.existsSync(credsFile);
  } catch (err) {
    console.error('[WA] Failed to bootstrap WA_AUTH_B64:', err.message);
    return false;
  }
}

// Persistent JSONL helpers
function appendJsonl(filePath, obj) {
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n');
}

function readJsonl(filePath, limit = 30) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

function loadReplyMap() {
  try {
    if (fs.existsSync(REPLY_MAP_PATH)) {
      return JSON.parse(fs.readFileSync(REPLY_MAP_PATH, 'utf8'));
    }
  } catch {}
  return {};
}

let replyMap = loadReplyMap();
function saveReplyMap() {
  const keys = Object.keys(replyMap);
  if (keys.length > 500) {
    const trimmed = {};
    for (const k of keys.slice(-500)) trimmed[k] = replyMap[k];
    replyMap = trimmed;
  }
  fs.writeFileSync(REPLY_MAP_PATH, JSON.stringify(replyMap, null, 2));
}

function nowKz() {
  const d = new Date(Date.now() + 5 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// Runtime state
const status = {
  startedAt: nowKz(),
  wa: { connected: false, user: null, lid: null },
  tg: { connected: false, user: null },
};
let waSock = null;
const botSentIds = new Set();
const seenWaIds = new Set();

// ==================== TELEGRAM BRIDGE ====================
let tgProc = null;
const tgPending = new Map();

function tgCall(cmd, payload = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!tgProc || !status.tg.connected) {
      return reject(new Error('Telegram bridge is not connected'));
    }
    const req_id = crypto.randomUUID();
    const timer = setTimeout(() => {
      tgPending.delete(req_id);
      reject(new Error('Telegram bridge timeout'));
    }, timeoutMs);
    tgPending.set(req_id, { resolve, reject, timer });
    tgProc.stdin.write(JSON.stringify({ req_id, cmd, ...payload }) + '\n');
  });
}

function startTgBridge() {
  tgProc = spawn('python3', ['tg_bridge.py'], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const rl = readline.createInterface({ input: tgProc.stdout });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    if (msg.type === 'ready') {
      status.tg.connected = true;
      status.tg.user = `${msg.name} (@${msg.username || msg.id})`;
      console.log('[TG] Connected as', status.tg.user);
    } else if (msg.type === 'disabled') {
      console.log('[TG] Disabled:', msg.reason);
    } else if (msg.type === 'response' && msg.req_id) {
      const p = tgPending.get(msg.req_id);
      if (p) {
        clearTimeout(p.timer);
        tgPending.delete(msg.req_id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'TG error'));
      }
    } else if (msg.type === 'incoming') {
      const item = {
        platform: 'telegram',
        chat_id: msg.chat_id,
        name: msg.name,
        username: msg.username,
        time: msg.time || nowKz(),
        text: msg.text,
      };
      appendJsonl(MSG_LOG_PATH, item);
      console.log(`[TG] Incoming from ${item.name}: ${item.text.slice(0, 80)}`);

      if (NOTIFY_SELF) {
        const handle = item.username ? ` (@${item.username})` : '';
        const note = `🤖 📩 [TG] ${item.name}${handle}:\n${item.text}`;
        const sentId = await sendToOwnerWa(note);
        if (sentId) {
          replyMap[sentId] = { platform: 'telegram', chat_id: item.chat_id, name: item.name };
          saveReplyMap();
        }
      }
    } else if (msg.type === 'error') {
      console.error('[TG] Error:', msg.error);
    }
  });

  tgProc.on('exit', (code) => {
    status.tg.connected = false;
    console.error(`[TG] Bridge exited with code ${code}; restarting in 5s...`);
    setTimeout(startTgBridge, 5000);
  });
}

// ==================== WHATSAPP (BAILEYS) ====================
function extractWaText(message) {
  if (!message) return null;
  let inner = message;
  for (let i = 0; i < 4; i++) {
    const next =
      inner.ephemeralMessage?.message ||
      inner.viewOnceMessage?.message ||
      inner.viewOnceMessageV2?.message ||
      inner.viewOnceMessageV2Extension?.message ||
      inner.documentWithCaptionMessage?.message ||
      inner.editedMessage?.message;
    if (!next) break;
    inner = next;
  }
  if (inner.conversation) return inner.conversation;
  if (inner.extendedTextMessage?.text) return inner.extendedTextMessage.text;
  if (inner.imageMessage) return inner.imageMessage.caption ? `[Фото] ${inner.imageMessage.caption}` : '[Фото]';
  if (inner.videoMessage) return inner.videoMessage.caption ? `[Видео] ${inner.videoMessage.caption}` : '[Видео]';
  if (inner.ptvMessage) return '[Дөңгелек видео]';
  if (inner.audioMessage) return inner.audioMessage.ptt ? '[Дауыстық хабарлама]' : '[Аудио]';
  if (inner.documentMessage) {
    const fn = inner.documentMessage.fileName || '';
    const cap = inner.documentMessage.caption || '';
    return `[Файл${fn ? ': ' + fn : ''}]${cap ? ' ' + cap : ''}`;
  }
  if (inner.stickerMessage) return '[Стикер]';
  if (inner.audioStickerMessage) return '[Аудио-стикер]';
  if (inner.contactMessage) return `[Контакт: ${inner.contactMessage.displayName || ''}]`;
  if (inner.locationMessage) return '[Локация]';
  if (inner.reactionMessage || inner.protocolMessage || inner.senderKeyDistributionMessage) return null;
  const keys = Object.keys(inner).filter((k) => k !== 'messageContextInfo' && k !== 'deviceListMetadata');
  if (!keys.length) return null;
  return `[Медиа: ${keys[0]}]`;
}

function getQuotedStanzaId(message) {
  if (!message) return null;
  const inner = message.ephemeralMessage?.message || message;
  return inner.extendedTextMessage?.contextInfo?.stanzaId || null;
}

function isSelfChat(jid) {
  if (!jid) return false;
  const bare = jid.split(':')[0];
  if (bare === OWNER_JID || bare.startsWith(`${OWNER_PHONE}@`)) return true;
  if (status.wa.lid) {
    const myLid = status.wa.lid.split(':')[0].split('@')[0];
    if (bare.split('@')[0] === myLid) return true;
  }
  return false;
}

function isPrivateWaJid(jid) {
  if (!jid || jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

async function sendToOwnerWa(text) {
  if (!waSock || !status.wa.connected) return null;
  try {
    const sent = await waSock.sendMessage(OWNER_JID, { text });
    const id = sent?.key?.id;
    if (id) {
      botSentIds.add(id);
      if (botSentIds.size > 1000) {
        const arr = Array.from(botSentIds).slice(-500);
        botSentIds.clear();
        for (const x of arr) botSentIds.add(x);
      }
    }
    return id || null;
  } catch (err) {
    console.error('[WA] sendToOwnerWa failed:', err.message);
    return null;
  }
}

async function sendWaMessage(target, text) {
  if (!waSock || !status.wa.connected) throw new Error('WhatsApp is not connected');
  const jid = target.includes('@') ? target : `${target.replace(/\D/g, '')}@s.whatsapp.net`;
  const sent = await waSock.sendMessage(jid, { text });
  const id = sent?.key?.id;
  if (id && isSelfChat(jid)) botSentIds.add(id);
  return { jid, message_id: id };
}

async function handleOwnerSelfCommand(text, quotedId) {
  const trimmed = text.trim();

  // 1) Swipe-reply to a forwarded client notification -> send directly to client!
  if (quotedId && replyMap[quotedId]) {
    const target = replyMap[quotedId];
    try {
      if (target.platform === 'telegram') {
        await tgCall('send', { target: target.chat_id, text: trimmed });
      } else {
        await sendWaMessage(target.chat_id, trimmed);
      }
      await sendToOwnerWa(`🤖 ✅ Жіберілді → [${target.platform === 'telegram' ? 'TG' : 'WA'}] ${target.name}`);
      return;
    } catch (err) {
      await sendToOwnerWa(`🤖 ❌ Жіберілмеді (${target.name}): ${err.message}`);
      return;
    }
  }

  // 2) Built-in quick status command
  if (trimmed === '/status' || trimmed.toLowerCase() === 'статус') {
    const recent = readJsonl(MSG_LOG_PATH, 1000).length;
    await sendToOwnerWa(
      `🤖 Статус (24/7 Railway):\n• WhatsApp: ${status.wa.connected ? '✅ қосулы' : '❌ өшірулі'}\n• Telegram: ${status.tg.connected ? '✅ қосулы' : '❌ өшірулі'}\n• Сақталған хаттар: ${recent}\n• Іске қосылған: ${status.startedAt}`
    );
    return;
  }

  // 3) Store as message from Owner for Antigravity to read via MCP!
  const item = {
    id: crypto.randomUUID(),
    time: nowKz(),
    text: trimmed,
    read: false,
  };
  appendJsonl(SELF_INBOX_PATH, item);
  console.log(`[SELF_INBOX] Owner wrote: ${trimmed.slice(0, 80)}`);
}

async function startWa() {
  if (!bootstrapWaAuth()) {
    console.log('[WA] Skipping WA startup (no credentials)');
    return;
  }
  const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  waSock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      status.wa.connected = true;
      status.wa.user = sock.user?.id || OWNER_JID;
      status.wa.lid = sock.user?.lid || null;
      console.log('[WA] Connected:', status.wa.user, 'lid:', status.wa.lid);
    } else if (connection === 'close') {
      status.wa.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.error(`[WA] Closed (code=${code})`);
      if (code === DisconnectReason.loggedOut) {
        console.error('[WA] Logged out — manual re-pair needed');
        return;
      }
      setTimeout(startWa, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.key || !msg.message) continue;
      const msgId = msg.key.id;
      if (!msgId || seenWaIds.has(msgId)) continue;
      seenWaIds.add(msgId);
      if (seenWaIds.size > 2000) {
        const keep = Array.from(seenWaIds).slice(-1000);
        seenWaIds.clear();
        for (const k of keep) seenWaIds.add(k);
      }

      const rawJid = msg.key.remoteJid;
      const altJid = msg.key.remoteJidAlt || rawJid;
      const text = extractWaText(msg.message);
      if (!text) continue;

      // Owner self-chat handling (both fromMe and self JID)
      if (isSelfChat(rawJid) || isSelfChat(altJid)) {
        if (botSentIds.has(msgId) || text.startsWith('🤖')) continue;
        const quotedId = getQuotedStanzaId(msg.message);
        await handleOwnerSelfCommand(text, quotedId);
        continue;
      }

      // Skip outgoing messages to other people
      if (msg.key.fromMe) continue;
      if (!isPrivateWaJid(altJid) && !isPrivateWaJid(rawJid)) continue;

      const phone = altJid.endsWith('@s.whatsapp.net')
        ? '+' + altJid.split('@')[0]
        : rawJid.endsWith('@s.whatsapp.net')
          ? '+' + rawJid.split('@')[0]
          : null;

      const item = {
        platform: 'whatsapp',
        chat_id: rawJid,
        phone,
        name: msg.pushName || phone || rawJid,
        message_id: msgId,
        time: nowKz(),
        text,
      };
      appendJsonl(MSG_LOG_PATH, item);
      console.log(`[WA] Incoming from ${item.name}: ${item.text.slice(0, 80)}`);

      if (NOTIFY_SELF) {
        const ph = item.phone && item.phone !== item.name ? ` (${item.phone})` : '';
        const note = `🤖 💬 [WA] ${item.name}${ph}:\n${item.text}`;
        const sentId = await sendToOwnerWa(note);
        if (sentId) {
          replyMap[sentId] = { platform: 'whatsapp', chat_id: item.chat_id, name: item.name };
          saveReplyMap();
        }
      }
    }
  });
}

// ==================== MCP SERVER (Streamable HTTP) ====================
const MCP_TOOLS = [
  {
    name: 'get_hub_status',
    description: 'Check 24/7 WhatsApp and Telegram connection status on Railway and total stored messages.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_recent_messages',
    description: 'Get recent incoming private messages from WhatsApp and/or Telegram stored by the 24/7 Railway hub.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['all', 'whatsapp', 'telegram'], default: 'all' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
    },
  },
  {
    name: 'read_self_chat',
    description: 'Read messages the user wrote to their own WhatsApp self-chat for the AI assistant.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      },
    },
  },
  {
    name: 'write_to_self',
    description: 'Send a message/reply directly to the user\'s own WhatsApp self-chat or Telegram Saved Messages.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message text to send to the user\'s own chat' },
        platform: { type: 'string', enum: ['whatsapp', 'telegram'], default: 'whatsapp' },
      },
      required: ['text'],
    },
  },
  {
    name: 'send_whatsapp_message',
    description: 'Send a WhatsApp message to a phone number (with country code) or JID.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Phone number with country code or WhatsApp JID' },
        text: { type: 'string', description: 'Message text' },
      },
      required: ['target', 'text'],
    },
  },
  {
    name: 'send_telegram_message',
    description: 'Send a Telegram private message to a chat_id or @username.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Telegram chat_id or @username' },
        text: { type: 'string', description: 'Message text' },
      },
      required: ['target', 'text'],
    },
  },
  {
    name: 'list_telegram_chats',
    description: 'List recent or unread private Telegram chats directly from the live 24/7 Telegram session.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
        unread_only: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'read_telegram_history',
    description: 'Read recent message history of a specific Telegram private chat (by chat_id or @username).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Telegram chat_id or @username' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      required: ['target'],
    },
  },
];

async function executeMcpTool(name, args = {}) {
  switch (name) {
    case 'get_hub_status':
      return {
        ...status,
        owner_phone: `+${OWNER_PHONE}`,
        stored_client_messages: readJsonl(MSG_LOG_PATH, 10000).length,
        stored_self_messages: readJsonl(SELF_INBOX_PATH, 10000).length,
      };
    case 'get_recent_messages': {
      const limit = Number(args.limit || 20);
      const platform = args.platform || 'all';
      let items = readJsonl(MSG_LOG_PATH, 500);
      if (platform !== 'all') items = items.filter((m) => m.platform === platform);
      return items.slice(-limit);
    }
    case 'read_self_chat': {
      const limit = Number(args.limit || 15);
      return readJsonl(SELF_INBOX_PATH, limit);
    }
    case 'write_to_self': {
      const text = String(args.text || '');
      const prefixed = text.startsWith('🤖') ? text : `🤖 ${text}`;
      if (args.platform === 'telegram') {
        const res = await tgCall('send_saved', { text: prefixed });
        return { ok: true, platform: 'telegram', ...res };
      }
      const id = await sendToOwnerWa(prefixed);
      if (!id) throw new Error('WhatsApp not connected');
      return { ok: true, platform: 'whatsapp', message_id: id };
    }
    case 'send_whatsapp_message':
      return await sendWaMessage(String(args.target), String(args.text));
    case 'send_telegram_message':
      return await tgCall('send', { target: String(args.target), text: String(args.text) });
    case 'list_telegram_chats':
      return await tgCall('list_chats', { limit: Number(args.limit || 15), unread_only: Boolean(args.unread_only) });
    case 'read_telegram_history':
      return await tgCall('history', { target: String(args.target), limit: Number(args.limit || 20) });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function checkAuth(req, urlObj) {
  if (!MCP_SECRET) return true;
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const queryToken = urlObj.searchParams.get('token') || '';
  const candidate = bearer || queryToken;
  if (!candidate || candidate.length !== MCP_SECRET.length) return false;
  return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(MCP_SECRET));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (urlObj.pathname === '/health' || urlObj.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, wa: status.wa.connected, tg: status.tg.connected, startedAt: status.startedAt }));
    return;
  }

  if (urlObj.pathname === '/mcp') {
    if (!checkAuth(req, urlObj)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Use POST for Streamable HTTP MCP requests' }));
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST') {
      try {
        const raw = await readBody(req);
        const rpc = JSON.parse(raw);
        const { id, method, params } = rpc;

        // Notifications have no id -> 202 Accepted
        if (id === undefined || id === null) {
          res.writeHead(202);
          res.end();
          return;
        }

        let result;
        if (method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'messenger-hub-24x7', version: '1.0.0' },
          };
        } else if (method === 'ping') {
          result = {};
        } else if (method === 'tools/list') {
          result = { tools: MCP_TOOLS };
        } else if (method === 'tools/call') {
          try {
            const out = await executeMcpTool(params?.name, params?.arguments || {});
            result = {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            };
          } catch (toolErr) {
            result = {
              isError: true,
              content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
            };
          }
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } }));
      }
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[HTTP] Messenger Hub listening on port ${PORT}`);
  startWa();
  startTgBridge();
});
