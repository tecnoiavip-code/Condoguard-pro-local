// Acionamento de portão/relé independente de marca.
// - Control iD: enfileira comando PUSH (execute_actions) para o aparelho.
// - Demais protocolos: relé HTTP configurável por dispositivo (`gate_config`).

import { getDeviceProtocol, parseGateConfig, deviceQueueKey } from './device-registry.js';
import { buildControlidRelayCommand } from './device-adapters/controlid.js';

export function buildOpenCommandForDevice(deviceRow, options = {}) {
  if (!deviceRow) return null;
  if (getDeviceProtocol(deviceRow) === 'controlid_push') {
    return buildControlidRelayCommand(deviceRow, options);
  }
  return null;
}

export function isHttpRelayConfigured(deviceRow) {
  const gate = parseGateConfig(deviceRow);
  return typeof gate.relay_url === 'string' && gate.relay_url.trim().length > 0;
}

export async function triggerHttpRelay(deviceRow, payload = {}) {
  const gate = parseGateConfig(deviceRow);
  const relayUrl = String(gate.relay_url || '').trim();
  if (!relayUrl) return { configured: false, triggered: false };

  let url;
  try {
    url = new URL(relayUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocolo inválido');
  } catch {
    return { configured: true, triggered: false, error: 'relay_url inválida (use http:// ou https://)' };
  }

  const method = String(gate.relay_method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
  const channel = gate.relay_channel !== undefined && gate.relay_channel !== null ? String(gate.relay_channel) : '';
  const body = {
    device_id: deviceQueueKey(deviceRow) || deviceRow.id || null,
    device_name: deviceRow.name || null,
    event: 'open_gate',
    channel,
    ...payload,
    timestamp: new Date().toISOString(),
  };
  const headers = { Accept: 'application/json' };
  if (gate.relay_token) headers.Authorization = `Bearer ${gate.relay_token}`;

  try {
    let resp;
    if (method === 'GET') {
      url.searchParams.set('event', 'open_gate');
      if (body.device_id) url.searchParams.set('device_id', String(body.device_id));
      if (channel) url.searchParams.set('channel', channel);
      if (payload.reason) url.searchParams.set('reason', String(payload.reason));
      if (payload.plate) url.searchParams.set('plate', String(payload.plate));
      resp = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(5000) });
    } else {
      headers['Content-Type'] = 'application/json';
      resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    }
    return {
      configured: true,
      triggered: resp.ok,
      status: resp.status,
      ...(resp.ok ? {} : { error: `relé respondeu HTTP ${resp.status}` }),
    };
  } catch (err) {
    return {
      configured: true,
      triggered: false,
      error: err instanceof Error ? err.message : 'falha ao acionar o relé',
    };
  }
}
