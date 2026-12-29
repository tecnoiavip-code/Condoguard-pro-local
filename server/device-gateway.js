// Gateway único de eventos HTTP para dispositivos multi-marca (protocolo
// `generic_webhook`). Autentica o dispositivo (token individual ou segredo
// global), normaliza o evento pelo adaptador, decide no motor do PortalGuard e
// aciona o relé configurado. O servidor é sempre a autoridade da liberação.

import {
  findDeviceRow, isDeviceRowActive, safeSecretEqual, deviceQueueKey, getDeviceProtocol,
} from './device-registry.js';
import { getWebhookSecret } from './controlid-webhook.js';
import genericAdapter, {
  parseGenericEvent as normalizeGenericEvent,
  buildEnginePayload as buildGenericEnginePayload,
} from './device-adapters/generic-webhook.js';

const sanitizeString = (val, maxLength = 255) => {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  return String(val).trim().substring(0, maxLength);
};

function parseFormEncoded(raw) {
  const params = new URLSearchParams(raw);
  const entries = Array.from(params.entries()).filter(([key]) => key && key.trim().length > 0);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.map(([key, value]) => [sanitizeString(key, 100), sanitizeString(value, 500)]));
}

function parseRawBody(raw) {
  const text = raw || '';
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { /* tenta form-encoded */ }
  const form = parseFormEncoded(text);
  if (form) return form;
  return {};
}

export function registerDeviceGateway(app, ctx) {
  const { db, now, genId, notifyRealtime, engine, triggerHttpRelay } = ctx;

  // Captura o corpo bruto antes do express.json (o dispositivo pode mandar JSON
  // ou form-encoded; o gateway precisa do texto original).
  app.use('/api/device-events', (req, res, next) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      req.rawBody = Buffer.concat(chunks).toString('utf8');
      req._body = true;
      next();
    });
    req.on('error', () => { /* socket abortado */ });
  });

  const lastStatusWrite = new Map();
  const STATUS_WRITE_INTERVAL_MS = 60000;
  const rateLimitMap = new Map();
  const RATE_LIMIT_WINDOW_MS = 60000;
  const MAX_REQUESTS_PER_WINDOW = 600;

  function withinRateLimit(key) {
    const nowMs = Date.now();
    const entry = rateLimitMap.get(key);
    if (!entry || nowMs > entry.resetTime) {
      rateLimitMap.set(key, { count: 1, resetTime: nowMs + RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (entry.count >= MAX_REQUESTS_PER_WINDOW) return false;
    entry.count++;
    return true;
  }

  function markDeviceOnline(deviceRow) {
    const id = deviceRow.id;
    const nowMs = Date.now();
    const lastWrite = lastStatusWrite.get(id) || 0;
    if (nowMs - lastWrite < STATUS_WRITE_INTERVAL_MS) return;
    lastStatusWrite.set(id, nowMs);
    try {
      db.prepare("UPDATE devices SET last_sync = ?, status = 'online' WHERE id = ? AND is_active = 1").run(now(), id);
      const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
      if (updated) notifyRealtime('devices', 'UPDATE', updated);
    } catch (e) {
      console.error('Error updating generic device status:', e);
    }
  }

  function insertDeviceLog(deviceId, eventType, payload, processed = false) {
    try {
      const id = genId();
      db.prepare('INSERT INTO controlid_logs (id, device_id, event_type, payload, processed, received_at) VALUES (?,?,?,?,?,?)')
        .run(id, deviceId || 'unknown', eventType, JSON.stringify(payload), processed ? 1 : 0, now());
      const row = db.prepare('SELECT * FROM controlid_logs WHERE id = ?').get(id);
      notifyRealtime('controlid_logs', 'INSERT', { ...row, payload, processed: !!row.processed });
    } catch (e) {
      console.error('Error saving generic device log:', e);
    }
  }

  function respondDeniedDisabled(res, deviceRow) {
    res.status(200).json({
      ok: true,
      allow: false,
      action: 'deny',
      open_gate: false,
      relay_configured: false,
      relay_triggered: false,
      disabled: true,
      reason: 'Dispositivo desativado no PortalGuard: funções do motor suspensas.',
      device_id: deviceQueueKey(deviceRow) || deviceRow.id,
    });
  }

  async function handler(req, res) {
    if (req.method === 'OPTIONS') {
      res.set({ 'Cache-Control': 'no-store' }).status(200).end();
      return;
    }
    if (req.method !== 'POST' && req.method !== 'GET') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    try {
      const query = req.query || {};
      let payload;
      if (req.method === 'GET') {
        payload = { ...query };
      } else {
        payload = parseRawBody(req.rawBody);
      }

      // ===== Autenticação: token individual do dispositivo ou segredo global =====
      const providedSecret = query.secret || query.token
        || req.headers['x-webhook-secret'] || req.headers['x-device-secret'] || req.headers['x-api-key'];
      if (!providedSecret) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const identifierCandidates = [
        genericAdapter.extractDeviceId(payload),
        query.deviceId, query.device_id,
        req.headers['x-device-id'],
      ].map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);

      let deviceRow = null;
      for (const candidate of identifierCandidates) {
        const row = findDeviceRow(db, candidate);
        if (!row) {
          res.status(403).json({ error: 'Unknown device' });
          return;
        }
        if (deviceRow && deviceRow.id !== row.id) {
          res.status(403).json({ error: 'Device mismatch' });
          return;
        }
        deviceRow = row;
      }
      if (!deviceRow) {
        res.status(403).json({ error: 'Unknown device' });
        return;
      }

      const globalSecretOk = safeSecretEqual(providedSecret, getWebhookSecret());
      const deviceTokenOk = deviceRow.webhook_token ? safeSecretEqual(providedSecret, deviceRow.webhook_token) : false;
      if (!globalSecretOk && !deviceTokenOk) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (getDeviceProtocol(deviceRow) !== 'generic_webhook') {
        res.status(400).json({
          error: 'Dispositivo não usa o protocolo generic_webhook',
          hint: 'Para Control iD use /api/controlid-webhook.',
        });
        return;
      }

      const canonicalDeviceId = deviceQueueKey(deviceRow) || deviceRow.id;
      if (!withinRateLimit(deviceRow.id)) {
        res.status(429).json({ error: 'Too many requests' });
        return;
      }

      // Dispositivo desativado: nega tudo e nunca aciona relé.
      if (!isDeviceRowActive(deviceRow)) {
        respondDeniedDisabled(res, deviceRow);
        return;
      }

      markDeviceOnline(deviceRow);

      const parsed = normalizeGenericEvent(payload, query, req.headers);

      if (parsed.category === 'heartbeat') {
        res.status(200).json({ ok: true, event: 'heartbeat', allow: false, open_gate: false });
        return;
      }

      if (parsed.category === 'unknown') {
        insertDeviceLog(canonicalDeviceId, 'generic_event', { raw: payload, ignored: true }, true);
        res.status(200).json({
          ok: true,
          ignored: true,
          allow: false,
          action: 'deny',
          open_gate: false,
          reason: 'Evento sem credencial reconhecida',
        });
        return;
      }

      let decision;
      let confidenceDenied = false;
      const minConfidence = Number(process.env.PORTALGUARD_DEVICE_MIN_CONFIDENCE || 0);

      if (parsed.category === 'plate') {
        decision = await engine.evaluatePlateAccess(parsed.plate, { deviceId: canonicalDeviceId });
      } else {
        if (minConfidence > 0 && Number.isFinite(parsed.confidence) && parsed.confidence < minConfidence) {
          confidenceDenied = true;
          decision = {
            allow: false,
            source: 'db',
            reason: `Confiança ${parsed.confidence} abaixo do mínimo ${minConfidence}`,
            not_identified: true,
          };
        } else {
          decision = await engine.evaluateAccess(buildGenericEnginePayload(parsed));
        }

        // Visitante reconhecido pelo documento/nome: regra de uso único.
        if (!decision.allow && decision.visitor_subject) {
          const visitorDecision = engine.decideVisitorAccess(canonicalDeviceId, decision.visitor_subject);
          if (visitorDecision) decision = visitorDecision;
        }
      }

      const allow = decision.allow === true;
      let relay = { configured: false, triggered: false };
      if (allow) {
        relay = await triggerHttpRelay(deviceRow, {
          event_source: 'access',
          credential_type: parsed.category === 'plate' ? 'plate' : (parsed.credentialType || 'credential'),
          plate: parsed.plate || null,
          resident_name: decision.resident_name || decision.resident || null,
          reason: decision.reason || '',
        });
      }
      const relayConfigured = relay.configured === true;
      const relayTriggered = relay.triggered === true;
      // Sem relé configurado, o próprio dispositivo deve acionar o portão ao
      // receber allow=true. Com relé configurado, o servidor já o acionou.
      const openGate = allow && !relayConfigured;

      try {
        insertDeviceLog(
          canonicalDeviceId,
          parsed.category === 'plate' ? 'plate_event' : 'identification_event',
          {
            protocol: 'generic_webhook',
            parsed: {
              category: parsed.category,
              credential_type: parsed.credentialType,
              plate: parsed.plate || null,
              user_id: parsed.userId || null,
              user_name: parsed.userName || null,
              confidence: parsed.confidence,
            },
            decision,
            confidence_denied: confidenceDenied || undefined,
            relay: { configured: relayConfigured, triggered: relayTriggered, status: relay.status || null, error: relay.error || null },
            raw: payload,
          },
          false,
        );
      } catch { /* log não deve bloquear a resposta */ }

      if (allow) {
        if (decision.resident_id) {
          try { engine.recordCollaboratorAccess(decision.resident_id); } catch { /* ignore */ }
        }
        if (decision.visitor_action === 'exit' && decision.visitor_entry_id) {
          try { engine.closeVisitorEntry(decision.visitor_entry_id); } catch { /* ignore */ }
        }
      }

      const response = {
        ok: true,
        event: parsed.category === 'plate' ? 'plate' : 'credential',
        allow,
        action: allow ? 'open' : 'deny',
        open_gate: openGate,
        relay_configured: relayConfigured,
        relay_triggered: relayTriggered,
        reason: decision.reason || '',
        credential_type: parsed.category === 'plate' ? 'plate' : parsed.credentialType,
        resident_name: decision.resident_name || decision.resident || null,
        visitor_action: decision.visitor_action || null,
      };
      if (parsed.plate) response.plate = parsed.plate;
      if (decision.release_request_id) response.release_request_id = decision.release_request_id;
      if (decision.visitor_entry_id) response.visitor_entry_id = decision.visitor_entry_id;
      if (relay.error) response.relay_error = relay.error;

      res.status(200).json(response);
    } catch (error) {
      console.error('Error processing generic device event:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  }

  app.all('/api/device-events', handler);
  app.all('/api/device-events/*', handler);

  return {
    invalidateCaches: () => {
      lastStatusWrite.clear();
      rateLimitMap.clear();
    },
  };
}
