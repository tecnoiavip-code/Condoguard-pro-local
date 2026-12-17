import { describe, expect, it } from 'vitest';
import { getStreetFromApartment } from '../src/lib/condominium-map';

describe('mapa do condomínio', () => {
  it('identifica as cinco alamedas laterais', () => {
    expect(getStreetFromApartment('CARMEL 23')?.label).toBe('Alameda Carmel');
    expect(getStreetFromApartment('SALINAS 88')?.label).toBe('Alameda Salinas');
    expect(getStreetFromApartment('LONG BEACH 51B')?.label).toBe('Alameda Long Beach');
    expect(getStreetFromApartment('SAUSALITO 102')?.label).toBe('Alameda Sausalito');
    expect(getStreetFromApartment('SAN FRANCISCO 120')?.label).toBe('Alameda San Francisco');
  });

  it('aceita grafias antigas de San Francisco e Alameda Principal', () => {
    expect(getStreetFromApartment('SAN FRACISCO 89')?.label).toBe('Alameda San Francisco');
    expect(getStreetFromApartment('SAN FRANCISO 85B')?.label).toBe('Alameda San Francisco');
    expect(getStreetFromApartment('RUA PRINCIPAL 1')?.label).toBe('Alameda Principal');
  });

  it('retorna null quando a rua não está mapeada', () => {
    expect(getStreetFromApartment('ESCRITORIO')).toBeNull();
    expect(getStreetFromApartment('TANGARA 1250')).toBeNull();
    expect(getStreetFromApartment(null)).toBeNull();
  });
});
