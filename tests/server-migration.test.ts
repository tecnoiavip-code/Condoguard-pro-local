// @vitest-environment node
// Regressao: banco de versoes anteriores nao tem visitor_document_norm; o
// servidor deve subir, adicionar a coluna e so entao criar o indice.
import { describe, it, expect } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');

function runSqliteScript(dbPath: string, script: string): string {
  const code = [
    "const { DatabaseSync } = require('node:sqlite');",
    `const db = new DatabaseSync(${JSON.stringify(dbPath)});`,
    script,
    'db.close();',
  ].join('\n');
  const res = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`sqlite script failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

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

async function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status >= 200) return;
    } catch {
      /* still starting */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Servidor de teste nao subiu a tempo');
}

function killServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill(); } catch { resolve(); }
  });
}

describe('migracao de banco legado', () => {
  it('sobe com banco antigo sem visitor_document_norm e cria coluna e indice', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-'));
    const dbPath = path.join(tmpDir, 'portalguard.db');
    runSqliteScript(dbPath, `
      db.exec(\`
        CREATE TABLE access_entries (
          id TEXT PRIMARY KEY,
          apartment TEXT NOT NULL,
          auto_recognized INTEGER,
          badge_number TEXT,
          company TEXT,
          entry_time TEXT,
          entry_scan_at TEXT,
          exit_time TEXT,
          notes TEXT,
          photo_url TEXT,
          purpose TEXT,
          registered_by TEXT,
          resident_id TEXT,
          resident_name TEXT,
          vehicle_color TEXT,
          vehicle_model TEXT,
          vehicle_plate TEXT,
          visitor_document TEXT NOT NULL,
          visitor_name TEXT NOT NULL,
          visitor_type TEXT,
          provider_resident_id TEXT
        );
        CREATE TABLE devices (
          id TEXT PRIMARY KEY,
          created_at TEXT,
          ip_address TEXT,
          last_sync TEXT,
          location TEXT NOT NULL,
          name TEXT NOT NULL,
          serial_number TEXT,
          status TEXT,
          type TEXT
        );
        INSERT INTO devices (id, name, type, location, status, ip_address, serial_number)
        VALUES ('legacy-dev', 'Leitor Legado', 'facial_recognition', 'Portaria', 'online', '192.168.0.9', 'LEG-1');
      \`);
    `);

    const port = await getFreePort();
    const httpsPort = await getFreePort();
    const server = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        PORT: String(port),
        PORTALGUARD_HTTPS_PORT: String(httpsPort),
        PGDATA_DIR: tmpDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    server.stdout?.on('data', (d) => { logs += d; });
    server.stderr?.on('data', (d) => { logs += d; });

    try {
      try {
        await waitForServer(`http://127.0.0.1:${port}/api/table/residents`);
      } catch (err: any) {
        throw new Error(`${err?.message || err}\n${logs}`);
      }
      const res = await fetch(`http://127.0.0.1:${port}/api/table/residents`);
      expect(res.status).toBe(401);
      expect(server.exitCode).toBeNull();
    } finally {
      await killServer(server);
      await new Promise((r) => setTimeout(r, 250));
      try {
        const cols = runSqliteScript(dbPath, "console.log(JSON.stringify(db.prepare('PRAGMA table_info(access_entries)').all().map(c => c.name)));");
        expect(JSON.parse(cols)).toContain('visitor_document_norm');
        const idx = runSqliteScript(
          dbPath,
          "console.log(JSON.stringify(db.prepare(\"SELECT name FROM sqlite_master WHERE type='index' AND name='idx_access_entries_visitor_doc_norm'\").get() || null));",
        );
        expect(JSON.parse(idx)).toBeTruthy();

        // Migração multi-marca: dispositivo legado vira Control iD PUSH com
        // token individual gerado, marca preenchida e colunas de relé/capacidades.
        const deviceCols = runSqliteScript(
          dbPath,
          "console.log(JSON.stringify(db.prepare('PRAGMA table_info(devices)').all().map(c => c.name)));",
        );
        const deviceColumnNames = JSON.parse(deviceCols) as string[];
        for (const col of ['protocol', 'brand', 'webhook_token', 'gate_config', 'capabilities']) {
          expect(deviceColumnNames).toContain(col);
        }
        const legacyDevice = JSON.parse(runSqliteScript(
          dbPath,
          "console.log(JSON.stringify(db.prepare(\"SELECT protocol, brand, webhook_token FROM devices WHERE id = 'legacy-dev'\").get()));",
        ));
        expect(legacyDevice.protocol).toBe('controlid_push');
        expect(legacyDevice.brand).toBe('controlid');
        expect(legacyDevice.webhook_token).toBeTruthy();
        expect(String(legacyDevice.webhook_token).length).toBeGreaterThanOrEqual(24);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }, 30000);
});
