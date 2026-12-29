// @vitest-environment node
// Teste de integração HTTP: sobe o servidor Express real (Node puro, onde
// node:sqlite funciona) num banco temporário e valida o fluxo de API.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

let server: ChildProcess | null = null;
let port = 0;
let base = '';
let token = '';
let tmpDir = '';
const WEBHOOK_SECRET = 'itest-secret';
let relayServer: http.Server | null = null;
let relayPort = 0;
const relayHits: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: any }> = [];

function webhookUrl(path = '', params = ''): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${base}/api/controlid-webhook${path}${sep}secret=${WEBHOOK_SECRET}${params ? `&${params}` : ''}`;
}

async function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status >= 200) return;
    } catch {
      /* still starting */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Servidor de teste não subiu a tempo');
}

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  return res.json();
}

async function getDeviceBySerial(serial: string): Promise<any> {
  const res = await api('/api/table/devices?select=*&filters=' + encodeURIComponent(JSON.stringify([
    { col: 'serial_number', op: 'eq', value: serial },
  ])));
  return res.data?.[0] || null;
}

// Mesmo algoritmo usado no cadastro (src/lib/device-capture.ts) e no webhook.
function hardwareIdFor(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) | 0;
  return Math.abs(hash);
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-itest-'));
  port = await getFreePort();
  const httpsPort = await getFreePort();
  base = `http://127.0.0.1:${port}`;

  // Relé HTTP local para validar abertura configurável por dispositivo.
  relayPort = await getFreePort();
  relayServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: any = raw;
      try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* mantém texto */ }
      relayHits.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => relayServer!.listen(relayPort, '127.0.0.1', () => resolve()));

  server = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      // O servidor também sobe HTTPS; usar uma porta livre evita conflito com
      // uma instalação real do PortalGuard rodando na máquina de testes.
      PORTALGUARD_HTTPS_PORT: String(httpsPort),
      PGDATA_DIR: tmpDir,
      PORTALGUARD_DEVICE_MIN_CONFIDENCE: '50',
      CONTROLID_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stdout?.on('data', (d) => { logs += d; });
  server.stderr?.on('data', (d) => { logs += d; });

  await waitForServer(`${base}/api/table/residents`);

  const signin = await api('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ email: 'admin@portalguard.local', password: 'portaguard@2024' }),
  });
  expect(signin.error).toBeNull();
  token = signin.data.session.access_token;
  expect(signin.data.user?.email).toBe('admin@portalguard.local');
  expect(signin.data.session.user?.email).toBe('admin@portalguard.local');

  // O webhook só aceita dispositivos cadastrados e ativos.
  const testDevices = ['cid-web-1', 'cid-dec-1', 'cid-dec-2', 'cid-push-1', 'cid-none-1', 'cid-heart-1', 'cid-session-1'];
  for (let i = 0; i < testDevices.length; i++) {
    const serial = testDevices[i];
    const created = await api('/api/table/devices', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: `it_dev_${serial}`,
          name: `Leitor Teste ${serial}`,
          type: 'facial_recognition',
          location: 'Teste',
          status: 'online',
          ip_address: `127.0.0.${20 + i}`,
          serial_number: serial,
          is_active: true,
        },
      }),
    });
    expect(created.error).toBeNull();
  }

  // Dispositivos multi-marca (webhook genérico / LPR) com relé HTTP configurável.
  const lprCreated = await api('/api/table/devices', {
    method: 'POST',
    body: JSON.stringify({
      row: {
        id: 'it_dev_lpr',
        name: 'LPR Garagem',
        type: 'license_plate',
        location: 'Garagem',
        status: 'online',
        serial_number: 'lpr-1',
        is_active: true,
        protocol: 'generic_webhook',
        brand: 'generic',
        gate_config: {
          relay_url: `http://127.0.0.1:${relayPort}/open`,
          relay_method: 'POST',
          relay_token: 'relay-secret',
          relay_channel: '2',
        },
      },
    }),
  });
  expect(lprCreated.error).toBeNull();
  expect(lprCreated.data[0].protocol).toBe('generic_webhook');
  expect(lprCreated.data[0].webhook_token).toBeTruthy();

  const lprTwoCreated = await api('/api/table/devices', {
    method: 'POST',
    body: JSON.stringify({
      row: {
        id: 'it_dev_lpr2',
        name: 'LPR Garagem 2',
        type: 'license_plate',
        location: 'Garagem 2',
        status: 'online',
        serial_number: 'lpr-2',
        is_active: true,
        protocol: 'generic_webhook',
        brand: 'generic',
        gate_config: {
          relay_url: `http://127.0.0.1:${relayPort}/open2`,
          relay_method: 'POST',
          relay_token: 'relay-secret-2',
        },
      },
    }),
  });
  expect(lprTwoCreated.error).toBeNull();
  expect(lprTwoCreated.data[0].webhook_token).toBeTruthy();
});

function killServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill(); } catch { resolve(); }
  });
}

afterAll(async () => {
  if (server) await killServer(server);
  if (relayServer) {
    await new Promise<void>((resolve) => relayServer!.close(() => resolve()));
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('integração do backend local', () => {
  it('cria e lê um morador', async () => {
    const id = 'it_res_001';
    const ins = await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id, name: 'Integração Teste', apartment: '404', cpf: '12345678901' } }),
    });
    expect(ins.error).toBeNull();
    expect(ins.data[0].id).toBe(id);

    const sel = await api(`/api/table/residents?select=*&filters=${encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: id }]))}`);
    expect(sel.data).toHaveLength(1);
    expect(sel.data[0].name).toBe('Integração Teste');
  });

  it('atualiza com PATCH aplicando filtros', async () => {
    const upd = await api('/api/table/residents', {
      method: 'PATCH',
      body: JSON.stringify({
        set: { phone: '11999998888' },
        filters: [{ col: 'id', op: 'eq', value: 'it_res_001' }],
      }),
    });
    expect(upd.error).toBeNull();
    const sel = await api('/api/table/residents?select=phone&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_res_001' }])));
    expect(sel.data[0].phone).toBe('11999998888');
  });

  it('upsert insere e depois atualiza preservando created_at', async () => {
    const first = await api('/api/table/residents/upsert', {
      method: 'POST',
      body: JSON.stringify({ rows: [{ id: 'it_res_002', name: 'Upsert 1', apartment: '101', created_at: '2026-01-01T00:00:00.000Z' }], onConflict: 'id' }),
    });
    expect(first.error).toBeNull();
    expect(first.data[0].name).toBe('Upsert 1');

    const second = await api('/api/table/residents/upsert', {
      method: 'POST',
      body: JSON.stringify({ rows: [{ id: 'it_res_002', name: 'Upsert 2', apartment: '102' }], onConflict: 'id' }),
    });
    expect(second.error).toBeNull();
    expect(second.data[0].name).toBe('Upsert 2');
    expect(second.data[0].apartment).toBe('102');
    expect(second.data[0].created_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('or() com operadores eq/ilike funciona', async () => {
    const res = await api('/api/table/residents?select=id&or=' + encodeURIComponent('name.ilike.%upsert%,id.eq.it_res_001'));
    expect(res.error).toBeNull();
    expect(res.data.length).toBe(2);
  });

  it('rejeita tabela desconhecida', async () => {
    const res = await api('/api/table/nao_existe?select=*');
    expect(res.error).toBeTruthy();
  });

  it('bloqueia acesso sem token', async () => {
    const res = await fetch(`${base}/api/table/residents?select=*`);
    expect(res.status).toBe(401);
  });

  it('access_entries sempre recebe entry_time no insert', async () => {
    const ins = await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({ row: { visitor_name: 'Prestador Sem Hora', visitor_document: '999000111', apartment: '101', visitor_type: 'service_provider' } }),
    });
    expect(ins.error).toBeNull();
    expect(ins.data[0].entry_time).toBeTruthy();

    const withTime = await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({ row: { visitor_name: 'Com Hora Fixa', visitor_document: '999000222', apartment: '102', entry_time: '2026-05-01T10:00:00.000Z' } }),
    });
    expect(withTime.error).toBeNull();
    expect(withTime.data[0].entry_time).toBe('2026-05-01T10:00:00.000Z');
  });

  it('getSession devolve user dentro da session', async () => {
    const sess = await api('/api/auth/session');
    expect(sess.error).toBeNull();
    expect(sess.data.session.access_token).toBe(token);
    expect(sess.data.session.user?.email).toBe('admin@portalguard.local');
    expect(sess.data.user?.email).toBe('admin@portalguard.local');
  });

  it('upload e listagem de storage', async () => {
    const up = await api('/api/storage/upload', {
      method: 'POST',
      body: JSON.stringify({
        bucket: 'resident-photos',
        path: 'it_res_001/foto.png',
        data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      }),
    });
    expect(up.error).toBeNull();
    const list = await api('/api/storage/list?bucket=resident-photos&path=it_res_001');
    expect(list.data).toHaveLength(1);
    expect(list.data[0].name).toBe('foto.png');
  });

  it('Control iD webhook: identificação de morador responde abertura de porta', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_web_res',
          name: 'Morador Web',
          apartment: '801',
          contract_end_date: '2099-12-31',
        },
      }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_web_res'),
        portal_id: 1,
        device_id: 'cid-web-1',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.event).toBe(7);
    expect(data.user_id).toBe(hardwareIdFor('it_web_res'));
    expect(Array.isArray(data.actions)).toBe(true);
    expect(data.actions[0].action).toBe('sec_box');
  });

  it('Control iD webhook: usuário só cadastrado no equipamento é negado pelo motor', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 123, user_name: 'Andar - Nome', portal_id: 1, device_id: 'cid-web-1' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).event).toBe(6);
  });

  it('Control iD webhook: identificação negada pelo dispositivo (evento 3)', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 3, user_id: 0, portal_id: 1, device_id: 'cid-web-1' }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.event).toBe(6);
    expect(data.actions).toBeUndefined();
  });

  it('Control iD webhook: decisão central libera morador ativo', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dec_ativo',
          name: 'Carlos Decisao',
          apartment: '701',
          vehicle_tag: '778899',
          contract_end_date: '2099-12-31',
        },
      }),
    });

    const byTag = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 55, user_name: '701 - Carlos Decisao', card_value: '000778899', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    expect((await byTag.json()).event).toBe(7);

    const byName = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 56, user_name: '701 - Carlos Decisao', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    const named = await byName.json();
    expect(named.event).toBe(7);
    expect(named.actions[0].action).toBe('sec_box');
  });

  it('Control iD webhook: reconhece morador de apartamento com nome', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dec_salinas',
          name: 'Carlos Salinas',
          apartment: 'SALINAS 97',
          contract_end_date: '2099-12-31',
        },
      }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 57, user_name: 'SALINAS 97 - Carlos Salinas', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    const data = await res.json();
    expect(data.event).toBe(7);
    expect(data.actions[0].action).toBe('sec_box');
  });

  it('Control iD webhook: mapeia user_id do iDFace direto para o morador (sem depender do nome)', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_dec_ativo'),
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    const data = await res.json();
    expect(data.event).toBe(7);
    expect(data.actions[0].action).toBe('sec_box');
  });

  it('Control iD webhook: confiança abaixo do mínimo nega a liberação', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_dec_ativo'),
        confidence: 10,
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    expect((await res.json()).event).toBe(6);
  });

  it('Control iD webhook: confiança acima do mínimo libera o morador', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_dec_ativo'),
        confidence: 80,
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    expect((await res.json()).event).toBe(7);
  });

  it('Control iD webhook: cadastro do Novo Cadastro tem prioridade sobre nome parecido de morador', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dec_colisao',
          name: 'Joao Colisao',
          apartment: '703',
          contract_end_date: '2099-12-31',
        },
      }),
    });
    await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          visitor_name: 'Joao Col',
          visitor_document: 'VIS-COLL-1',
          apartment: '999',
          visitor_type: 'visitor',
          entry_time: '2026-01-01T10:00:00.000Z',
          exit_time: '2026-01-01T11:00:00.000Z',
        },
      }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: 58,
        user_name: '703 - Joao Col',
        registration: 'VIS-COLL-1',
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    const data = await res.json();
    expect(data.event).toBe(6);
  });

  it('Control iD webhook: decisão central nega contrato vencido', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dec_vencido',
          name: 'Inquilino Vencido',
          apartment: '702',
          contract_end_date: '2020-01-01',
        },
      }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 57, user_name: '702 - Inquilino Vencido', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.event).toBe(6);
    expect(data.actions).toBeUndefined();
  });

  it('Control iD webhook: nega contrato vencido também pelo user_id do iDFace', async () => {
    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_dec_vencido'),
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    expect((await res.json()).event).toBe(6);
  });

  it('Control iD webhook: decisão central nega pessoa bloqueada', async () => {
    await api('/api/table/blocked_visitors', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_blocked_1',
          visitor_name: 'Invasor Teste',
          visitor_document: '99988877766',
          is_active: true,
        },
      }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 58, user_name: 'InvASOR Teste', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    const data = await res.json();
    expect(data.event).toBe(6);
    expect(data.actions).toBeUndefined();
  });

  it('Control iD webhook: fila push entrega comando e recebe resultado', async () => {
    const queued = await api('/api/functions/controlid-webhook/push-config', {
      method: 'POST',
      body: JSON.stringify({ device_id: 'cid-push-1' }),
    });
    expect(queued.error).toBeNull();

    const poll = await fetch(webhookUrl('', 'deviceId=cid-push-1'));
    expect(poll.status).toBe(200);
    const cmd = await poll.json();
    expect(cmd.endpoint).toBe('set_configuration');
    expect(cmd.verb).toBe('POST');
    expect(cmd.body.push_server).toBeTruthy();

    const result = await fetch(webhookUrl('', 'deviceId=cid-push-1'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(result.status).toBe(200);

    const rows = await api('/api/table/push_command_queue?select=status,result&filters=' + encodeURIComponent(JSON.stringify([{ col: 'device_id', op: 'eq', value: 'cid-push-1' }])));
    expect(rows.error).toBeNull();
    const done = rows.data.find(r => r.status === 'done');
    expect(done).toBeTruthy();
    expect(done.result?.ok).toBe(true);
  });

  it('Control iD webhook: fila vazia devolve resposta vazia e heartbeat é aceito', async () => {
    const empty = await fetch(webhookUrl('', 'deviceId=cid-none-1'));
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe('');

    const heartbeat = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: 'cid-heart-1', access_logs: [] }),
    });
    expect(heartbeat.status).toBe(200);
  });

  it('Control iD webhook: session_is_valid responde true', async () => {
    const res = await fetch(webhookUrl('/session_is_valid.fcgi'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: 'cid-session-1' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).session_is_valid).toBe(true);
  });

  it('doméstico reconhecido registra entrada e saída no log de acesso', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_colab_1', name: 'Domestico Fixo', apartment: '801', person_type: 'empregado' } }),
    });

    const scan = () => fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 900, user_name: '801 - Domestico Fixo', portal_id: 1, device_id: 'cid-dec-1' }),
    });

    // Primeira leitura: entrada registrada e aberta.
    expect((await (await scan()).json()).event).toBe(7);

    const rows = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'resident_id', op: 'eq', value: 'it_colab_1' }])));
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(1);
    const entry = rows.data[0];
    expect(entry.visitor_type).toBe('service_provider');
    expect(entry.visitor_name).toBe('Domestico Fixo');
    expect(entry.apartment).toBe('801');
    expect(entry.entry_time).toBeTruthy();
    expect(entry.entry_scan_at).toBeTruthy();
    expect(entry.exit_time).toBeNull();
    expect(entry.auto_recognized).toBe(true);

    // Simula a saída algum tempo depois (fora da janela anti-duplicação).
    await api('/api/table/access_entries', {
      method: 'PATCH',
      body: JSON.stringify({
        set: {
          entry_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          entry_scan_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
        filters: [{ col: 'id', op: 'eq', value: entry.id }],
      }),
    });
    expect((await (await scan()).json()).event).toBe(7);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const afterExit = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'resident_id', op: 'eq', value: 'it_colab_1' }])));
    expect(afterExit.data).toHaveLength(1);
    expect(afterExit.data[0].exit_time).toBeTruthy();
    expect(afterExit.data[0].exit_time).not.toBe(afterExit.data[0].entry_time);
  });

  it('prestador fixo do cadastro de moradores registra entrada e saída no log de acesso', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_prest_1', name: 'Prestador Fixo', apartment: '901', person_type: 'prestador', cpf: '11122233344' } }),
    });

    const scan = () => fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        user_id: hardwareIdFor('it_prest_1'),
        user_name: '901 - Prestador Fixo',
        portal_id: 1,
        device_id: 'cid-dec-2',
      }),
    });

    expect((await (await scan()).json()).event).toBe(7);

    const rows = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'resident_id', op: 'eq', value: 'it_prest_1' }])));
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(1);
    const entry = rows.data[0];
    expect(entry.visitor_type).toBe('service_provider');
    expect(entry.visitor_name).toBe('Prestador Fixo');
    expect(entry.apartment).toBe('901');
    expect(entry.visitor_document).toBe('11122233344');
    expect(entry.entry_time).toBeTruthy();
    expect(entry.entry_scan_at).toBeTruthy();
    expect(entry.exit_time).toBeNull();
    expect(entry.auto_recognized).toBe(true);

    // Saída registrada na leitura seguinte, fora da janela anti-duplicação.
    await api('/api/table/access_entries', {
      method: 'PATCH',
      body: JSON.stringify({
        set: {
          entry_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          entry_scan_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
        filters: [{ col: 'id', op: 'eq', value: entry.id }],
      }),
    });
    expect((await (await scan()).json()).event).toBe(7);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const afterExit = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'resident_id', op: 'eq', value: 'it_prest_1' }])));
    expect(afterExit.data).toHaveLength(1);
    expect(afterExit.data[0].exit_time).toBeTruthy();
  });

  it('prestador do Novo Cadastro exige confirmação da portaria e endereço de destino', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_dest_1', name: 'Morador Destino', apartment: '902', person_type: 'morador' } }),
    });
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_dest_2', name: 'Morador Destino Dois', apartment: '904', person_type: 'morador' } }),
    });
    // Cadastro feito no formulário do Novo Cadastro (entrada ainda não confirmada).
    const preRegistro = await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_novo_prest_1',
          visitor_name: 'Prestador Novo Cadastro',
          visitor_document: 'PREST-NOVO-1',
          visitor_type: 'service_provider',
          apartment: '902',
          resident_id: 'it_dest_1',
          resident_name: 'Morador Destino',
          entry_time: new Date().toISOString(),
          exit_time: null,
        },
      }),
    });
    expect(preRegistro.error).toBeNull();

    const scan = () => fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        registration: 'PREST-NOVO-1',
        user_name: '902 - Prestador Novo Cadastro',
        portal_id: 1,
        device_id: 'cid-dec-2',
      }),
    });

    // O portão NÃO abre sozinho: a portaria precisa confirmar.
    expect((await (await scan()).json()).event).toBe(6);

    const requests = await api('/api/table/facial_release_requests?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'visitor_document', op: 'eq', value: 'PREST-NOVO-1' }])));
    expect(requests.error).toBeNull();
    expect(requests.data).toHaveLength(1);
    const request = requests.data[0];
    expect(request.status).toBe('pending');
    expect(request.visitor_type).toBe('service_provider');
    expect(request.visitor_name).toBe('Prestador Novo Cadastro');

    // A portaria confirma e escolhe o endereço de destino.
    const approve = await fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: request.id, resident_id: 'it_dest_2' }),
    });
    expect(approve.status).toBe(200);
    expect((await approve.json()).ok).toBe(true);

    const entries = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'visitor_document', op: 'eq', value: 'PREST-NOVO-1' }])));
    expect(entries.data).toHaveLength(1);
    const entry = entries.data[0];
    expect(entry.id).toBe('it_novo_prest_1');
    expect(entry.apartment).toBe('904');
    expect(entry.resident_id).toBe('it_dest_2');
    expect(entry.resident_name).toBe('Morador Destino Dois');
    expect(entry.entry_scan_at).toBeTruthy();
    expect(entry.exit_time).toBeNull();

    // Simula a saída algum tempo depois (fora da janela anti-duplicação).
    await api('/api/table/access_entries', {
      method: 'PATCH',
      body: JSON.stringify({
        set: {
          entry_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          entry_scan_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
        filters: [{ col: 'id', op: 'eq', value: 'it_novo_prest_1' }],
      }),
    });

    // A leitura seguinte registra a saída, sem nova confirmação.
    expect((await (await scan()).json()).event).toBe(7);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const afterExit = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_novo_prest_1' }])));
    expect(afterExit.data[0].exit_time).toBeTruthy();
  });

  it('desativar o dispositivo suspende o motor imediatamente', async () => {
    const deviceId = 'cid-off-1';
    await api('/api/table/devices', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dev_off',
          name: 'Leitor Teste',
          type: 'facial_recognition',
          location: 'Teste',
          status: 'online',
          ip_address: '127.0.0.10',
          serial_number: deviceId,
          is_active: true,
        },
      }),
    });
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_morador_off', name: 'Morador Ativo Off', apartment: '903', person_type: 'morador' } }),
    });

    const identify = () => fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        user_id: hardwareIdFor('it_morador_off'),
        user_name: '903 - Morador Ativo Off',
        portal_id: 1,
        device_id: deviceId,
      }),
    });

    expect((await (await identify()).json()).event).toBe(7);

    await api('/api/table/facial_release_requests', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_fr_off',
          subject_key: 'doc:OFF',
          visitor_name: 'Visitante Off',
          visitor_type: 'visitor',
          status: 'pending',
          requested_at: new Date().toISOString(),
          device_id: deviceId,
        },
      }),
    });
    const queuedCmd = await api('/api/device-commands', {
      method: 'POST',
      body: JSON.stringify({
        device_id: deviceId,
        endpoint: 'load_objects',
        body: {},
      }),
    });
    expect(queuedCmd.error).toBeNull();
    const queuedCmdId = queuedCmd.data.id;

    const off = await api('/api/table/devices', {
      method: 'PATCH',
      body: JSON.stringify({
        set: { is_active: false },
        filters: [{ col: 'id', op: 'eq', value: 'it_dev_off' }],
      }),
    });
    expect(off.error).toBeNull();

    // Cache invalidado na hora: a próxima identificação é negada.
    expect((await (await identify()).json()).event).toBe(6);

    // Comandos (abertura remota/config) não são entregues ao leitor desativado.
    const push = await fetch(webhookUrl('', `deviceId=${deviceId}`));
    expect(push.status).toBe(200);
    expect((await push.text()).trim()).toBe('');

    const fr = await api('/api/table/facial_release_requests?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_fr_off' }])));
    expect(fr.data[0].status).toBe('expired');

    const cmd = await api(`/api/device-commands/${queuedCmdId}`);
    expect(cmd.data.status).toBe('error');
  });

  it('morador reconhecido NÃO gera registro no log de acesso', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_morador_1', name: 'Morador Sem Log', apartment: '802', person_type: 'morador' } }),
    });

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 901, user_name: '802 - Morador Sem Log', portal_id: 1, device_id: 'cid-dec-1' }),
    });
    expect((await res.json()).event).toBe(7);

    const rows = await api('/api/table/access_entries?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'resident_id', op: 'eq', value: 'it_morador_1' }])));
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(0);
  });

  it('liberação facial: aprovação exige apartamento e morador', async () => {
    const semApto = await api('/api/table/facial_release_requests', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_fr_sem_apto',
          subject_key: 'doc:SEMAPTO',
          visitor_name: 'Sem Apartamento',
          visitor_type: 'visitor',
          status: 'pending',
          requested_at: new Date().toISOString(),
        },
      }),
    });
    expect(semApto.error).toBeNull();

    const semAptoRes = await fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: 'it_fr_sem_apto' }),
    });
    expect(semAptoRes.status).toBe(400);

    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_fr_colab', name: 'Colaborador Facial', apartment: '803', person_type: 'colaborador' } }),
    });
    const comColab = await api('/api/table/facial_release_requests', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_fr_colab',
          subject_key: 'doc:COLABFACIAL',
          visitor_name: 'Visitante Colab',
          visitor_type: 'visitor',
          apartment: '803',
          status: 'pending',
          requested_at: new Date().toISOString(),
        },
      }),
    });
    expect(comColab.error).toBeNull();

    const colabRes = await fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: 'it_fr_colab', resident_id: 'it_fr_colab' }),
    });
    expect(colabRes.status).toBe(400);
  });

  it('webhook recusa segredo ausente/errado e dispositivo desconhecido', async () => {
    const body = JSON.stringify({ event: 1, user_id: hardwareIdFor('it_web_res'), portal_id: 1, device_id: 'cid-web-1' });
    const headers = { 'Content-Type': 'application/json' };

    const semSegredo = await fetch(`${base}/api/controlid-webhook`, { method: 'POST', headers, body });
    expect(semSegredo.status).toBe(401);

    const segredoErrado = await fetch(`${base}/api/controlid-webhook?secret=errado`, { method: 'POST', headers, body });
    expect(segredoErrado.status).toBe(401);

    const desconhecido = await fetch(webhookUrl('', 'deviceId=cid-ghost'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 1, user_id: 1, portal_id: 1 }),
    });
    expect(desconhecido.status).toBe(403);

    const semDispositivo = await fetch(webhookUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 1, user_id: 1, portal_id: 1 }),
    });
    expect(semDispositivo.status).toBe(403);

    const conflito = await fetch(webhookUrl('', 'deviceId=cid-web-1'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 1, user_id: 1, portal_id: 1, device_id: 'cid-dec-1' }),
    });
    expect(conflito.status).toBe(403);
  });

  it('dispositivo desativado é negado no webhook e recusado no push-config', async () => {
    const serial = 'cid-inactive-1';
    const created = await api('/api/table/devices', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dev_inactive',
          name: 'Leitor Inativo',
          type: 'facial_recognition',
          location: 'Teste',
          status: 'online',
          ip_address: '127.0.0.99',
          serial_number: serial,
          is_active: false,
        },
      }),
    });
    expect(created.error).toBeNull();

    const ident = await fetch(webhookUrl('', `deviceId=${serial}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 1,
        user_id: hardwareIdFor('it_web_res'),
        portal_id: 1,
        device_id: serial,
      }),
    });
    expect(ident.status).toBe(200);
    expect((await ident.json()).event).toBe(6);

    const push = await fetch(`${base}/api/functions/controlid-webhook/push-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ device_id: serial }),
    });
    expect(push.status).toBe(409);
    expect((await push.json()).data.error).toContain('desativado');
  });

  it('storage exige URL assinada e network-info/realtime exigem autenticação', async () => {
    const unsigned = await fetch(`${base}/api/storage/file?bucket=resident-photos&path=it_res_001/foto.png`);
    expect(unsigned.status).toBe(403);

    const noAuthSign = await fetch(`${base}/api/storage/sign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucket: 'resident-photos', path: 'it_res_001/foto.png' }),
    });
    expect(noAuthSign.status).toBe(401);

    const sign = await api('/api/storage/sign', {
      method: 'POST',
      body: JSON.stringify({ bucket: 'resident-photos', path: 'it_res_001/foto.png', seconds: 60 }),
    });
    expect(sign.error).toBeNull();
    const signedUrl: string = sign.data.signedUrl;
    expect(signedUrl).toContain('sig=');
    const signedFile = await fetch(`${base}${signedUrl}`);
    expect(signedFile.status).toBe(200);

    const tampered = await fetch(`${base}${signedUrl.replace(/sig=[^&]+/, 'sig=deadbeef')}`);
    expect(tampered.status).toBe(403);

    const netNoAuth = await fetch(`${base}/api/network-info`);
    expect(netNoAuth.status).toBe(401);
    const net = await api('/api/network-info');
    expect(net.error).toBeNull();
    expect(net.data.webhookSecret).toBe(WEBHOOK_SECRET);
    expect(Array.isArray(net.data.devices)).toBe(true);

    const sseNoAuth = await fetch(`${base}/api/realtime`);
    expect(sseNoAuth.status).toBe(401);
  });

  it('liberação facial recusa texto livre e morador inválido', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_fr_prestador', name: 'Prestador Destino', apartment: '906', person_type: 'prestador' } }),
    });
    const req = await api('/api/table/facial_release_requests', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_fr_freetext',
          subject_key: 'doc:FREETEXT1',
          visitor_name: 'Visitante Texto Livre',
          visitor_document: 'FREETEXT1',
          visitor_type: 'visitor',
          status: 'pending',
          requested_at: new Date().toISOString(),
        },
      }),
    });
    expect(req.error).toBeNull();

    const approve = (payload: Record<string, unknown>) => fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: 'it_fr_freetext', ...payload }),
    });

    expect((await approve({ resident_id: 'it_dest_2', apartment: '999' })).status).toBe(400);
    expect((await approve({ resident_id: 'it_dest_2', resident_name: 'Outro Nome' })).status).toBe(400);
    expect((await approve({ resident_id: 'it_fr_prestador' })).status).toBe(400);
    expect((await approve({ resident_id: 'nao_existe' })).status).toBe(400);

    const still = await api('/api/table/facial_release_requests?select=status&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_fr_freetext' }])));
    expect(still.data[0].status).toBe('pending');
  });

  it('visitante é localizado pelo documento normalizado mesmo com mais de 1000 cadastros', async () => {
    const rows = [];
    const baseTime = new Date(Date.now() - 3600000).toISOString();
    for (let i = 0; i < 1000; i++) {
      rows.push({
        id: `it_bulk_v_${i}`,
        visitor_name: `Visitante Bulk ${i}`,
        visitor_document: `BULKDOC${String(i).padStart(4, '0')}`,
        visitor_type: 'visitor',
        apartment: '999',
        entry_time: baseTime,
        exit_time: baseTime,
      });
    }
    rows.push({
      id: 'it_bulk_alvo',
      visitor_name: 'Visitante Bulk Alvo',
      visitor_document: '555.666.777-88',
      visitor_type: 'visitor',
      apartment: '999',
      entry_time: baseTime,
      exit_time: baseTime,
    });
    const up = await api('/api/table/access_entries/upsert', {
      method: 'POST',
      body: JSON.stringify({ rows, onConflict: 'id' }),
    });
    expect(up.error).toBeNull();

    const res = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        registration: '55566677788',
        user_name: '999 - Visitante Bulk Alvo',
        portal_id: 1,
        device_id: 'cid-dec-1',
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).event).toBe(6);

    const requests = await api('/api/table/facial_release_requests?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'subject_key', op: 'eq', value: 'doc:55566677788' }])));
    expect(requests.error).toBeNull();
    expect(requests.data).toHaveLength(1);
    expect(requests.data[0].status).toBe('pending');
  });

  it('homônimos ambíguos de visitante e de morador são negados sem abrir o portão', async () => {
    const closedAt = new Date(Date.now() - 3600000).toISOString();
    for (const [i, doc] of ['HOMODOC1', 'HOMODOC2'].entries()) {
      await api('/api/table/access_entries', {
        method: 'POST',
        body: JSON.stringify({
          row: {
            id: `it_homo_v_${i}`,
            visitor_name: 'Homonimo Visitante',
            visitor_document: doc,
            visitor_type: 'visitor',
            apartment: '999',
            entry_time: closedAt,
            exit_time: closedAt,
          },
        }),
      });
    }
    const visitorScan = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        user_name: '902 - Homonimo Visitante',
        portal_id: 1,
        device_id: 'cid-dec-2',
      }),
    });
    expect((await visitorScan.json()).event).toBe(6);
    const homoRequests = await api('/api/table/facial_release_requests?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'visitor_name', op: 'eq', value: 'Homonimo Visitante' }])));
    expect(homoRequests.data).toHaveLength(0);

    for (const id of ['it_homo_r_1', 'it_homo_r_2']) {
      await api('/api/table/residents', {
        method: 'POST',
        body: JSON.stringify({ row: { id, name: 'Homonimo Morador', apartment: '905', person_type: 'morador' } }),
      });
    }
    const residentScan = await fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        user_name: '905 - Homonimo Morador',
        portal_id: 1,
        device_id: 'cid-dec-2',
      }),
    });
    expect((await residentScan.json()).event).toBe(6);
  });

  it('leitura duplicada de visitante é negada e a seguinte registra a saída', async () => {
    const nowIso = new Date().toISOString();
    const pre = await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dup_visitor',
          visitor_name: 'Visitante Duplicado',
          visitor_document: 'DUP-DOC-1',
          visitor_type: 'visitor',
          apartment: '902',
          entry_time: nowIso,
          exit_time: null,
        },
      }),
    });
    expect(pre.error).toBeNull();

    const scan = () => fetch(webhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 7,
        registration: 'DUP-DOC-1',
        user_name: '902 - Visitante Duplicado',
        portal_id: 1,
        device_id: 'cid-dec-2',
      }),
    });

    expect((await (await scan()).json()).event).toBe(6);
    const pending = await api('/api/table/facial_release_requests?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'subject_key', op: 'eq', value: 'doc:DUPDOC1' }])));
    expect(pending.data).toHaveLength(1);
    const requestId = pending.data[0].id;

    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_dup_dest', name: 'Morador Duplicado', apartment: '907', person_type: 'morador' } }),
    });
    const approve = await fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: requestId, resident_id: 'it_dup_dest' }),
    });
    expect(approve.status).toBe(200);

    // Mesma leitura em segundos: anti-duplicação nega e não vira saída.
    expect((await (await scan()).json()).event).toBe(6);
    const stillOpen = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_dup_visitor' }])));
    expect(stillOpen.data[0].exit_time).toBeNull();

    // Fora da janela: a leitura seguinte registra a saída.
    await api('/api/table/access_entries', {
      method: 'PATCH',
      body: JSON.stringify({
        set: {
          entry_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          entry_scan_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
        filters: [{ col: 'id', op: 'eq', value: 'it_dup_visitor' }],
      }),
    });
    expect((await (await scan()).json()).event).toBe(7);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const exited = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_dup_visitor' }])));
    expect(exited.data[0].exit_time).toBeTruthy();
  });

  it('API genérica valida identificadores, filtros e exige filtro em PATCH/DELETE', async () => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const badJson = await fetch(`${base}/api/table/residents?filters=${encodeURIComponent('{quebrado')}`, { headers });
    expect(badJson.status).toBe(400);
    const badCol = await fetch(`${base}/api/table/residents?filters=${encodeURIComponent(JSON.stringify([{ col: 'nao_existe', op: 'eq', value: 'x' }]))}`, { headers });
    expect(badCol.status).toBe(400);
    const badOr = await fetch(`${base}/api/table/residents?or=${encodeURIComponent('name.ilike.%x%,nao_existe.eq.1')}`, { headers });
    expect(badOr.status).toBe(400);
    const badSelect = await fetch(`${base}/api/table/residents?select=id,nao_existe`, { headers });
    expect(badSelect.status).toBe(400);
    const badOrder = await fetch(`${base}/api/table/residents?order=nao_existe`, { headers });
    expect(badOrder.status).toBe(400);

    const missingFilterPatch = await fetch(`${base}/api/table/residents`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ set: { phone: '000' } }),
    });
    expect(missingFilterPatch.status).toBe(400);
    const missingFilterDelete = await fetch(`${base}/api/table/residents`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ filters: [] }),
    });
    expect(missingFilterDelete.status).toBe(400);
    const invalidOpDelete = await fetch(`${base}/api/table/residents`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ filters: [{ col: 'id', op: 'drop', value: 'x' }] }),
    });
    expect(invalidOpDelete.status).toBe(400);

    const still = await api('/api/table/residents?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_res_001' }])));
    expect(still.data).toHaveLength(1);

    const badConflict = await fetch(`${base}/api/table/residents/upsert`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rows: [{ id: 'it_bad_conflict', name: 'X', apartment: '1' }], onConflict: 'id; DROP TABLE residents' }),
    });
    expect(badConflict.status).toBe(400);

    // Upsert é transacional: linha inválida no lote desfaz as anteriores.
    const badBatch = await fetch(`${base}/api/table/residents/upsert`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        rows: [
          { id: 'it_tx_rollback', name: 'Transacao', apartment: '701' },
          { name: 'Sem Id', apartment: '702' },
        ],
        onConflict: 'id',
      }),
    });
    expect(badBatch.status).toBe(400);
    const rolled = await api('/api/table/residents?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_tx_rollback' }])));
    expect(rolled.data).toHaveLength(0);
  });

  it('restauração de backup é transacional e ignora perfis/papéis órfãos', async () => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const bad = await fetch(`${base}/api/rpc/restore_backup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        args: {
          tables: [
            {
              table: 'residents',
              rows: [
                { id: 'it_restore_ok', name: 'Restaurado Transacao', apartment: '710' },
                { id: 'it_restore_conflict', name: 'Conflito CPF', apartment: '711', cpf: '12345678901' },
              ],
            },
            { table: 'profiles', rows: [{ id: 'usuario_inexistente', full_name: 'Fantasma' }] },
            { table: 'user_roles', rows: [{ id: 'role_fantasma', user_id: 'usuario_inexistente', role: 'admin' }] },
          ],
        },
      }),
    });
    expect(bad.status).toBe(400);
    const badBody = await bad.json();
    expect(badBody.error).toBeTruthy();
    expect(badBody.data.snapshot).toBeTruthy();
    expect(fs.existsSync(path.join(tmpDir, 'backups', badBody.data.snapshot))).toBe(true);

    const rolled = await api('/api/table/residents?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_restore_ok' }])));
    expect(rolled.data).toHaveLength(0);

    const ok = await fetch(`${base}/api/rpc/restore_backup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        args: {
          tables: [
            { table: 'profiles', rows: [{ id: 'usuario_fantasma_2', full_name: 'Fantasma 2' }] },
            { table: 'user_roles', rows: [{ id: 'role_fantasma_2', user_id: 'usuario_fantasma_2', role: 'admin' }] },
            { table: 'residents', rows: [{ id: 'it_restore_ok', name: 'Restaurado OK', apartment: '710' }] },
          ],
        },
      }),
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json();
    expect(okBody.error).toBeNull();
    expect(okBody.data.totalOk).toBe(1);
    expect(okBody.data.results.map((r: any) => r.table)).toEqual(['residents']);
    expect(okBody.data.snapshot).toBeTruthy();

    const persisted = await api('/api/table/residents?select=*&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'it_restore_ok' }])));
    expect(persisted.data).toHaveLength(1);
    expect(persisted.data[0].name).toBe('Restaurado OK');
    const orphanProfiles = await api('/api/table/profiles?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'usuario_fantasma_2' }])));
    expect(orphanProfiles.data).toHaveLength(0);
    const orphanRoles = await api('/api/table/user_roles?select=id&filters=' + encodeURIComponent(JSON.stringify([{ col: 'id', op: 'eq', value: 'role_fantasma_2' }])));
    expect(orphanRoles.data).toHaveLength(0);
  });

  it('dispositivo reativado não recebe comandos pendentes e comando novo é recusado enquanto inativo', async () => {
    const deviceId = 'cid-reactivate-1';
    const created = await api('/api/table/devices', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_dev_react',
          name: 'Leitor Reativacao',
          type: 'facial_recognition',
          location: 'Teste',
          status: 'online',
          ip_address: '127.0.0.11',
          serial_number: deviceId,
          is_active: true,
        },
      }),
    });
    expect(created.error).toBeNull();

    await api('/api/table/devices', {
      method: 'PATCH',
      body: JSON.stringify({ set: { is_active: false }, filters: [{ col: 'id', op: 'eq', value: 'it_dev_react' }] }),
    });
    const blocked = await fetch(`${base}/api/device-commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ device_id: deviceId, endpoint: 'load_objects', body: {} }),
    });
    expect(blocked.status).toBe(409);

    await api('/api/table/devices', {
      method: 'PATCH',
      body: JSON.stringify({ set: { is_active: true }, filters: [{ col: 'id', op: 'eq', value: 'it_dev_react' }] }),
    });
    const poll = await fetch(webhookUrl('', `deviceId=${deviceId}`));
    expect(poll.status).toBe(200);
    expect((await poll.text()).trim()).toBe('');
  });

  it('webhook genérico/LPR: placa de morador libera e aciona o relé HTTP com token', async () => {
    const resident = await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_plate_res', name: 'Morador Placa', apartment: '950', person_type: 'morador', vehicle_plate: 'ABC1D23' } }),
    });
    expect(resident.error).toBeNull();
    const device = await getDeviceBySerial('lpr-1');
    const before = relayHits.length;
    const res = await fetch(`${base}/api/device-events?deviceId=lpr-1&secret=${encodeURIComponent(device.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate: 'ABC-1D23', confidence: 95 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.allow).toBe(true);
    expect(body.action).toBe('open');
    expect(body.event).toBe('plate');
    expect(body.credential_type).toBe('plate');
    expect(body.relay_configured).toBe(true);
    expect(body.relay_triggered).toBe(true);
    // Relé configurado: o servidor aciona; o dispositivo não precisa abrir sozinho.
    expect(body.open_gate).toBe(false);
    expect(relayHits.length).toBe(before + 1);
    const hit = relayHits[relayHits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.url).toBe('/open');
    expect(hit.headers.authorization).toBe('Bearer relay-secret');
    expect(hit.body.channel).toBe('2');
    expect(hit.body.event).toBe('open_gate');
    expect(hit.body.plate).toBe('ABC1D23');
    expect(hit.body.device_id).toBe('lpr-1');
  });

  it('LPR nega placa ambígua, contrato vencido e placa não cadastrada sem acionar relé', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_plate_dup1', name: 'Duplicado Um', apartment: '953', vehicle_plate: 'XYZ9K88' } }),
    });
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_plate_dup2', name: 'Duplicado Dois', apartment: '954', vehicle_plate: 'XYZ9K88' } }),
    });
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_plate_exp',
          name: 'Contrato Vencido Placa',
          apartment: '955',
          vehicle_plate: 'QWE2A34',
          contract_end_date: '2020-01-01',
        },
      }),
    });
    const device = await getDeviceBySerial('lpr-1');
    const postPlate = (plate: string) => fetch(`${base}/api/device-events?deviceId=lpr-1&secret=${encodeURIComponent(device.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate }),
    });
    const before = relayHits.length;

    const ambiguous = await (await postPlate('XYZ9K88')).json();
    expect(ambiguous.allow).toBe(false);
    expect(ambiguous.reason).toContain('ambígua');

    const expired = await (await postPlate('QWE2A34')).json();
    expect(expired.allow).toBe(false);
    expect(expired.reason).toContain('Contrato vencido');

    const unknown = await (await postPlate('ZZZ9Z99')).json();
    expect(unknown.allow).toBe(false);
    expect(unknown.reason).toContain('não cadastrada');

    expect(relayHits.length).toBe(before);
  });

  it('LPR de visita pré-cadastrada gera pedido de liberação e a leitura seguinte registra a saída', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_plate_dest', name: 'Morador Destino Placa', apartment: '951', person_type: 'morador' } }),
    });
    const entryInsert = await api('/api/table/access_entries', {
      method: 'POST',
      body: JSON.stringify({
        row: {
          id: 'it_plate_visit',
          visitor_name: 'Visitante Placa',
          visitor_document: 'VISPLATE1',
          visitor_type: 'service_provider',
          vehicle_plate: 'VIS1A23',
          apartment: '951',
          entry_time: new Date().toISOString(),
          exit_time: null,
        },
      }),
    });
    expect(entryInsert.error).toBeNull();

    const device = await getDeviceBySerial('lpr-1');
    const postPlate = (plate: string) => fetch(`${base}/api/device-events?deviceId=lpr-1&secret=${encodeURIComponent(device.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate }),
    });

    const pending = await (await postPlate('VIS1A23')).json();
    expect(pending.allow).toBe(false);
    expect(pending.visitor_action).toBe('pending');
    expect(pending.release_request_id).toBeTruthy();
    expect(pending.plate).toBe('VIS1A23');

    const requests = await api('/api/table/facial_release_requests?select=*&filters=' + encodeURIComponent(JSON.stringify([
      { col: 'subject_key', op: 'eq', value: 'plate:VIS1A23' },
    ])));
    expect(requests.error).toBeNull();
    expect(requests.data).toHaveLength(1);
    const request = requests.data[0];
    expect(request.status).toBe('pending');
    expect(request.visitor_name).toBe('Visitante Placa');
    expect(request.visitor_document).toBe('VISPLATE1');
    expect(request.vehicle_plate).toBe('VIS1A23');

    const beforeApprove = relayHits.length;
    const approve = await fetch(`${base}/api/functions/facial-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', request_id: request.id, resident_id: 'it_plate_dest' }),
    });
    expect(approve.status).toBe(200);
    const approveBody = await approve.json();
    expect(approveBody.ok).toBe(true);
    expect(approveBody.remote_open).toBe(true);
    expect(relayHits.length).toBe(beforeApprove + 1);
    expect(relayHits[relayHits.length - 1].body.event_source).toBe('facial_release');

    const afterApprove = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([
      { col: 'id', op: 'eq', value: 'it_plate_visit' },
    ])));
    expect(afterApprove.data).toHaveLength(1);
    const entry = afterApprove.data[0];
    expect(entry.apartment).toBe('951');
    expect(entry.resident_id).toBe('it_plate_dest');
    expect(entry.entry_scan_at).toBeTruthy();
    expect(entry.exit_time).toBeNull();

    // Fora da janela anti-duplicação: a próxima leitura da placa é a saída.
    await api('/api/table/access_entries', {
      method: 'PATCH',
      body: JSON.stringify({
        set: {
          entry_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          entry_scan_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
        filters: [{ col: 'id', op: 'eq', value: 'it_plate_visit' }],
      }),
    });
    const exit = await (await postPlate('VIS1A23')).json();
    expect(exit.allow).toBe(true);
    expect(exit.visitor_action).toBe('exit');
    expect(exit.relay_triggered).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const exited = await api('/api/table/access_entries?select=*&filters=' + encodeURIComponent(JSON.stringify([
      { col: 'id', op: 'eq', value: 'it_plate_visit' },
    ])));
    expect(exited.data[0].exit_time).toBeTruthy();
  });

  it('webhook genérico reconhece face/biometria e aplica confiança mínima', async () => {
    await api('/api/table/residents', {
      method: 'POST',
      body: JSON.stringify({ row: { id: 'it_gen_face', name: 'Morador Generico', apartment: '952', person_type: 'morador' } }),
    });
    const device = await getDeviceBySerial('lpr-1');
    const post = (payload: Record<string, unknown>) => fetch(
      `${base}/api/device-events?deviceId=lpr-1&secret=${encodeURIComponent(device.webhook_token)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    );

    const face = await (await post({
      credential_type: 'face',
      user_id: hardwareIdFor('it_gen_face'),
      user_name: '952 - Morador Generico',
      confidence: 90,
    })).json();
    expect(face.allow).toBe(true);
    expect(face.relay_triggered).toBe(true);
    expect(face.resident_name).toBe('Morador Generico');

    const low = await (await post({
      credential_type: 'fingerprint',
      user_name: '952 - Morador Generico',
      confidence: 20,
    })).json();
    expect(low.allow).toBe(false);
    expect(low.reason).toContain('Confiança');

    const fingerprint = await (await post({
      credential_type: 'fingerprint',
      user_name: '952 - Morador Generico',
      confidence: 88,
    })).json();
    expect(fingerprint.allow).toBe(true);
    expect(fingerprint.credential_type).toBe('fingerprint');
  });

  it('tokens por dispositivo são isolados e protocolos não se misturam', async () => {
    const lprOne = await getDeviceBySerial('lpr-1');
    const lprTwo = await getDeviceBySerial('lpr-2');
    expect(lprOne.webhook_token).toBeTruthy();
    expect(lprTwo.webhook_token).toBeTruthy();
    expect(lprOne.webhook_token).not.toBe(lprTwo.webhook_token);

    // Token do dispositivo 1 não autoriza o dispositivo 2.
    const wrongToken = await fetch(`${base}/api/device-events?deviceId=lpr-2&secret=${encodeURIComponent(lprOne.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate: 'ABC1D23' }),
    });
    expect(wrongToken.status).toBe(401);

    // Dispositivo genérico não aceita o endpoint Control iD.
    const wrongEndpoint = await fetch(`${base}/api/controlid-webhook?deviceId=lpr-1&secret=${encodeURIComponent(lprOne.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 1, user_id: 1, portal_id: 1 }),
    });
    expect(wrongEndpoint.status).toBe(400);

    // Dispositivo Control iD não é processado pelo gateway genérico.
    const controlidOnGeneric = await fetch(`${base}/api/device-events?deviceId=cid-dec-1&secret=${WEBHOOK_SECRET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate: 'ABC1D23' }),
    });
    expect(controlidOnGeneric.status).toBe(400);

    // Comandos e configuração push Control iD são recusados em dispositivo genérico.
    const command = await fetch(`${base}/api/device-commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ device_id: 'lpr-1', endpoint: 'load_objects', body: {} }),
    });
    expect(command.status).toBe(400);

    const pushConfig = await fetch(`${base}/api/functions/controlid-webhook/push-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ device_id: 'lpr-1' }),
    });
    expect(pushConfig.status).toBe(400);

    // network-info expõe protocolo e token individual por dispositivo.
    const netInfo = await api('/api/network-info');
    expect(netInfo.error).toBeNull();
    const netLpr = netInfo.data.devices.find((d: any) => d.deviceId === 'lpr-1');
    expect(netLpr.protocol).toBe('generic_webhook');
    expect(netLpr.webhookToken).toBe(lprOne.webhook_token);
  });

  it('dispositivo genérico desativado nega eventos e não aciona o relé', async () => {
    const lprTwo = await getDeviceBySerial('lpr-2');
    await api('/api/table/devices', {
      method: 'PATCH',
      body: JSON.stringify({ set: { is_active: false }, filters: [{ col: 'id', op: 'eq', value: 'it_dev_lpr2' }] }),
    });
    const before = relayHits.length;
    const res = await fetch(`${base}/api/device-events?deviceId=lpr-2&secret=${encodeURIComponent(lprTwo.webhook_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate: 'ABC1D23' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.allow).toBe(false);
    expect(body.disabled).toBe(true);
    expect(body.action).toBe('deny');
    expect(body.relay_triggered).toBe(false);
    expect(relayHits.length).toBe(before);
  });
});

