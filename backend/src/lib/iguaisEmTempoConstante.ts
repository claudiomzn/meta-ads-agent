import crypto from 'node:crypto';

/**
 * Compara dois segredos sem vazar, pelo tempo de resposta, quantos caracteres
 * iniciais batem (o `!==` para no primeiro byte diferente). Falso se algum for
 * vazio/ausente ou se os tamanhos diferirem (timingSafeEqual exige o mesmo
 * tamanho; o tamanho de um segredo HMAC não é sigiloso).
 */
export function iguaisEmTempoConstante(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
