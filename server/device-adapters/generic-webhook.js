// Adaptador genérico para qualquer equipamento/plataforma que envie eventos por
// HTTP (webhook) em JSON ou form-encoded: leitores faciais, biométricos,
// cartão/TAG e câmeras de reconhecimento de placas (LPR).
//
// Formato esperado (campos flexíveis, aceita aliases comuns):
//   credencial: { credential_type | type: 'face'|'fingerprint'|'card'|'tag',
//                 user_id, user_name|name, registration|document, card_value|tag,
//                 confidence, event }
//   placa:      { plate | license_plate | vehicle_plate | plate_number,
//                 event | type: 'plate'|'lpr'|'vehicle' }
//   heartbeat:  { event | type: 'heartbeat'|'keepalive'|'online'|'ping' }

import { normalizePlate, normalizeDocument } from '../access-engine.js';

const firstValue = (...values) => {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return '';
};

const lower = (value) => String(value ?? '').trim().toLowerCase();

export const protocol = 'generic_webhook';
export const label = 'Webhook HTTP genérico';
export const brand = 'generic';
export const capabilities = ['face', 'fingerprint', 'card', 'tag', 'plate', 'inline_decision', 'http_relay'];

function pickNested(payload, paths) {
  for (const path of paths) {
    let current = payload;
    let ok = true;
    for (const part of path.split('.')) {
      if (current && typeof current === 'object' && part in current) {
        current = current[part];
      } else {
        ok = false;
        break;
      }
    }
    if (ok && current !== undefined && current !== null && String(current).trim() !== '') return current;
  }
  return '';
}

export function extractDeviceId(payload) {
  return String(firstValue(
    payload?.device_id, payload?.deviceId, payload?.serial, payload?.device?.id, payload?.device?.serial,
    payload?.camera_id, payload?.cameraId,
  )).trim().slice(0, 100);
}

export function parseGenericEvent(payloads, query = {}, headers = {}) {
  // Alguns equipamentos embrulham o evento em { event: {...} } ou { data: {...} }.
  const payload = (payloads && typeof payloads === 'object' && !Array.isArray(payloads)) ? payloads : {};
  const nested = (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) ? payload.data : {};
  const nestedEvent = (payload.event && typeof payload.event === 'object' && !Array.isArray(payload.event)) ? payload.event : {};
  const eventObj = (payload.event && typeof payload.event === 'string') ? {} : payload.event;
  const sources = [payload, nested, nestedEvent, eventObj].filter((s) => s && typeof s === 'object');
  const pick = (paths) => {
    for (const source of sources) {
      const value = pickNested(source, paths);
      if (value !== '') return value;
    }
    return '';
  };

  const eventTypeRaw = lower(firstValue(
    typeof payload.event === 'string' ? payload.event : '',
    payload.type, payload.event_type, payload.eventType, payload.kind,
    nested.event, nested.type, nested.event_type,
    headers['x-event-type'],
  ));

  const plateRaw = firstValue(
    pick(['plate', 'plate_number', 'plateNumber', 'license_plate', 'licensePlate', 'vehicle_plate', 'vehiclePlate', 'lpr.plate', 'lpr.license_plate', 'result.plate', 'recognition.plate']),
    query.plate,
  );
  const plate = normalizePlate(plateRaw);
  const cardValueRaw = firstValue(
    pick(['card_value', 'cardValue', 'card', 'tag', 'tag_value', 'tagValue', 'credential_value', 'credential']),
  );
  const userIdRaw = pick(['user_id', 'userId', 'uid', 'person_id', 'personId']);
  const userNameRaw = pick(['user_name', 'userName', 'name', 'person_name', 'personName']);
  const registrationRaw = pick(['registration', 'document', 'documento', 'cpf', 'employee_no', 'employeeNo', 'id_number']);
  const confidenceRaw = pick(['confidence', 'score', 'similarity', 'match_score']);
  const credentialTypeRaw = lower(firstValue(
    pick(['credential_type', 'credentialType', 'auth_type', 'authType', 'modality']),
    (() => {
      if (['face', 'facial', 'facial_recognition', 'face_recognition'].includes(eventTypeRaw)) return 'face';
      if (['fingerprint', 'digital', 'biometric', 'biometria', 'finger'].includes(eventTypeRaw)) return 'fingerprint';
      if (['card', 'cartao', 'cartão', 'tag', 'vehicle_tag'].includes(eventTypeRaw)) return 'card';
      if (['plate', 'lpr', 'vehicle', 'veiculo', 'vehicle_plate', 'license_plate'].includes(eventTypeRaw)) return 'plate';
      return '';
    })(),
  ));

  const isHeartbeat = ['heartbeat', 'keepalive', 'online', 'ping', 'status'].includes(eventTypeRaw)
    || payload.heartbeat === true
    || payload.keepalive === true;

  const isPlate = credentialTypeRaw === 'plate'
    || ['plate', 'lpr', 'vehicle', 'veiculo', 'vehicle_plate', 'license_plate'].includes(eventTypeRaw)
    || (plate.length >= 4 && !cardValueRaw && !userIdRaw && !userNameRaw && !registrationRaw);

  let category = 'unknown';
  if (isHeartbeat) category = 'heartbeat';
  else if (isPlate) category = 'plate';
  else if (cardValueRaw || userIdRaw || userNameRaw || registrationRaw || confidenceRaw !== '' || credentialTypeRaw) category = 'credential';

  const parsedConfidence = confidenceRaw === '' ? NaN : Number(confidenceRaw);
  const userId = Number.parseInt(String(userIdRaw || '0'), 10) || 0;
  const eventNumber = /^\d+$/.test(eventTypeRaw) ? Number.parseInt(eventTypeRaw, 10) : null;

  return {
    category,
    eventType: eventTypeRaw || (category === 'plate' ? 'plate' : ''),
    plate,
    credentialType: credentialTypeRaw || (cardValueRaw ? 'card' : 'face'),
    userId,
    userName: String(userNameRaw || '').trim().slice(0, 200),
    registration: String(registrationRaw || '').trim().slice(0, 100),
    documentNormalized: normalizeDocument(registrationRaw),
    cardValue: String(cardValueRaw ?? '').trim().slice(0, 100),
    confidence: Number.isFinite(parsedConfidence) ? parsedConfidence : null,
    eventNumber,
    raw: payload,
  };
}

export function buildEnginePayload(parsed) {
  const credentialType = lower(parsed.credentialType);
  const isCard = credentialType === 'card' || credentialType === 'tag' || credentialType === 'vehicle_tag' || (!!parsed.cardValue && !parsed.userId && !parsed.userName);
  return {
    // event 7 = identificação positiva aceita pelo equipamento; event 1 = leitura
    // genérica. Sem identificação positiva e sem cartão o motor trata como não
    // identificado (não deixa o servidor "adivinhar" por nome).
    event: parsed.eventNumber ?? (isCard || parsed.userId > 0 ? 1 : 7),
    user_id: parsed.userId,
    user_name: parsed.userName,
    name: parsed.userName,
    registration: parsed.registration,
    card_value: isCard ? parsed.cardValue : '',
    confidence: parsed.confidence,
    credential_type: credentialType || (isCard ? 'card' : 'face'),
  };
}

export const adapter = {
  protocol,
  label,
  brand,
  capabilities,
  inlineDecisionResponse: true,
  parseEvent: ({ payload }) => parseGenericEvent(payload),
  extractDeviceId,
  normalizeEvent: parseGenericEvent,
  buildEnginePayload,
};

export default adapter;
