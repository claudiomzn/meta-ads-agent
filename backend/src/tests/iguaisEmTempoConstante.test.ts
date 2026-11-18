import { describe, expect, it } from 'vitest';
import { iguaisEmTempoConstante } from '../lib/iguaisEmTempoConstante.js';

describe('iguaisEmTempoConstante', () => {
  it('iguais -> true', () => expect(iguaisEmTempoConstante('abc123', 'abc123')).toBe(true));
  it('diferentes do mesmo tamanho -> false', () => expect(iguaisEmTempoConstante('abc123', 'abc124')).toBe(false));
  it('tamanhos diferentes -> false (sem lançar)', () => expect(iguaisEmTempoConstante('abc', 'abcd')).toBe(false));
  it('vazio ou ausente nunca é igual, nem a outro vazio', () => {
    expect(iguaisEmTempoConstante('', '')).toBe(false);
    expect(iguaisEmTempoConstante(undefined, undefined)).toBe(false);
    expect(iguaisEmTempoConstante('x', undefined)).toBe(false);
    expect(iguaisEmTempoConstante(['abc'], 'abc')).toBe(false);
  });
});
