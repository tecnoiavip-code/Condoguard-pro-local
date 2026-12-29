// Adaptador Control iD (protocolo PUSH: o equipamento faz polling de comandos e
// envia eventos de identificação imediatos). Mantém o comportamento existente.

import { parseGateConfig } from '../device-registry.js';

const sanitizeString = (val, maxLength = 255) => {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  return String(val).trim().substring(0, maxLength);
};

export const protocol = 'controlid_push';
export const label = 'Control iD Push';
export const brand = 'controlid';
export const capabilities = ['face', 'fingerprint', 'card', 'tag', 'inline_decision', 'push_queue', 'config_push', 'frame_capture'];

export function detectEventType(urlPath, payload) {
  const path = String(urlPath).toLowerCase();

  if (path.includes('/push-config')) return 'push_config';
  if (path.includes('/send-config')) return 'send_config';

  if (path.includes('/push/result') || path.endsWith('/result')) return 'push_result';
  if (path.includes('device_is_alive.fcgi') || path.includes('/device_is_alive')) return 'device_is_alive';
  if (path.includes('identification_event.fcgi') || path.includes('new_user_identified.fcgi')) return 'identification_event';
  if (path.includes('session_is_valid.fcgi')) return 'session_is_valid';

  if ((path.includes('/push') || path.endsWith('/controlid-webhook')) && payload?.access_logs !== undefined) {
    return 'device_is_alive';
  }

  if (payload && typeof payload === 'object') {
    const hasEvent = payload.event !== undefined;
    const hasUserId = payload.user_id !== undefined;
    const hasUserName = payload.user_name !== undefined || payload.name !== undefined;
    const hasPortal = payload.portal_id !== undefined;
    if (hasEvent && (hasUserId || hasUserName || hasPortal)) {
      return 'identification_event';
    }
  }

  if (path.endsWith('/push') || (path.includes('/push') && !path.includes('.fcgi'))) {
    return 'push_request';
  }

  if (path.endsWith('/controlid-webhook') || path.endsWith('/controlid-webhook/')) {
    return 'push_request';
  }

  if (path.includes('/dao')) return 'dao';
  if (path.includes('/operation_mode')) return 'operation_mode';
  if (path.includes('/door')) return 'door';
  if (path.includes('/catra_event')) return 'catra_event';
  if (path.includes('/access_photo')) return 'access_photo';

  if (payload?.object_changes) return 'dao';
  if (payload?.access_logs !== undefined) return 'device_is_alive';
  if (payload?.operation_mode) return 'operation_mode';
  if (payload?.door) return 'door';
  if (payload?.access_photo) return 'access_photo';
  if (payload?.event) return 'catra_event';

  return 'unknown';
}

export function extractDeviceId(urlPath, query, payload, req) {
  if (payload?.device_id) return sanitizeString(payload.device_id, 100);
  if (payload?.deviceId) return sanitizeString(payload.deviceId, 100);
  if (payload?.serial) return sanitizeString(payload.serial, 100);

  const qDeviceId = query.deviceId || query.device_id;
  if (qDeviceId) return sanitizeString(qDeviceId, 100);

  const hDeviceId = req.headers['x-device-id'];
  if (hDeviceId) return sanitizeString(hDeviceId, 100);

  return '';
}

// Monta o comando de acionamento do relé para um dispositivo Control iD.
// A configuração por dispositivo (`gate_config`) tem prioridade sobre as
// variáveis de ambiente históricas, mantendo os padrões atuais:
//   CONTROLID_RELAY_ACTION=sec_box (padrão) / door
//   sec_box id=65793 (instalação iDFace) / door=<portal_id>
export function buildControlidRelayCommand(deviceRow, { portalId = 1, reason = 1 } = {}) {
  const gate = parseGateConfig(deviceRow);
  const envAction = process.env.CONTROLID_RELAY_ACTION;
  const requestedAction = String(gate.relay_action || envAction || 'sec_box').toLowerCase();
  const relayAction = requestedAction === 'door' ? 'door' : 'sec_box';
  const secBoxId = String(gate.sec_box_id || process.env.CONTROLID_SEC_BOX_ID || '65793').replace(/[^0-9A-Za-z_.:-]/g, '') || '65793';
  const portal = Number.parseInt(String(gate.door_id ?? portalId ?? 1), 10);
  const resolvedPortal = Number.isFinite(portal) && portal > 0 ? portal : 1;
  const resolvedReason = Number.parseInt(String(reason ?? 1), 10) || 1;

  return {
    verb: 'POST',
    endpoint: 'execute_actions.fcgi',
    body: {
      actions: [{
        action: relayAction,
        parameters: relayAction === 'door'
          ? `door=${resolvedPortal}`
          : `id=${secBoxId}, reason=${resolvedReason}`,
      }],
    },
    contentType: 'application/json',
  };
}

export function buildIdentificationActions(deviceRow, { portalId = 1 } = {}) {
  return buildControlidRelayCommand(deviceRow, { portalId, reason: 1 }).body.actions;
}

export const adapter = {
  protocol,
  label,
  brand,
  capabilities,
  inlineDecisionResponse: true,
  parseEvent: ({ path, payload }) => detectEventType(path, payload),
  extractDeviceId,
  buildOpenCommand: buildControlidRelayCommand,
  buildIdentificationActions,
};

export default adapter;
