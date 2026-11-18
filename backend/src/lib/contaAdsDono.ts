import prisma from './prisma.js';
import { normalizeAdAccountId } from './metaAdAccounts.js';

export const MSG_CONTA_DE_OUTRO =
  'Esta conta de anúncios já está ligada a outro cadastro do AdsGenius. Fale com o suporte.';

const ABERTOS = ['pending', 'configuring', 'needs_adjustment'];

function idsDoJson(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((i): i is string => typeof i === 'string').map(normalizeAdAccountId)
      : [];
  } catch {
    return [];
  }
}

/**
 * Uma conta de anúncios, um dono. Sem isto, qualquer cliente podia pedir a
 * conta de outro: o pedido assistido é concluído pelo admin com um token que
 * alcança a conta, e o segundo dono passaria a ler/gerir a campanha do
 * primeiro. A comparação é item a item (o JSON é string; `contains` casaria
 * substring de outro id) e sem o prefixo `act_`.
 */
export async function contaJaPertenceAOutro(adAccountId: string, userId: string): Promise<boolean> {
  const alvo = normalizeAdAccountId(adAccountId);
  const conexoes = await prisma.mCPConnection.findMany({
    where: { connected: true, userId: { not: userId }, adAccountIds: { contains: alvo } },
    select: { adAccountIds: true },
  });
  if (conexoes.some((c) => idsDoJson(c.adAccountIds).includes(alvo))) return true;

  const pedidos = await prisma.metaConnectionRequest.findMany({
    where: { userId: { not: userId }, status: { in: ABERTOS } },
    select: { adAccountId: true },
  });
  return pedidos.some((p) => normalizeAdAccountId(p.adAccountId) === alvo);
}
