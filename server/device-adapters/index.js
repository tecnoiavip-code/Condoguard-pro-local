// Registro de adaptadores de dispositivo. Cada protocolo traduz o payload da
// marca/protocolo para o evento normalizado do motor de acesso e sabe acionar
// o portão quando aplicável.

import controlidAdapter, { protocol as controlidProtocol } from './controlid.js';
import genericAdapter, { protocol as genericProtocol } from './generic-webhook.js';
import { DEFAULT_DEVICE_PROTOCOL, getDeviceProtocol } from '../device-registry.js';

const ADAPTERS = new Map([
  [controlidProtocol, controlidAdapter],
  [genericProtocol, genericAdapter],
]);

export const DEVICE_PROTOCOLS = [...ADAPTERS.values()].map((adapter) => ({
  id: adapter.protocol,
  label: adapter.label,
  brand: adapter.brand,
  capabilities: adapter.capabilities,
}));

export function getDeviceAdapter(protocolOrRow) {
  const protocol = typeof protocolOrRow === 'string'
    ? (protocolOrRow || DEFAULT_DEVICE_PROTOCOL)
    : getDeviceProtocol(protocolOrRow);
  return ADAPTERS.get(protocol) || null;
}

export function isKnownProtocol(protocol) {
  return ADAPTERS.has(String(protocol || ''));
}

export { DEFAULT_DEVICE_PROTOCOL, getDeviceProtocol };
