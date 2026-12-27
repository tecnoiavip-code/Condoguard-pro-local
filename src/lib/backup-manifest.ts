// Manifesto de backup: versao do formato, versao do app e checksum por tabela.
// Permite detectar backups truncados, editados ou gerados por versao incompativel.

export const BACKUP_FORMAT_VERSION = 4;

export interface BackupTableSummary {
  count: number;
  sha256: string | null;
}

export interface BackupManifest {
  schemaVersion: number;
  appVersion: string;
  generatedAt: string;
  tables: Record<string, BackupTableSummary>;
}

export async function sha256Hex(input: string): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof TextEncoder === 'undefined') return null;
    const bytes = new TextEncoder().encode(input);
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export async function buildBackupManifest(
  data: Record<string, any[]>,
  options: { appVersion: string; generatedAt?: string },
): Promise<BackupManifest> {
  const tables: Record<string, BackupTableSummary> = {};
  for (const [table, rows] of Object.entries(data)) {
    const list = Array.isArray(rows) ? rows : [];
    tables[table] = {
      count: list.length,
      sha256: await sha256Hex(JSON.stringify(list)),
    };
  }
  return {
    schemaVersion: BACKUP_FORMAT_VERSION,
    appVersion: options.appVersion,
    generatedAt: options.generatedAt || new Date().toISOString(),
    tables,
  };
}

export interface ManifestVerification {
  ok: boolean;
  errors: string[];
  hasManifest: boolean;
}

export async function verifyBackupManifest(payload: any): Promise<ManifestVerification> {
  const manifest = payload?.manifest;
  if (!manifest || typeof manifest !== 'object' || !manifest.tables || typeof manifest.tables !== 'object') {
    return { ok: true, errors: [], hasManifest: false };
  }
  const errors: string[] = [];
  if (manifest.schemaVersion !== undefined && Number(manifest.schemaVersion) > BACKUP_FORMAT_VERSION) {
    errors.push(`Backup gerado por versão mais nova (schema ${manifest.schemaVersion}); atualize o PortalGuard antes de restaurar.`);
  }
  const data = payload?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    errors.push('Backup possui manifesto, mas não contém os dados esperados.');
    return { ok: false, errors, hasManifest: true };
  }
  for (const [table, summary] of Object.entries(manifest.tables as Record<string, BackupTableSummary>)) {
    const rows = Array.isArray((data as Record<string, any>)[table]) ? (data as Record<string, any>)[table] : [];
    if (summary?.count !== undefined && rows.length !== Number(summary.count)) {
      errors.push(`Tabela ${table}: contagem divergente (${rows.length} != ${summary.count}).`);
      continue;
    }
    if (summary?.sha256) {
      const actual = await sha256Hex(JSON.stringify(rows));
      if (!actual || actual !== summary.sha256) {
        errors.push(`Tabela ${table}: checksum divergente (arquivo alterado ou corrompido).`);
      }
    }
  }
  return { ok: errors.length === 0, errors, hasManifest: true };
}
