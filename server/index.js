import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import https from 'node:https';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';
import {
  db, now, genId, hashPassword, verifyPassword,
  createUser, getUserByEmail, getUserById, getUserRoles,
  seedAdmin, parseSeedFile, DATA_DIR, PHOTOS_DIR,
} from './db.js';
import { registerControlidWebhook, buildWebhookConfig, isFacialDevice, getWebhookSecret } from './controlid-webhook.js';
import { createFaceEngine, getDeviceFrame } from './face-match.js';
import { createAccessEngine } from './access-engine.js';
import { registerDeviceGateway } from './device-gateway.js';
import { buildOpenCommandForDevice, triggerHttpRelay } from './gate-relay.js';
import { getDeviceProtocol, parseGateConfig } from './device-registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

parseSeedFile();
const admin = seedAdmin();
console.log(`[portalguard-local] Banco: ${path.join(DATA_DIR, 'portalguard.db')}`);
console.log(`[portalguard-local] Admin: ${admin.email}`);

const app = express();

// Motor de reconhecimento facial centralizado (PortalGuard identifica pelo
// frame da câmera do leitor quando o próprio equipamento não identifica).
const FACE_ENABLED = process.env.PORTALGUARD_FACE_ENABLED !== '0' && process.env.PORTALGUARD_FACE_ENABLED !== 'false';
const faceEngine = FACE_ENABLED ? createFaceEngine({ db, photosDir: PHOTOS_DIR, logger: console }) : null;
if (faceEngine) {
  faceEngine.initAndIndex().catch((e) => console.error('[face] init falhou:', e.message));
} else {
  console.log('[portalguard-local] Motor facial desabilitado (PORTALGUARD_FACE_ENABLED=0)');
}

// Motor de decisão único (agnóstico de marca): adaptadores traduzem o payload de
// cada equipamento e o motor decide com as regras do banco.
const accessEngine = createAccessEngine({ db, now, genId, notifyRealtime });

// O webhook do Control iD precisa do corpo BRUTO (JSON ou form-encoded) e roda
// sem autenticação (o dispositivo não conhece o token). Registrado antes do
// express.json para capturar o stream.
const controlidWebhook = registerControlidWebhook(app, {
  db, now, genId, notifyRealtime, PHOTOS_DIR, faceEngine, engine: accessEngine,
});
const deviceGateway = registerDeviceGateway(app, {
  db, now, genId, notifyRealtime, engine: accessEngine, triggerHttpRelay,
});

app.use(express.json({ limit: '50mb' }));

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

// ---------- HTTPS (PWA do morador na rede local) ----------
const HTTPS_PORT = Number(process.env.PORTALGUARD_HTTPS_PORT) || 8443;
const CERTS_DIR = path.join(DATA_DIR, 'certs');

function currentIPv4s() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return [...new Set(ips)].sort();
}

function savedIPs() {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(CERTS_DIR, 'ips.json'), 'utf8'));
    return Array.isArray(meta.ips) ? meta.ips : [];
  } catch { /* sem meta ainda */ }
  return [];
}

// Certificado self-signed com SANs (hostname + IPs atuais). O morador instala
// esse certificado como "autoridade de certificação" no celular para o HTTPS
// virar contexto seguro e o Portal do Morador poder ser instalado como app.
async function ensureSelfSignedCert() {
  fs.mkdirSync(CERTS_DIR, { recursive: true });
  const keyPath = path.join(CERTS_DIR, 'server.key');
  const certPath = path.join(CERTS_DIR, 'server.crt');
  const ips = currentIPv4s();
  const saved = savedIPs();
  const sameIPs = saved.length === ips.length && saved.every((ip, i) => ip === ips[i]);
  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && sameIPs) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }
  const hostname = os.hostname() || 'portalguard-local';
  const altNames = [
    { type: 2, value: hostname },
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  const pems = await selfsigned.generate(
    [
      { name: 'commonName', value: hostname },
      { name: 'organizationName', value: 'PortalGuard Local' },
    ],
    { keySize: 2048, algorithm: 'sha256', days: 3650, extensions: [{ name: 'subjectAltName', altNames }] }
  );
  fs.writeFileSync(keyPath, pems.private);
  fs.writeFileSync(certPath, pems.cert);
  fs.writeFileSync(path.join(CERTS_DIR, 'ips.json'), JSON.stringify({ ips }));
  console.log(`[portalguard-local] Certificado gerado em ${CERTS_DIR}`);
  return { key: pems.private, cert: pems.cert };
}

const KNOWN_TABLES = new Set([
  'access_entries',
  'blocked_visitors', 'controlid_config', 'controlid_logs', 'devices',
  'incidents', 'mails', 'notifications', 'portaria_equipment', 'profiles', 'push_command_queue',
  'push_subscriptions', 'realtime_events', 'residents', 'shift_acknowledgments', 'shift_equipment_checks', 'shifts',
  'user_roles', 'vapid_keys', 'vehicles', 'facial_release_requests',
]);

// Tabelas cujas escritas passam por rotas dedicadas (nunca pelo CRUD genérico).
const WRITE_PROTECTED_TABLES = new Set(['push_command_queue']);

const JSON_COLUMNS = {
  shifts: ['team_members'],
  controlid_logs: ['payload'],
  push_command_queue: ['command', 'result'],
  devices: ['gate_config'],
};

const BOOLEAN_COLUMNS = {
  access_entries: ['auto_recognized'],
  blocked_visitors: ['is_active'],
  controlid_config: ['is_active'],
  devices: ['is_active'],
  controlid_logs: ['processed'],
  portaria_equipment: ['is_active'],
  notifications: ['read'],
};

const normalizeDocumentValue = (value) =>
  String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');

const COLUMNS = {};
function readTableColumns(table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
}
function tableColumns(table) {
  if (!COLUMNS[table]) {
    COLUMNS[table] = readTableColumns(table);
  }
  return COLUMNS[table];
}
// Re-lê o schema quando uma coluna solicitada não estiver no cache: permite que
// migrações aplicadas (ex.: novas colunas) passem a valer sem reiniciar o servidor.
function invalidateIfColumnMissing(table, names) {
  const cols = tableColumns(table);
  const list = Array.isArray(names) ? names : [names];
  if (list.some(n => n && !cols.has(n))) {
    COLUMNS[table] = readTableColumns(table);
  }
  return COLUMNS[table];
}

function sanitizeWrite(table, row) {
  const out = {};
  const cols = invalidateIfColumnMissing(table, Object.keys(row));
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined || !cols.has(k)) continue;
    let val = v;
    if ((JSON_COLUMNS[table] || []).includes(k)) {
      val = typeof v === 'string' ? v : JSON.stringify(v);
    } else if ((BOOLEAN_COLUMNS[table] || []).includes(k)) {
      val = v === true ? 1 : v === false ? 0 : v;
    }
    out[k] = val;
  }
  if (table === 'access_entries' && Object.prototype.hasOwnProperty.call(out, 'visitor_document')) {
    const norm = normalizeDocumentValue(out.visitor_document);
    if (cols.has('visitor_document_norm')) out.visitor_document_norm = norm.length >= 4 ? norm : null;
  }
  return out;
}

function sanitizeRead(table, row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of JSON_COLUMNS[table] || []) {
    if (typeof out[k] === 'string') {
      try { out[k] = JSON.parse(out[k]); } catch { /* keep as string */ }
    }
  }
  for (const k of BOOLEAN_COLUMNS[table] || []) {
    if (out[k] === 1) out[k] = true;
    else if (out[k] === 0) out[k] = false;
  }
  if (typeof out.photo_url === 'string') {
    out.photo_url = refreshStoredPhotoUrl(out.photo_url);
  }
  return out;
}

function project(row, selectCols) {
  if (!row || !selectCols || selectCols === '*') return row;
  const out = {};
  for (const c of selectCols) if (c in row) out[c] = row[c];
  return out;
}

// ---------- Realtime (SSE) ----------
const realtimeClients = new Set();

function sessionUserFromToken(token) {
  if (!token) return null;
  try {
    const session = db.prepare('SELECT * FROM auth_sessions WHERE token = ?').get(token);
    if (!session || new Date(session.expires_at).getTime() < Date.now()) return null;
    return getUserById(session.user_id) || null;
  } catch {
    return null;
  }
}

const STAFF_ROLE_NAMES = ['admin', 'security_guard', 'receptionist'];

// Filtra cada evento por papel/posse antes de enviar pelo SSE. Moradores nunca
// recebem logs internos do leitor, fila de comandos, payloads de câmera nem
// dados de outros moradores/apartamentos.
function realtimeRowForClient(client, table, row) {
  if (!row) return null;
  const isStaff = client.roles.some((role) => STAFF_ROLE_NAMES.includes(role));
  if (isStaff) {
    if (table === 'notifications' || table === 'push_subscriptions') {
      return row.user_id === client.userId ? row : null;
    }
    return row;
  }
  if (client.roles.includes('resident')) {
    if (table === 'notifications') return row.user_id === client.userId ? row : null;
    if (table === 'realtime_events') return row;
    if (!client.residentId) return null;
    if (table === 'mails') return row.resident_id === client.residentId ? row : null;
    if (table === 'residents') return row.id === client.residentId ? row : null;
    if (table === 'access_entries') {
      if (row.resident_id !== client.residentId) return null;
      const { photo_url: _photo, photo: _photo2, ...safe } = row;
      return safe;
    }
    if (table === 'incidents') return row.resident_id === client.residentId ? row : null;
    return null;
  }
  if (table === 'notifications') return row.user_id === client.userId ? row : null;
  return null;
}

function notifyRealtime(table, event, newRow = null, oldRow = null) {
  if (realtimeClients.size === 0) return;
  for (const client of realtimeClients) {
    try {
      const filteredNew = newRow ? realtimeRowForClient(client, table, newRow) : null;
      const filteredOld = oldRow ? realtimeRowForClient(client, table, oldRow) : null;
      if (!filteredNew && !filteredOld) continue;
      const payload = JSON.stringify({ table, event, new: filteredNew, old: filteredOld });
      client.res.write(`data: ${payload}\n\n`);
    } catch { /* ignore */ }
  }
}

// Reindexa as fotos de visitantes logo após um cadastro/entrada mudar, para que
// o reconhecimento facial de retorno funcione sem esperar o ciclo periódico.
let faceRefreshTimer = null;
function scheduleFaceIndexRefresh() {
  if (!faceEngine || faceRefreshTimer) return;
  faceRefreshTimer = setTimeout(() => {
    faceRefreshTimer = null;
    faceEngine.refreshIndex().catch(() => {});
  }, 1500);
  if (faceRefreshTimer.unref) faceRefreshTimer.unref();
}

app.get('/api/realtime', (req, res) => {
  const headerToken = (req.headers.authorization || '').startsWith('Bearer ')
    ? String(req.headers.authorization).slice(7)
    : null;
  const queryToken = typeof req.query.token === 'string' ? req.query.token : null;
  const user = sessionUserFromToken(headerToken || queryToken);
  if (!user) return res.status(401).json({ error: { message: 'Unauthorized' } });
  const roles = getUserRoles(user.id);
  let residentId = null;
  if (roles.includes('resident')) {
    const resident = db.prepare('SELECT id FROM residents WHERE auth_user_id = ?').get(user.id);
    residentId = resident?.id || null;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const client = { res, userId: user.id, roles, residentId };
  realtimeClients.add(client);
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* ignore */ }
  }, 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    realtimeClients.delete(client);
  });
});

// ---------- Auth ----------
function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now());
  db.prepare('INSERT INTO auth_sessions (id, user_id, token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(genId(), userId, token, now(), new Date(Date.now() + SESSION_TTL_MS).toISOString());
  return token;
}

function publicUser(row) {
  if (!row) return null;
  const roles = getUserRoles(row.id);
  return {
    id: row.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: row.email,
    email_confirmed_at: row.created_at,
    created_at: row.created_at,
    user_metadata: { full_name: row.full_name },
    app_metadata: { roles, provider: 'local' },
  };
}

function getToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return null;
}

function authMiddleware(req, res, next) {
  const token = getToken(req);
  if (!token) return res.status(401).json({ error: { message: 'No token provided' } });
  const session = db.prepare('SELECT * FROM auth_sessions WHERE token = ?').get(token);
  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    return res.status(401).json({ error: { message: 'Session expired or invalid' } });
  }
  const user = getUserById(session.user_id);
  if (!user) return res.status(401).json({ error: { message: 'User not found' } });
  req.user = user;
  req.token = token;
  next();
}

app.post('/api/auth/signin', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ data: null, error: { message: 'Email e senha são obrigatórios' } });
  const user = getUserByEmail(String(email));
  if (!user || !verifyPassword(String(password), user.password_hash)) {
    return res.status(400).json({ data: null, error: { message: 'Invalid login credentials' } });
  }
  const token = createSession(user.id);
  res.json({ data: { user: publicUser(user), session: { access_token: token, token_type: 'bearer', expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString(), user: publicUser(user) } }, error: null });
});

app.post('/api/auth/signup', (req, res) => {
  const { email, password, full_name } = req.body || {};
  if (!email || !password) return res.status(400).json({ data: null, error: { message: 'Email e senha são obrigatórios' } });
  if (String(password).length < 6) return res.status(400).json({ data: null, error: { message: 'Password should be at least 6 characters' } });
  if (getUserByEmail(String(email))) {
    return res.status(400).json({ data: null, error: { message: 'User already registered' } });
  }
  const user = createUser({ email, password, fullName: full_name || '' });
  res.status(201).json({ data: { user: publicUser(user), session: null }, error: null });
});

app.post('/api/auth/signout', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(req.token);
  res.json({ data: null, error: null });
});

app.get('/api/auth/session', authMiddleware, (req, res) => {
  res.json({ data: { session: { access_token: req.token, user: publicUser(req.user) }, user: publicUser(req.user) }, error: null });
});

app.get('/api/auth/user', authMiddleware, (req, res) => {
  res.json({ data: { user: publicUser(req.user) }, error: null });
});

app.post('/api/auth/reset-password', (req, res) => {
  res.json({ data: null, error: { message: 'Modo offline: o envio de e-mail está desativado. Peça ao administrador para redefinir sua senha.' } });
});

app.post('/api/auth/update-password', authMiddleware, (req, res) => {
  const { password } = req.body || {};
  if (!password || String(password).length < 6) {
    return res.status(400).json({ data: null, error: { message: 'A senha deve ter pelo menos 6 caracteres' } });
  }
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(String(password)), now(), req.user.id);
  res.json({ data: { ok: true }, error: null });
});

app.post('/api/auth/update-user', authMiddleware, (req, res) => {
  const { full_name, password } = req.body || {};
  if (full_name) {
    db.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?').run(full_name, now(), req.user.id);
    db.prepare('UPDATE profiles SET full_name = ? WHERE id = ?').run(full_name, req.user.id);
  }
  if (password) {
    if (String(password).length < 6) {
      return res.status(400).json({ data: null, error: { message: 'A senha deve ter pelo menos 6 caracteres' } });
    }
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(String(password)), now(), req.user.id);
  }
  const updated = getUserById(req.user.id);
  res.json({ data: { user: publicUser(updated) }, error: null });
});

// ---------- Filter / OR parsing ----------
function invalidInput(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function assertColumn(table, col) {
  if (typeof col !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(col) || !tableColumns(table).has(col)) {
    throw invalidInput(`Coluna inválida para ${table}: ${col}`);
  }
  return col;
}

const FILTER_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'in', 'like', 'ilike']);

function parseOrExpression(expr, params, table) {
  const conditions = [];
  const normalized = String(expr).trim().replace(/^and\s*\(/i, '').replace(/\)$/, '');
  const clauses = splitTopLevel(normalized);
  for (const clause of clauses) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([\w.]+)\.(eq|neq|gt|gte|lt|lte|is|in|like|ilike)\.(.*)$/);
    if (!m) throw invalidInput(`Filtro OR inválido: ${trimmed}`);
    const [, col, op, rawVal] = m;
    assertColumn(table, col);
    if (op === 'in') {
      if (!rawVal.startsWith('(') || !rawVal.endsWith(')')) throw invalidInput(`Filtro OR inválido: ${trimmed}`);
      const vals = rawVal.slice(1, -1).split(',').map(v => v.trim());
      if (vals.length === 0) throw invalidInput(`Filtro OR inválido: ${trimmed}`);
      const placeholders = vals.map(() => '?').join(',');
      conditions.push(`\`${col}\` IN (${placeholders})`);
      params.push(...vals);
    } else if (op === 'is') {
      if (rawVal === 'null') { conditions.push(`\`${col}\` IS NULL`); }
      else if (rawVal === 'true') { conditions.push(`\`${col}\` = 1`); }
      else if (rawVal === 'false') { conditions.push(`\`${col}\` = 0`); }
      else { conditions.push(`\`${col}\` IS ?`); params.push(rawVal); }
    } else if (op === 'ilike' || op === 'like') {
      conditions.push(`\`${col}\` LIKE ?`);
      params.push(rawVal.replace(/[*]/g, '%'));
    } else {
      const opMap = { eq: '=', neq: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
      conditions.push(`\`${col}\` ${opMap[op]} ?`);
      params.push(rawVal);
    }
  }
  if (conditions.length === 0) throw invalidInput('Filtro OR inválido');
  return conditions;
}

function splitTopLevel(str) {
  const parts = [];
  let depth = 0, current = '';
  for (const ch of str) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; }
    else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function buildWhere(filters, orExpr, params, table) {
  if (filters !== undefined && filters !== null && !Array.isArray(filters)) {
    throw invalidInput('Filtros inválidos: esperado uma lista');
  }
  const conditions = [];
  for (const f of filters || []) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw invalidInput('Filtro inválido');
    const { col, value, not } = f;
    const op = String(f.op || '');
    assertColumn(table, col);
    if (!FILTER_OPS.has(op)) throw invalidInput(`Operador de filtro inválido: ${op}`);
    const prefix = not ? 'NOT ' : '';
    switch (op) {
      case 'eq': conditions.push(`(${prefix}\`${col}\` = ?)`); params.push(value); break;
      case 'neq': conditions.push(`(${prefix}\`${col}\` != ?)`); params.push(value); break;
      case 'gt': conditions.push(`(${prefix}\`${col}\` > ?)`); params.push(value); break;
      case 'gte': conditions.push(`(${prefix}\`${col}\` >= ?)`); params.push(value); break;
      case 'lt': conditions.push(`(${prefix}\`${col}\` < ?)`); params.push(value); break;
      case 'lte': conditions.push(`(${prefix}\`${col}\` <= ?)`); params.push(value); break;
      case 'is':
        if (value === null) conditions.push(`(\`${col}\` IS ${prefix ? 'NOT ' : ''}NULL)`);
        else if (value === true) conditions.push(`(${prefix}\`${col}\` = 1)`);
        else if (value === false) conditions.push(`(${prefix}\`${col}\` = 0)`);
        else conditions.push(`(\`${col}\` IS ?)`), params.push(value);
        break;
      case 'in':
        if (Array.isArray(value) && value.length > 0) {
          const ph = value.map(() => '?').join(',');
          conditions.push(`(${prefix}\`${col}\` IN (${ph}))`);
          params.push(...value);
        } else {
          conditions.push(`(${prefix}0)`);
        }
        break;
      case 'ilike':
      case 'like':
        conditions.push(`(${prefix}\`${col}\` LIKE ?)`);
        params.push(value);
        break;
    }
  }
  if (orExpr !== undefined && orExpr !== null && String(orExpr).trim() !== '') {
    conditions.push(`(${parseOrExpression(orExpr, params, table).join(' OR ')})`);
  }
  return conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
}

// ---------- Generic table API ----------
app.get('/api/table/:table', authMiddleware, (req, res) => {
  const { table } = req.params;
  if (!KNOWN_TABLES.has(table)) return res.status(400).json({ data: null, error: { message: `Unknown table: ${table}` } });
  try {
    const selectRaw = typeof req.query.select === 'string' ? req.query.select : '*';
    let selectCols = '*';
    if (selectRaw !== '*') {
      const requestedCols = selectRaw.split(',').map(c => c.trim()).filter(Boolean);
      const cols = invalidateIfColumnMissing(table, requestedCols);
      for (const c of requestedCols) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c) || !cols.has(c)) {
          throw invalidInput(`Coluna inválida para ${table}: ${c}`);
        }
      }
      selectCols = requestedCols;
    }
    let filters = [];
    if (req.query.filters) {
      try {
        filters = JSON.parse(String(req.query.filters));
      } catch {
        throw invalidInput('Filtros inválidos');
      }
      if (!Array.isArray(filters)) throw invalidInput('Filtros inválidos');
    }
    const orExpr = typeof req.query.or === 'string' ? req.query.or : null;
    let orderCol = null;
    if (req.query.order !== undefined && String(req.query.order) !== '') {
      orderCol = assertColumn(table, String(req.query.order));
    }
    const ascending = req.query.ascending !== 'false';
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : null;
    const offset = req.query.offset ? parseInt(String(req.query.offset), 10) : 0;
    const countExact = req.query.count === 'exact';
    const headOnly = req.query.head === 'true';

    const params = [];
    const where = buildWhere(filters, orExpr, params, table);

    let count = null;
    if (countExact) {
      const countRow = db.prepare(`SELECT COUNT(*) AS c FROM \`${table}\`${where}`).get(...params);
      count = countRow.c;
    }
    if (headOnly) {
      return res.json({ data: [], count, error: null });
    }
    let sql = `SELECT * FROM \`${table}\`${where}`;
    if (orderCol) sql += ` ORDER BY \`${orderCol}\` ${ascending ? 'ASC' : 'DESC'}`;
    if (limit !== null) sql += ` LIMIT ? OFFSET ?`;
    const rows = limit !== null
      ? db.prepare(sql).all(...params, limit, offset)
      : db.prepare(sql).all(...params);
    const data = rows.map(r => project(sanitizeRead(table, r), selectCols));
    res.json({ data, count, error: null });
  } catch (e) {
    res.status(e.statusCode || 500).json({ data: null, error: { message: e.message } });
  }
});

function fillDefaults(table, row) {
  const cols = tableColumns(table);
  const out = { ...row };
  if (!out.id) out.id = genId();
  if (cols.has('created_at') && !out.created_at) out.created_at = now();
  if (cols.has('updated_at') && !out.updated_at) out.updated_at = now();
  if (table === 'access_entries' && !out.entry_time) out.entry_time = now();
  if (table === 'access_entries' && cols.has('visitor_document_norm') && out.visitor_document_norm === undefined) {
    const norm = normalizeDocumentValue(out.visitor_document);
    out.visitor_document_norm = norm.length >= 4 ? norm : null;
  }
  if (table === 'mails' && !out.received_at) out.received_at = now();
  if (table === 'devices') {
    if (!out.protocol) out.protocol = 'controlid_push';
    if (!out.brand) out.brand = out.protocol === 'controlid_push' ? 'controlid' : 'generic';
    if (!out.webhook_token) out.webhook_token = randomBytes(24).toString('hex');
  }
  return out;
}

// Sempre que o cadastro de dispositivos muda (ativar/desativar), o webhook
// precisa ver a alteração imediatamente. Ao desativar, as funções do motor
// (reconhecimento, abertura remota, configuração e pedidos pendentes) são
// suspensas para aquele leitor.
function afterDevicesChanged(rows) {
  controlidWebhook?.invalidateDeviceCaches?.();
  deviceGateway?.invalidateCaches?.();
  for (const row of rows || []) {
    if (!row) continue;
    const inactive = row.is_active === 0 || row.is_active === '0' || row.is_active === false;
    if (!inactive) continue;
    controlidWebhook?.suspendDevice?.(row);
  }
}

app.post('/api/table/:table', authMiddleware, (req, res) => {
  const { table } = req.params;
  if (!KNOWN_TABLES.has(table)) return res.status(400).json({ data: null, error: { message: `Unknown table: ${table}` } });
  if (WRITE_PROTECTED_TABLES.has(table)) return res.status(403).json({ data: null, error: { message: 'Escrita bloqueada: use a rota dedicada do servidor' } });
  const row = sanitizeWrite(table, fillDefaults(table, req.body.row || {}));
  try {
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(',');
    db.prepare(`INSERT INTO \`${table}\` (\`${cols.join('`,`')}\`) VALUES (${placeholders})`).run(...cols.map(c => row[c]));
    const inserted = db.prepare(`SELECT * FROM \`${table}\` WHERE id = ?`).get(row.id);
    notifyRealtime(table, 'INSERT', sanitizeRead(table, inserted));
    if (table === 'access_entries') scheduleFaceIndexRefresh();
    if (table === 'devices') afterDevicesChanged([inserted]);
    res.status(201).json({ data: [sanitizeRead(table, inserted)], error: null });
  } catch (e) {
    res.status(400).json({ data: null, error: { message: e.message } });
  }
});

app.patch('/api/table/:table', authMiddleware, (req, res) => {
  const { table } = req.params;
  if (!KNOWN_TABLES.has(table)) return res.status(400).json({ data: null, error: { message: `Unknown table: ${table}` } });
  if (WRITE_PROTECTED_TABLES.has(table)) return res.status(403).json({ data: null, error: { message: 'Escrita bloqueada: use a rota dedicada do servidor' } });
  const { set, filters, or } = req.body || {};
  const setRow = sanitizeWrite(table, { ...(set || {}) });
  if (Object.keys(setRow).length === 0) return res.json({ data: [], error: null });

  const params = [];
  try {
    const where = buildWhere(filters || [], or || null, params, table);
    if (!where) {
      return res.status(400).json({ data: null, error: { message: 'Filtro obrigatório para atualizar registros' } });
    }
    const oldRows = db.prepare(`SELECT * FROM \`${table}\`${where}`).all(...params);
    const setCols = Object.keys(setRow);
    const setSql = setCols.map(c => `\`${c}\` = ?`).join(', ');
    db.prepare(`UPDATE \`${table}\` SET ${setSql}${where}`).run(...setCols.map(c => setRow[c]), ...params);
    const updatedRows = db.prepare(`SELECT * FROM \`${table}\`${where}`).all(...params);
    const mapped = updatedRows.map(r => sanitizeRead(table, r));
    mapped.forEach(r => notifyRealtime(table, 'UPDATE', r, oldRows.find(o => o.id === r.id) || null));
    if (table === 'access_entries') scheduleFaceIndexRefresh();
    if (table === 'devices') afterDevicesChanged(mapped);
    res.json({ data: mapped, error: null });
  } catch (e) {
    res.status(e.statusCode || 400).json({ data: null, error: { message: e.message } });
  }
});

app.delete('/api/table/:table', authMiddleware, (req, res) => {
  const { table } = req.params;
  if (!KNOWN_TABLES.has(table)) return res.status(400).json({ data: null, error: { message: `Unknown table: ${table}` } });
  if (WRITE_PROTECTED_TABLES.has(table)) return res.status(403).json({ data: null, error: { message: 'Escrita bloqueada: use a rota dedicada do servidor' } });
  const { filters, or } = req.body || {};
  const params = [];
  try {
    const where = buildWhere(filters || [], or || null, params, table);
    if (!where) {
      return res.status(400).json({ data: null, error: { message: 'Filtro obrigatório para excluir registros' } });
    }
    const oldRows = db.prepare(`SELECT * FROM \`${table}\`${where}`).all(...params);
    db.prepare(`DELETE FROM \`${table}\`${where}`).run(...params);
    oldRows.forEach(r => notifyRealtime(table, 'DELETE', null, sanitizeRead(table, r)));
    if (table === 'access_entries') scheduleFaceIndexRefresh();
    if (table === 'devices') {
      for (const row of oldRows) {
        controlidWebhook?.suspendDevice?.(row);
      }
      controlidWebhook?.invalidateDeviceCaches?.();
      deviceGateway?.invalidateCaches?.();
    }
    res.json({ data: null, error: null });
  } catch (e) {
    res.status(e.statusCode || 400).json({ data: null, error: { message: e.message } });
  }
});

app.post('/api/table/:table/upsert', authMiddleware, (req, res) => {
  const { table } = req.params;
  if (!KNOWN_TABLES.has(table)) return res.status(400).json({ data: null, error: { message: `Unknown table: ${table}` } });
  if (WRITE_PROTECTED_TABLES.has(table)) return res.status(403).json({ data: null, error: { message: 'Escrita bloqueada: use a rota dedicada do servidor' } });
  const { rows, onConflict } = req.body || {};
  const conflictKey = onConflict || 'id';
  if (!Array.isArray(rows)) return res.status(400).json({ data: null, error: { message: 'rows must be an array' } });
  try {
    assertColumn(table, conflictKey);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ data: null, error: { message: e.message } });
  }
  const inserted = [];
  const notifications = [];
  let transactionOpen = false;
  try {
    const selectStmt = db.prepare(`SELECT * FROM \`${table}\` WHERE \`${conflictKey}\` = ?`);
    db.exec('BEGIN IMMEDIATE');
    transactionOpen = true;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Linha inválida no upsert');
      const rawRow = sanitizeWrite(table, raw);
      const keyValue = rawRow[conflictKey];
      if (keyValue === undefined || keyValue === null) throw new Error(`Missing conflict key value: ${conflictKey}`);
      const existing = selectStmt.get(keyValue);
      const row = existing
        ? { ...rawRow, ...(tableColumns(table).has('updated_at') ? { updated_at: now() } : {}) }
        : fillDefaults(table, rawRow);
      const cols = Object.keys(row);
      const placeholders = cols.map(() => '?').join(',');
      const quotedCols = cols.map(c => `\`${c}\``).join(', ');
      const updates = cols.filter(c => c !== conflictKey).map(c => `\`${c}\` = excluded.\`${c}\``).join(', ');
      const insertSql = updates
        ? `INSERT INTO \`${table}\` (${quotedCols}) VALUES (${placeholders}) ON CONFLICT(\`${conflictKey}\`) DO UPDATE SET ${updates}`
        : `INSERT OR IGNORE INTO \`${table}\` (${quotedCols}) VALUES (${placeholders})`;
      db.prepare(insertSql).run(...cols.map(c => row[c]));
      const result = selectStmt.get(keyValue);
      notifications.push({ existing, result });
      inserted.push(result);
    }
    db.exec('COMMIT');
    transactionOpen = false;
  } catch (e) {
    if (transactionOpen) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    return res.status(400).json({ data: [], error: { message: e.message } });
  }
  for (const { existing, result } of notifications) {
    notifyRealtime(table, existing ? 'UPDATE' : 'INSERT', sanitizeRead(table, result), existing ? sanitizeRead(table, existing) : null);
  }
  if (table === 'access_entries') scheduleFaceIndexRefresh();
  if (table === 'devices') afterDevicesChanged(inserted);
  res.status(200).json({ data: inserted.map(r => sanitizeRead(table, r)), error: null });
});

// ---------- Device command queue (server-authoritative) ----------
const ALLOWED_DEVICE_ENDPOINTS = new Set([
  'create_or_modify_objects',
  'destroy_objects',
  'create_objects',
  'load_objects',
  'user_get_image',
  'user_set_image',
  'remote_enroll',
  'enroller_state',
  'set_configuration',
]);

function findDeviceForCommand(deviceId) {
  if (!deviceId) return null;
  try {
    return db.prepare('SELECT * FROM devices WHERE id = ? OR serial_number = ? OR ip_address = ? LIMIT 1')
      .get(deviceId, deviceId, deviceId) || null;
  } catch {
    return null;
  }
}

function isDeviceRowActive(row) {
  return !!row && !(row.is_active === 0 || row.is_active === '0' || row.is_active === false);
}

function deviceCommandKey(row) {
  return row?.serial_number || row?.ip_address || row?.id || null;
}

app.post('/api/device-commands', authMiddleware, (req, res) => {
  const body = req.body || {};
  const targetId = body.device_id || body.deviceId;
  if (!targetId) return res.status(400).json({ data: null, error: { message: 'device_id é obrigatório' } });
  const row = findDeviceForCommand(targetId);
  if (!row) return res.status(404).json({ data: null, error: { message: 'Dispositivo não encontrado' } });
  if (!isDeviceRowActive(row)) {
    return res.status(409).json({ data: null, error: { message: 'Dispositivo desativado: funções do motor suspensas.' } });
  }
  if (getDeviceProtocol(row) !== 'controlid_push') {
    return res.status(400).json({ data: null, error: { message: 'Este dispositivo não usa comandos Control iD PUSH' } });
  }
  const endpoint = String(body.endpoint || '').replace(/\.fcgi$/i, '');
  if (!ALLOWED_DEVICE_ENDPOINTS.has(endpoint)) {
    return res.status(400).json({ data: null, error: { message: 'Comando não permitido: ' + endpoint } });
  }
  const verb = String(body.verb || 'POST').toUpperCase();
  if (verb !== 'POST' && verb !== 'GET') {
    return res.status(400).json({ data: null, error: { message: 'Método do comando inválido' } });
  }
  const command = {
    verb,
    endpoint,
    body: body.body ?? {},
    contentType: body.contentType || 'application/json',
  };
  if (body.queryString) command.queryString = String(body.queryString);
  const id = genId();
  const key = deviceCommandKey(row);
  db.prepare('INSERT INTO push_command_queue (id, command, created_at, device_id, status) VALUES (?,?,?,?,?)')
    .run(id, JSON.stringify(command), now(), key, 'pending');
  res.status(201).json({ data: { id, status: 'pending', device_id: key }, error: null });
});

app.post('/api/device-commands/clear', authMiddleware, (req, res) => {
  const targetId = req.body?.device_id || req.body?.deviceId;
  if (!targetId) return res.status(400).json({ data: null, error: { message: 'device_id é obrigatório' } });
  const row = findDeviceForCommand(targetId);
  if (!row) return res.status(404).json({ data: null, error: { message: 'Dispositivo não encontrado' } });
  const key = deviceCommandKey(row);
  const identifiers = [...new Set([key, row.id, row.serial_number, row.ip_address].filter(Boolean).map(String))];
  const placeholders = identifiers.map(() => '?').join(',');
  db.prepare(`UPDATE push_command_queue SET status = 'error', result = ?
    WHERE device_id IN (${placeholders}) AND status IN ('pending', 'executing')`)
    .run(JSON.stringify({ error: 'stale_cleanup_before_capture' }), ...identifiers);
  res.json({ data: { ok: true }, error: null });
});

app.get('/api/device-commands/:id', authMiddleware, (req, res) => {
  const row = db.prepare('SELECT id, device_id, status, result, executed_at FROM push_command_queue WHERE id = ?')
    .get(req.params.id);
  if (!row) return res.status(404).json({ data: null, error: { message: 'Comando não encontrado' } });
  let result = row.result;
  if (typeof result === 'string') {
    try { result = JSON.parse(result); } catch { /* mantém string */ }
  }
  res.json({ data: { ...row, result }, error: null });
});

// ---------- Restauração transacional de backup ----------
const RESTORE_ORDER = [
  'profiles', 'user_roles', 'residents', 'vehicles', 'devices', 'controlid_config',
  'portaria_equipment', 'vapid_keys', 'push_subscriptions', 'shifts', 'shift_equipment_checks',
  'incidents', 'blocked_visitors', 'access_entries', 'mails', 'notifications',
];
const RESTORE_ALLOWED_TABLES = new Set(
  RESTORE_ORDER.filter((table) => KNOWN_TABLES.has(table) && !WRITE_PROTECTED_TABLES.has(table))
);

function restoreBackupTables(tables) {
  if (!Array.isArray(tables)) throw invalidInput('Formato de restauração inválido');
  const orderIndex = new Map(RESTORE_ORDER.map((table, index) => [table, index]));
  const localUserIds = new Set(db.prepare('SELECT id FROM users').all().map((row) => row.id));
  const prepared = [];
  const seen = new Set();
  for (const entry of tables) {
    if (!entry || typeof entry !== 'object') throw invalidInput('Tabela de restauração inválida');
    const table = entry.table;
    if (!RESTORE_ALLOWED_TABLES.has(table)) throw invalidInput(`Tabela não permitida na restauração: ${table}`);
    if (seen.has(table)) throw invalidInput(`Tabela repetida na restauração: ${table}`);
    seen.add(table);
    if (!Array.isArray(entry.rows)) throw invalidInput(`Linhas inválidas para ${table}`);
    let rows = entry.rows.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidInput(`Linha inválida em ${table}`);
      const sanitized = sanitizeWrite(table, fillDefaults(table, raw));
      if (!sanitized.id) sanitized.id = genId();
      return sanitized;
    });
    // Nunca restaura perfil/papel órfão: o usuário precisa existir localmente.
    if (table === 'profiles') {
      rows = rows.filter((row) => row.id && localUserIds.has(row.id));
    } else if (table === 'user_roles') {
      rows = rows.filter((row) => row.user_id && localUserIds.has(row.user_id));
    }
    if (rows.length === 0) continue;
    prepared.push({ table, rows });
  }
  prepared.sort((a, b) => orderIndex.get(a.table) - orderIndex.get(b.table));
  const tablesWithRows = prepared.filter((entry) => entry.rows.length > 0);
  if (tablesWithRows.length === 0) {
    return { results: [], totalOk: 0, totalFail: 0, snapshot: null };
  }

  // Snapshot automático antes de qualquer alteração, para permitir desfazer.
  const backupsDir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotName = `pre-restore-${stamp}-${randomBytes(3).toString('hex')}.json`;
  const snapshot = { createdAt: now(), tables: {} };
  for (const { table } of tablesWithRows) {
    snapshot.tables[table] = db.prepare(`SELECT * FROM \`${table}\``).all();
  }
  fs.writeFileSync(path.join(backupsDir, snapshotName), JSON.stringify(snapshot), 'utf8');

  const results = [];
  let totalOk = 0;
  let transactionOpen = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    transactionOpen = true;
    for (const { table, rows } of tablesWithRows) {
      const cols = tableColumns(table);
      for (const row of rows) {
        const keys = Object.keys(row).filter((key) => cols.has(key));
        if (keys.length === 0) throw new Error(`Linha sem colunas válidas em ${table}`);
        const quotedCols = keys.map((key) => `\`${key}\``).join(', ');
        const placeholders = keys.map(() => '?').join(', ');
        const updates = keys
          .filter((key) => key !== 'id')
          .map((key) => `\`${key}\` = excluded.\`${key}\``)
          .join(', ');
        const sql = updates
          ? `INSERT INTO \`${table}\` (${quotedCols}) VALUES (${placeholders}) ON CONFLICT(\`id\`) DO UPDATE SET ${updates}`
          : `INSERT OR IGNORE INTO \`${table}\` (${quotedCols}) VALUES (${placeholders})`;
        db.prepare(sql).run(...keys.map((key) => row[key]));
      }
      results.push({ table, ok: rows.length, fail: 0 });
      totalOk += rows.length;
    }
    db.exec('COMMIT');
    transactionOpen = false;
  } catch (e) {
    if (transactionOpen) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    const err = invalidInput(`Falha ao restaurar dados: ${e.message}`);
    err.snapshot = snapshotName;
    throw err;
  }

  if (tablesWithRows.some((entry) => entry.table === 'access_entries')) scheduleFaceIndexRefresh();
  const deviceRows = tablesWithRows.find((entry) => entry.table === 'devices')?.rows || [];
  if (deviceRows.length > 0) afterDevicesChanged(deviceRows);
  return { results, totalOk, totalFail: 0, snapshot: snapshotName };
}

// ---------- RPC ----------
app.post('/api/rpc/:name', authMiddleware, (req, res) => {
  const { name } = req.params;
  const args = req.body?.args || {};
  if (name === 'notify_all_staff') {
    const staffRoles = ['admin', 'security_guard', 'receptionist'];
    const staffUsers = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role IN (?,?,?)').all(...staffRoles).map(r => r.user_id);
    const insertStmt = db.prepare('INSERT INTO notifications (id, user_id, title, body, type, related_id, created_at, read) VALUES (?,?,?,?,?,?,?,?)');
    for (const userId of staffUsers) {
      insertStmt.run(genId(), userId, args._title || 'Novo pedido', args._body || '', args._type || 'authorization', args._related_id || null, now(), 0);
    }
    return res.json({ data: null, error: null });
  }
  if (name === 'restore_backup') {
    const roles = getUserRoles(req.user.id);
    if (!roles.some((role) => STAFF_ROLE_NAMES.includes(role))) {
      return res.status(403).json({ data: null, error: { message: 'Apenas equipe da portaria/admin pode restaurar backups' } });
    }
    try {
      const result = restoreBackupTables(args.tables);
      return res.json({ data: result, error: null });
    } catch (e) {
      const tables = Array.isArray(args.tables) ? args.tables : [];
      const failed = tables.map((entry) => ({
        table: String(entry?.table || 'desconhecida'),
        ok: 0,
        fail: Array.isArray(entry?.rows) ? entry.rows.length : 0,
        error: e.message,
      }));
      const totalFail = failed.reduce((sum, item) => sum + item.fail, 0);
      return res.status(e.statusCode || 400).json({
        data: {
          results: failed,
          totalOk: 0,
          totalFail,
          snapshot: e.snapshot || null,
        },
        error: { message: e.message },
      });
    }
  }
  res.status(404).json({ data: null, error: { message: `Unknown RPC: ${name}` } });
});

// ---------- Storage ----------
function isValidBucket(bucket) {
  return typeof bucket === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(bucket);
}

function safeStoragePath(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').replace(/\.\./g, '').replace(/^\/+/, '');
}

function bucketDir(bucket) {
  if (!isValidBucket(bucket)) throw new Error('Bucket inválido');
  const dir = path.resolve(PHOTOS_DIR, bucket);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveStorageTarget(bucket, filePath) {
  const base = path.resolve(bucketDir(bucket));
  const target = path.resolve(base, safeStoragePath(filePath));
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

let cachedStorageSecret = null;
function getStorageSecret() {
  if (process.env.PORTALGUARD_STORAGE_SECRET) return process.env.PORTALGUARD_STORAGE_SECRET;
  if (cachedStorageSecret) return cachedStorageSecret;
  const secretFile = path.join(DATA_DIR, 'storage-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (saved) { cachedStorageSecret = saved; return saved; }
    }
  } catch { /* recria */ }
  const secret = randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  } catch { /* usa segredo em memória */ }
  cachedStorageSecret = secret;
  return secret;
}

function storageSignature(bucket, safePath, exp) {
  return createHmac('sha256', getStorageSecret())
    .update(`${bucket}\n${safePath}\n${exp}`)
    .digest('hex');
}

function buildSignedStorageUrl(bucket, filePath, expiresInSeconds = 3600) {
  const safePath = safeStoragePath(filePath);
  const ttl = Math.max(1, Math.min(Number(expiresInSeconds) || 3600, 31536000));
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = storageSignature(bucket, safePath, exp);
  const params = new URLSearchParams({ bucket, path: safePath, exp: String(exp), sig });
  return `/api/storage/file?${params.toString()}`;
}

// URLs antigas gravadas no banco no formato /api/storage/file?bucket=...&path=...
// (sem assinatura) continuam funcionando: ao ler a linha o servidor re-assina.
function refreshStoredPhotoUrl(value, ttlSeconds = 3600) {
  const raw = String(value ?? '');
  if (!raw.startsWith('/api/storage/file')) return value;
  try {
    const parsed = new URL(raw, 'http://localhost');
    const bucket = parsed.searchParams.get('bucket');
    const filePath = parsed.searchParams.get('path');
    if (!bucket || !filePath || !isValidBucket(bucket)) return value;
    return buildSignedStorageUrl(bucket, filePath, ttlSeconds);
  } catch {
    return value;
  }
}

function verifyStorageSignature(bucket, filePath, expValue, sigValue) {
  const exp = Number.parseInt(String(expValue ?? ''), 10);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = storageSignature(bucket, safeStoragePath(filePath), exp);
  const provided = String(sigValue ?? '');
  if (provided.length !== expected.length || provided.length === 0) return false;
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  } catch {
    return false;
  }
}

app.post('/api/storage/sign', authMiddleware, (req, res) => {
  const { bucket, path: filePath, seconds } = req.body || {};
  if (!isValidBucket(bucket) || !filePath) {
    return res.status(400).json({ data: null, error: { message: 'bucket e path são obrigatórios' } });
  }
  const signedUrl = buildSignedStorageUrl(bucket, filePath, seconds);
  res.json({ data: { signedUrl, signedURL: signedUrl }, error: null });
});

app.post('/api/storage/upload', authMiddleware, (req, res) => {
  const { bucket, path: filePath, data } = req.body || {};
  if (!bucket || !filePath || !data) return res.status(400).json({ data: null, error: { message: 'bucket, path e data são obrigatórios' } });
  if (!isValidBucket(bucket)) return res.status(400).json({ data: null, error: { message: 'Bucket inválido' } });
  const safePath = safeStoragePath(filePath);
  const target = resolveStorageTarget(bucket, safePath);
  if (!target) return res.status(400).json({ data: null, error: { message: 'Caminho inválido' } });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const base64 = String(data).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
  fs.writeFileSync(target, Buffer.from(base64, 'base64'));
  if (bucket === 'resident-photos' && faceEngine) {
    faceEngine.refreshIndex().catch(() => {});
  }
  res.json({ data: { path: safePath }, error: null });
});

app.post('/api/storage/remove', authMiddleware, (req, res) => {
  const { bucket, paths } = req.body || {};
  if (!bucket || !Array.isArray(paths)) return res.status(400).json({ data: null, error: { message: 'bucket e paths são obrigatórios' } });
  if (!isValidBucket(bucket)) return res.status(400).json({ data: null, error: { message: 'Bucket inválido' } });
  for (const p of paths) {
    const target = resolveStorageTarget(bucket, p);
    if (!target) continue;
    try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
  }
  res.json({ data: { message: 'removed' }, error: null });
});

app.get('/api/storage/list', authMiddleware, (req, res) => {
  const { bucket, path: listPath = '' } = req.query;
  if (!bucket) return res.status(400).json({ data: null, error: { message: 'bucket é obrigatório' } });
  if (!isValidBucket(bucket)) return res.status(400).json({ data: null, error: { message: 'Bucket inválido' } });
  const base = bucketDir(bucket);
  const dir = path.resolve(base, safeStoragePath(listPath));
  if (dir !== path.resolve(base) && !dir.startsWith(path.resolve(base) + path.sep)) {
    return res.status(400).json({ data: null, error: { message: 'Caminho inválido' } });
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const data = entries.filter(e => e.isFile()).map(e => {
      let updatedAt = null;
      try { updatedAt = fs.statSync(path.join(dir, e.name)).mtime.toISOString(); } catch { /* ignore */ }
      return {
        name: e.name,
        id: `${String(listPath || '')}/${e.name}`.replace(/^\/+/, ''),
        updated_at: updatedAt,
        created_at: updatedAt,
      };
    });
    res.json({ data, error: null });
  } catch {
    res.json({ data: [], error: null });
  }
});

app.get('/api/storage/file', (req, res) => {
  const { bucket, path: filePath, exp, sig } = req.query;
  if (!bucket || !filePath) return res.status(400).json({ error: { message: 'bucket e path são obrigatórios' } });
  if (!isValidBucket(bucket)) return res.status(400).json({ error: { message: 'Bucket inválido' } });
  if (!verifyStorageSignature(bucket, filePath, exp, sig)) {
    return res.status(403).json({ error: { message: 'URL expirada ou assinatura inválida' } });
  }
  const target = resolveStorageTarget(bucket, filePath);
  if (!target || !fs.existsSync(target)) return res.status(404).json({ error: { message: 'not found' } });
  // Fotos podem ser substituídas no mesmo caminho: nunca permitir cache antigo.
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.sendFile(target);
});

// ---------- Functions (edge function emuladas) ----------
function notifyUser(userId, title, body, type = 'system', relatedId = null) {
  if (!userId) return;
  db.prepare('INSERT INTO notifications (id, user_id, title, body, type, related_id, created_at, read) VALUES (?,?,?,?,?,?,?,?)')
    .run(genId(), userId, title, body, type, relatedId, now(), 0);
}

function notifyStaff(title, body, type = 'system', relatedId = null) {
  const staffUsers = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role IN (?,?,?)').all('admin', 'security_guard', 'receptionist').map(r => r.user_id);
  for (const userId of staffUsers) notifyUser(userId, title, body, type, relatedId);
}

// Rota dedicada: o nome da função tem "/" e o parâmetro :name do Express não
// casa segmentos com barra (o frontend chama supabase.functions.invoke(
// 'controlid-webhook/push-config') -> /api/functions/controlid-webhook/push-config).
app.post('/api/functions/controlid-webhook/push-config', authMiddleware, (req, res) => {
  const { device_id, deviceId } = req.body || {};
  const targetDeviceId = device_id || deviceId;
  if (!targetDeviceId) return res.status(400).json({ data: { error: 'device_id é obrigatório' }, error: null });
  const deviceRow = findDeviceForCommand(targetDeviceId);
  if (!deviceRow) {
    return res.status(404).json({ data: { error: 'Dispositivo não encontrado' }, error: null });
  }
  if (!isDeviceRowActive(deviceRow)) {
    return res.status(409).json({ data: { error: 'Dispositivo desativado: funções do motor suspensas.' }, error: null });
  }
  if (getDeviceProtocol(deviceRow) !== 'controlid_push') {
    return res.status(400).json({ data: { error: 'Este dispositivo não usa configuração Control iD PUSH.' }, error: null });
  }
  const key = deviceCommandKey(deviceRow);
  const fullConfig = buildWebhookConfig(req, { facial: isFacialDevice(db, key), deviceId: key });
  const command = { verb: 'POST', endpoint: 'set_configuration', body: fullConfig, contentType: 'application/json' };
  const commandId = genId();
  db.prepare('INSERT INTO push_command_queue (id, command, created_at, device_id, status) VALUES (?,?,?,?,?)')
    .run(commandId, JSON.stringify(command), now(), key, 'pending');
  db.prepare('INSERT INTO controlid_logs (id, device_id, event_type, payload, processed, received_at) VALUES (?,?,?,?,?,?)')
    .run(genId(), key, 'config_push_queued', JSON.stringify({ queued_config: fullConfig }), 0, now());
  res.json({ data: { ok: true, id: commandId, message: 'Configuration queued for push. Device will receive it on next poll.' }, error: null });
});

app.post('/api/functions/:name', authMiddleware, async (req, res) => {
  const { name } = req.params;
  const body = req.body || {};
  try {
    // Frame ao vivo da câmera do leitor facial, para o cadastro capturar a
    // foto direto do dispositivo (mesmo mecanismo da identificação central).
    if (name === 'device-frame') {
      const deviceId = body.device_id || body.deviceId;
      if (!deviceId) return res.status(400).json({ data: null, error: { message: 'device_id é obrigatório' } });
      const row = findDeviceForCommand(deviceId);
      if (!row) return res.status(404).json({ data: null, error: { message: 'Dispositivo não encontrado ou sem IP cadastrado.' } });
      if (!isDeviceRowActive(row)) {
        return res.status(409).json({ data: null, error: { message: 'Dispositivo desativado: funções do motor suspensas.' } });
      }
      if (getDeviceProtocol(row) !== 'controlid_push') {
        return res.status(400).json({ data: null, error: { message: 'Captura de frame disponível apenas para dispositivos Control iD.' } });
      }
      const address = row.ip_address;
      if (!address) return res.status(404).json({ data: null, error: { message: 'Dispositivo não encontrado ou sem IP cadastrado.' } });
      const frame = await getDeviceFrame(address);
      if (!frame) return res.status(502).json({ data: null, error: { message: 'O dispositivo não retornou imagem. Verifique se está online.' } });
      return res.json({ data: { image: `data:image/jpeg;base64,${frame.toString('base64')}` }, error: null });
    }

    if (name === 'send-push-notification') {
      const { action } = body;
      if (action === 'get-vapid-key') {
        return res.json({ data: { publicKey: null }, error: null });
      }
      if (action === 'send') {
        notifyUser(body.user_id, body.title || 'Notificação', body.body || '', 'push', body.tag);
        return res.json({ data: { ok: true }, error: null });
      }
      if (action === 'send-to-staff') {
        notifyStaff(body.title || 'Notificação', body.body || '', 'push', body.tag);
        return res.json({ data: { ok: true }, error: null });
      }
      return res.json({ data: { ok: false }, error: null });
    }

    if (name === 'register-resident') {
      const { email, password } = body || {};
      if (!email || !password) return res.status(400).json({ data: { error: 'Email e senha são obrigatórios' }, error: null });
      const resident = db.prepare('SELECT * FROM residents WHERE email = ?').get(String(email).trim().toLowerCase());
      if (!resident) {
        return res.status(200).json({ data: { error: 'Nenhum morador cadastrado com este e-mail na portaria. Fale com o porteiro.' }, error: null });
      }
      if (resident.auth_user_id) {
        return res.status(200).json({ data: { error: 'Já existe uma conta vinculada a este morador.' }, error: null });
      }
      if (getUserByEmail(String(email))) {
        return res.status(200).json({ data: { error: 'Este e-mail já está em uso.' }, error: null });
      }
      const user = createUser({ email, password, fullName: resident.name });
      db.prepare('INSERT INTO user_roles (id, user_id, role, granted_at) VALUES (?,?,?,?)').run(genId(), user.id, 'resident', now());
      db.prepare('UPDATE residents SET auth_user_id = ? WHERE id = ?').run(user.id, resident.id);
      notifyStaff(`Novo morador cadastrado`, `${resident.name} criou sua conta no Portal do Morador.`, 'resident');
      return res.json({ data: { ok: true }, error: null });
    }

    if (name === 'notify-mail-received') {
      const { resident_id, mail_id, sender } = body || {};
      const resident = resident_id ? db.prepare('SELECT * FROM residents WHERE id = ?').get(resident_id) : null;
      if (resident?.auth_user_id) {
        notifyUser(resident.auth_user_id, 'Correspondência recebida', `Você recebeu uma correspondência${sender ? ` de ${sender}` : ''}.`, 'mail', mail_id);
      }
      db.prepare('INSERT INTO realtime_events (id, type, description, timestamp, priority, related_id, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(genId(), 'mail', `Correspondência registrada para ${resident?.name || 'morador'}`, now(), 'medium', mail_id || null, now());
      return res.json({ data: { ok: true }, error: null });
    }

    // Liberação facial de uso único para cadastros do Novo Cadastro.
    // A portaria recebe o pedido quando a pessoa retorna; aprovar cria uma
    // nova visita (entrada + saída) e aciona o relé do leitor remotamente.
    if (name === 'facial-release') {
      const staffRoles = getUserRoles(req.user.id);
      const isStaff = staffRoles.some((role) => ['admin', 'security_guard', 'receptionist'].includes(role));
      if (!isStaff) return res.status(403).json({ error: { message: 'Acesso restrito à equipe da portaria' } });

      const action = String(body.action || 'list');
      const ts = now();
      const ttlCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();

      db.prepare(`UPDATE facial_release_requests SET status = 'expired', resolved_at = ?
        WHERE status = 'pending' AND requested_at < ?`).run(ts, ttlCutoff);

      const resolvePhotoUrl = (value) => {
        if (!value) return null;
        const str = String(value);
        if (str.startsWith('data:') || /^https?:/i.test(str)) return str;
        if (str.startsWith('/api/storage/file')) return refreshStoredPhotoUrl(str, 300);
        if (str.startsWith('/api/')) return str;
        return buildSignedStorageUrl('entry-photos', str, 300);
      };

      if (action === 'list') {
        const rows = db.prepare(`SELECT * FROM facial_release_requests
          WHERE status = 'pending' ORDER BY requested_at DESC LIMIT 20`).all();
        const photoIds = [...new Set(rows
          .filter((row) => !row.photo_url && row.photo_entry_id)
          .map((row) => row.photo_entry_id))];
        const entryPhotos = new Map();
        if (photoIds.length) {
          const placeholders = photoIds.map(() => '?').join(',');
          db.prepare(`SELECT id, photo_url FROM access_entries WHERE id IN (${placeholders})`)
            .all(...photoIds)
            .forEach((entry) => entryPhotos.set(entry.id, entry.photo_url));
        }
        return res.json({
          requests: rows.map((row) => ({
            ...row,
            photo_url: resolvePhotoUrl(row.photo_url || entryPhotos.get(row.photo_entry_id) || null),
          })),
        });
      }

      if (action === 'approve' || action === 'deny') {
        const requestId = body.request_id || body.id;
        if (!requestId) return res.status(400).json({ error: { message: 'request_id é obrigatório' } });
        const request = db.prepare('SELECT * FROM facial_release_requests WHERE id = ?').get(requestId);
        if (!request) return res.status(404).json({ error: { message: 'Pedido de liberação não encontrado' } });

        if (action === 'deny') {
          if (request.status !== 'pending') {
            return res.status(409).json({ error: { message: 'Este pedido já foi resolvido' } });
          }
          db.prepare(`UPDATE facial_release_requests SET status = 'denied', resolved_at = ?, resolved_by = ?
            WHERE id = ? AND status = 'pending'`).run(ts, req.user.id, requestId);
          const updated = db.prepare('SELECT * FROM facial_release_requests WHERE id = ?').get(requestId);
          notifyRealtime('facial_release_requests', 'UPDATE', updated);
          return res.json({ ok: true });
        }

        if (request.status !== 'pending') {
          return res.status(409).json({ error: { message: 'Este pedido já foi resolvido' } });
        }

        // O destino desta entrada vem SEMPRE do cadastro de moradores: a
        // portaria escolhe explicitamente um morador e o servidor deriva
        // nome/apartamento do banco. Texto livre ou colaborador é recusado.
        if (body.apartment !== undefined || body.resident_name !== undefined) {
          return res.status(400).json({ error: { message: 'Informe apenas resident_id: o destino é derivado do cadastro de moradores' } });
        }
        if (!body.resident_id) {
          return res.status(400).json({ error: { message: 'Selecione um morador para autorizar a entrada' } });
        }
        const chosenResident = db.prepare('SELECT id, name, apartment, person_type FROM residents WHERE id = ?').get(body.resident_id);
        if (!chosenResident) {
          return res.status(400).json({ error: { message: 'Morador selecionado não encontrado' } });
        }
        if (chosenResident.person_type && chosenResident.person_type !== 'morador') {
          return res.status(400).json({ error: { message: 'Selecione um morador para autorizar a entrada' } });
        }
        if (!String(chosenResident.apartment || '').trim()) {
          return res.status(400).json({ error: { message: 'Morador selecionado sem apartamento cadastrado' } });
        }
        const residentId = chosenResident.id;
        const residentName = chosenResident.name;
        const apartment = chosenResident.apartment;

        // Localiza a entrada pré-cadastrada pelo documento normalizado (ou
        // nome exato quando não há documento válido). Homônimos ambíguos são
        // recusados para não vincular a entrada à pessoa errada.
        const subjectKeyDoc = String(request.subject_key || '').startsWith('doc:')
          ? String(request.subject_key).slice(4)
          : '';
        const subjectDoc = normalizeDocumentValue(request.visitor_document || subjectKeyDoc);
        const hasDoc = subjectDoc.length >= 4;
        const subjectClause = hasDoc
          ? 'visitor_document_norm = ?'
          : 'lower(trim(visitor_name)) = lower(trim(?))';
        const subjectValue = hasDoc ? subjectDoc : (request.visitor_name || '');
        let pendingEntry = null;
        if (subjectValue) {
          const pendingRows = db.prepare(`SELECT * FROM access_entries
              WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
                AND ${subjectClause}
                AND exit_time IS NULL
                AND entry_scan_at IS NULL
              ORDER BY entry_time DESC LIMIT 2`).all(subjectValue);
          if (pendingRows.length > 1) {
            return res.status(409).json({
              error: { message: 'Cadastro ambíguo: mais de uma entrada pendente para esta pessoa' },
            });
          }
          pendingEntry = pendingRows[0] || null;
        }

        if (subjectValue) {
          const activeEntry = db.prepare(`SELECT id, visitor_name, apartment FROM access_entries
            WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
              AND ${subjectClause}
              AND exit_time IS NULL
            LIMIT 1`).get(subjectValue);
          if (activeEntry && activeEntry.id !== pendingEntry?.id) {
            return res.status(409).json({
              error: {
                message: `${activeEntry.visitor_name} já possui uma entrada ativa (${activeEntry.apartment}). Registre a saída antes de uma nova entrada.`,
              },
            });
          }
        }

        // Somente dispositivo ATIVO pode receber a abertura remota.
        let deviceRow = null;
        if (request.device_id) {
          deviceRow = db.prepare(
            "SELECT * FROM devices WHERE (id = ? OR serial_number = ? OR ip_address = ?) AND is_active = 1 LIMIT 1"
          ).get(request.device_id, request.device_id, request.device_id) || null;
        } else {
          deviceRow = db.prepare(
            "SELECT * FROM devices WHERE type = 'facial_recognition' AND is_active = 1 ORDER BY created_at ASC LIMIT 1"
          ).get() || null;
        }
        const deviceId = deviceRow ? (deviceRow.serial_number || deviceRow.ip_address || deviceRow.id) : null;
        const isControlidDevice = deviceRow ? getDeviceProtocol(deviceRow) === 'controlid_push' : false;

        const entryId = pendingEntry?.id || genId();
        const doorCommand = isControlidDevice
          ? buildOpenCommandForDevice(deviceRow, { portalId: 1, reason: 1 })
          : null;

        let queued = false;
        db.exec('BEGIN');
        try {
          if (pendingEntry) {
            db.prepare(`UPDATE access_entries
              SET apartment = ?, resident_id = ?, resident_name = ?,
                  entry_time = ?, entry_scan_at = ?, auto_recognized = 1,
                  visitor_document_norm = COALESCE(visitor_document_norm, ?),
                  notes = ?, photo_url = COALESCE(photo_url, ?)
              WHERE id = ?`).run(
              apartment,
              residentId,
              residentName,
              ts,
              ts,
              hasDoc ? subjectDoc : null,
              'Entrada confirmada pela portaria',
              request.photo_url || null,
              entryId,
            );
          } else {
            db.prepare(`INSERT INTO access_entries (
              id, apartment, auto_recognized, badge_number, company, entry_time, entry_scan_at, exit_time,
              notes, photo_url, purpose, registered_by, resident_id, resident_name,
              vehicle_color, vehicle_model, vehicle_plate, visitor_document, visitor_document_norm, visitor_name, visitor_type
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              entryId,
              apartment,
              1,
              request.badge_number || null,
              request.company || null,
              ts,
              ts,
              null,
              'Liberação facial autorizada pela portaria',
              request.photo_url || null,
              request.purpose || null,
              'reconhecimento_facial',
              residentId,
              residentName,
              request.vehicle_color || null,
              request.vehicle_model || null,
              request.vehicle_plate || null,
              request.visitor_document || '',
              hasDoc ? subjectDoc : null,
              request.visitor_name,
              request.visitor_type || 'visitor',
            );
          }

          db.prepare(`UPDATE facial_release_requests
            SET status = 'approved', resolved_at = ?, resolved_by = ?, entry_id = ?
            WHERE id = ? AND status = 'pending'`).run(ts, req.user.id, entryId, requestId);

          if (deviceId && isControlidDevice && doorCommand) {
            db.prepare('INSERT INTO push_command_queue (id, command, created_at, device_id, status) VALUES (?,?,?,?,?)')
              .run(genId(), JSON.stringify(doorCommand), ts, deviceId, 'pending');
            queued = true;
          }

          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          console.error('Facial release approve error:', e);
          return res.status(500).json({ error: { message: 'Não foi possível liberar o acesso facial' } });
        }

        const entry = db.prepare('SELECT * FROM access_entries WHERE id = ?').get(entryId);
        if (entry) notifyRealtime('access_entries', pendingEntry ? 'UPDATE' : 'INSERT', { ...entry, auto_recognized: !!entry.auto_recognized });
        const updatedRequest = db.prepare('SELECT * FROM facial_release_requests WHERE id = ?').get(requestId);
        notifyRealtime('facial_release_requests', 'UPDATE', updatedRequest);

        // Dispositivo genérico/LPR abre por relé HTTP configurável; sem relé
        // configurado não há como abrir remotamente.
        let relayResult = null;
        if (deviceRow && !isControlidDevice) {
          relayResult = await triggerHttpRelay(deviceRow, {
            event_source: 'facial_release',
            credential_type: 'plate',
            plate: request.vehicle_plate || null,
            request_id: requestId,
            entry_id: entryId,
            reason: 'Liberação confirmada pela portaria',
          });
        }
        const remoteOpen = queued || relayResult?.triggered === true;

        db.prepare('INSERT INTO controlid_logs (id, device_id, event_type, payload, processed, received_at) VALUES (?,?,?,?,?,?)')
          .run(genId(), deviceId || 'facial-release', 'facial_release', JSON.stringify({
            action: 'approve',
            request_id: requestId,
            entry_id: entryId,
            visitor_name: request.visitor_name,
            visitor_document: request.visitor_document,
            resolved_by: req.user.id,
            door_command: doorCommand,
            queued,
            relay: relayResult,
          }), 1, ts);

        return res.json({ ok: true, entry_id: entryId, remote_open: remoteOpen });
      }

      return res.status(400).json({ error: { message: 'Ação inválida' } });
    }

    res.status(404).json({ data: null, error: { message: `Unknown function: ${name}` } });
  } catch (e) {
    res.status(500).json({ data: null, error: { message: e.message } });
  }
});

// ---------- Admin (local) ----------
app.post('/api/admin/clear', authMiddleware, (req, res) => {
  const tables = [...KNOWN_TABLES].filter(t => !['profiles', 'user_roles'].includes(t));
  for (const t of tables) {
    db.prepare(`DELETE FROM \`${t}\``).run();
  }
  res.json({ data: { ok: true }, error: null });
});

// ---------- Info de rede (para o configurador Control iD e acesso do morador) ----------
app.get('/api/network-info', authMiddleware, (req, res) => {
  const roles = getUserRoles(req.user.id);
  if (!roles.some((role) => STAFF_ROLE_NAMES.includes(role))) {
    return res.status(403).json({ data: null, error: { message: 'Acesso restrito à equipe da portaria' } });
  }
  const port = Number(process.env.PORTALGUARD_PORT || process.env.PORT || 8080);
  const addresses = currentIPv4s();
  const rank = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  addresses.sort((a, b) => rank(a) - rank(b));
  let devices = [];
  try {
    devices = db.prepare('SELECT * FROM devices').all().map((d) => ({
      id: d.id,
      name: d.name || null,
      ip: d.ip_address,
      deviceId: d.serial_number || d.ip_address || d.id,
      protocol: getDeviceProtocol(d),
      brand: d.brand || null,
      type: d.type || null,
      webhookToken: d.webhook_token || null,
      gateConfig: parseGateConfig(d),
    }));
  } catch { /* ignore */ }
  res.json({
    data: {
      host: addresses[0] || '127.0.0.1',
      port,
      httpsPort: HTTPS_PORT,
      addresses,
      webhookSecret: getWebhookSecret(),
      devices,
    },
    error: null,
  });
});

// Download do certificado para instalar no celular (HTTPS fica seguro e o app
// instala). Mesma rota no HTTP e no HTTPS.
app.get('/cert/ca', (req, res) => {
  const certPath = path.join(CERTS_DIR, 'server.crt');
  if (!fs.existsSync(certPath)) {
    return res.status(404).json({ error: { message: 'Certificado não disponível ainda' } });
  }
  res.setHeader('Content-Type', 'application/x-x509-ca-cert');
  res.setHeader('Content-Disposition', 'attachment; filename="PortalGuard-Local-CA.crt"');
  res.sendFile(certPath);
});

// ---------- Static (build do frontend) ----------
const distDir = process.env.PORTALGUARD_WEB_DIR || path.join(__dirname, '..', 'dist');
if (fs.existsSync(distDir)) {
  // Apresentação pública: HTML próprio (metadados de compartilhamento), fora do
  // shell do app. Precisa vir antes do static/fallback do SPA.
  const presentationFile = path.join(distDir, 'apresentacao', 'index.html');
  app.get(['/apresentacao', '/apresentacao/'], (req, res) => {
    if (!fs.existsSync(presentationFile)) {
      return res.status(404).send('Apresentacao indisponivel nesta versao.');
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(presentationFile);
  });

  app.use(express.static(distDir));
  app.get(/^\/(?!api\/|_vite|@vite|src\/|node_modules).*/, (req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const PORT = process.env.PORTALGUARD_PORT || process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`[portalguard-local] Servidor rodando em http://127.0.0.1:${PORT}`);
  console.log(`[portalguard-local] Login padrão: ${admin.email} / ${process.env.ADMIN_PASSWORD || 'portaguard@2024'}`);
});

// HTTPS (PWA do morador): certificado gerado na primeira execução.
const disableHttps = process.env.PORTALGUARD_DISABLE_HTTPS === '1' || process.env.PORTALGUARD_DISABLE_HTTPS === 'true';
if (!disableHttps) {
  (async () => {
    try {
      const tls = await ensureSelfSignedCert();
      https.createServer({ key: tls.key, cert: tls.cert }, app).listen(HTTPS_PORT, () => {
        console.log(`[portalguard-local] HTTPS (Portal do Morador/PWA) em https://127.0.0.1:${HTTPS_PORT}`);
        console.log(`[portalguard-local] Instale o certificado no celular: abra http://<IP-do-PC>:${PORT}/cert/ca no navegador do celular`);
      });
    } catch (e) {
      console.error('[portalguard-local] Não foi possível iniciar HTTPS:', e.message);
    }
  })();
}

export default app;
