export interface CondominiumStreet {
  id: string;
  label: string;
  /** Posição do alfinete no mapa, em porcentagem da largura/altura da imagem. */
  pin: { x: number; y: number };
}

/**
 * Ruas laterais do condomínio, na ordem em que saem da Alameda Principal.
 * As posições correspondem à imagem public/mapa-condominio.png.
 */
export const CONDOMINIUM_STREETS: CondominiumStreet[] = [
  { id: 'carmel', label: 'Alameda Carmel', pin: { x: 17, y: 11 } },
  { id: 'salinas', label: 'Alameda Salinas', pin: { x: 38, y: 27.5 } },
  { id: 'long-beach', label: 'Alameda Long Beach', pin: { x: 39, y: 49 } },
  { id: 'sausalito', label: 'Alameda Sausalito', pin: { x: 64, y: 65 } },
  { id: 'san-francisco', label: 'Alameda San Francisco', pin: { x: 62, y: 90.5 } },
];

export const MAIN_STREET: CondominiumStreet = {
  id: 'principal',
  label: 'Alameda Principal',
  pin: { x: 60, y: 23 },
};

export const GATE_PIN = { x: 37.8, y: 5 };

export const CONDOMINIUM_MAP_IMAGE = '/mapa-condominio.png';

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Descobre a alameda a partir do apartamento do morador.
 * Aceita as grafias usadas no banco (inclusive "SAN FRACISCO"/"SAN FRANCISO").
 */
export function getStreetFromApartment(apartment?: string | null): CondominiumStreet | null {
  if (!apartment) return null;
  const value = normalize(apartment);

  if (value.includes('CARMEL')) return CONDOMINIUM_STREETS[0];
  if (value.includes('SALINAS')) return CONDOMINIUM_STREETS[1];
  if (value.includes('LONG BEACH') || value.includes('LONGBEACH')) return CONDOMINIUM_STREETS[2];
  if (value.includes('SAUSALITO')) return CONDOMINIUM_STREETS[3];
  if (value.includes('SAN FRAC') || value.includes('SAN FRANC') || value.includes('FRANCISCO')) {
    return CONDOMINIUM_STREETS[4];
  }
  if (value.includes('PRINCIPAL')) return MAIN_STREET;

  return null;
}

export function getStreetLabel(apartment?: string | null): string | null {
  return getStreetFromApartment(apartment)?.label ?? null;
}
