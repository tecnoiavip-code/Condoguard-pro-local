import { describe, it, expect } from 'vitest';
import {
  buildBackupManifest,
  verifyBackupManifest,
  BACKUP_FORMAT_VERSION,
} from '../src/lib/backup-manifest';

describe('manifesto de backup', () => {
  it('gera e valida manifesto com contagem e checksum', async () => {
    const data = { residents: [{ id: 'r1', name: 'Maria' }], mails: [] };
    const manifest = await buildBackupManifest(data, { appVersion: '2.3.0', generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(manifest.schemaVersion).toBe(BACKUP_FORMAT_VERSION);
    expect(manifest.appVersion).toBe('2.3.0');
    expect(manifest.tables.residents.count).toBe(1);
    expect(manifest.tables.mails.count).toBe(0);

    const payload = { version: BACKUP_FORMAT_VERSION, manifest, data };
    const check = await verifyBackupManifest(payload);
    expect(check.ok).toBe(true);
    expect(check.hasManifest).toBe(true);
    expect(check.errors).toEqual([]);
  });

  it('recusa backup com conteúdo alterado (checksum divergente)', async () => {
    const data = { residents: [{ id: 'r1', name: 'Maria' }] };
    const manifest = await buildBackupManifest(data, { appVersion: '2.3.0' });
    const tampered = { version: BACKUP_FORMAT_VERSION, manifest, data: { residents: [{ id: 'r1', name: 'Joao' }] } };
    const check = await verifyBackupManifest(tampered);
    expect(check.ok).toBe(false);
    expect(check.errors.some(e => e.includes('checksum'))).toBe(true);
  });

  it('recusa backup com contagem divergente', async () => {
    const data = { residents: [{ id: 'r1', name: 'Maria' }] };
    const manifest = await buildBackupManifest(data, { appVersion: '2.3.0' });
    const tampered = { version: BACKUP_FORMAT_VERSION, manifest, data: { residents: [] } };
    const check = await verifyBackupManifest(tampered);
    expect(check.ok).toBe(false);
    expect(check.errors.some(e => e.includes('contagem'))).toBe(true);
  });

  it('recusa manifesto de versão de schema mais nova', async () => {
    const data = { residents: [] };
    const manifest = await buildBackupManifest(data, { appVersion: '9.0.0' });
    manifest.schemaVersion = BACKUP_FORMAT_VERSION + 1;
    const check = await verifyBackupManifest({ version: 99, manifest, data });
    expect(check.ok).toBe(false);
    expect(check.errors.some(e => e.includes('versão mais nova'))).toBe(true);
  });

  it('aceita backups antigos sem manifesto', async () => {
    const check = await verifyBackupManifest({ version: 3, data: { residents: [] } });
    expect(check.ok).toBe(true);
    expect(check.hasManifest).toBe(false);
  });
});
