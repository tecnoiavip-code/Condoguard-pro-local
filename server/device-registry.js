// Helpers de registro de dispositivos compartilhados entre adaptadores e gateway.

export const DEFAULT_DEVICE_PROTOCOL = 'controlid_push';

export function getDeviceProtocol(row) {
  const value = String(row?.protocol || '').trim();
  return value || DEFAULT_DEVICE_PROTOCOL;
}

export function isDeviceRowActive(row) {
  return !!row && !(row.is_active === 0 || row.is_active === '0' || row.is_active === false);
}

export function deviceQueueKey(row) {
  return row?.serial_number || row?.ip_address || row?.id || null;
}

export function findDeviceRow(db, identifier) {
  if (!identifier) return null;
  try {
    return db.prepare('SELECT * FROM devices WHERE id = ? OR serial_number = ? OR ip_address = ? LIMIT 1')
      .get(identifier, identifier, identifier) || null;
  } catch {
    return null;
  }
}

export function parseGateConfig(row) {
  let raw = row?.gate_config;
  if (typeof raw === 'string' && raw.trim()) {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

export function safeSecretEqual(provided, expected) {
  // Import tardio evita dependência circular com o módulo de webhook.
  const a = Buffer.from(String(provided ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
