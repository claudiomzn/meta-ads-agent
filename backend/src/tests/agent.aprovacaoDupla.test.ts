import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import authRoutes from '../routes/auth.routes.js';
import agentRoutes from '../routes/agent.routes.js';

// Dois cliques em "aprovar" ao mesmo tempo: a proposta executa UMA vez só.

const { executeProposal, barreira } = vi.hoisted(() => ({
  executeProposal: vi.fn(),
  barreira: { ativa: false, chegaram: 0, libera: () => {}, promessa: Promise.resolve() } as {
    ativa: boolean; chegaram: number; libera: () => void; promessa: Promise<void>;
  },
}));

// Prisma real, só com a leitura da proposta atrás de uma barreira quando
// `barreira.ativa` (duas leituras antes de qualquer gravação).
vi.mock('../lib/prisma.js', async () => {
  const { PrismaClient } = await vi.importActual<typeof import('@prisma/client')>('@prisma/client');
  const real = new PrismaClient();
  const agentProposal = new Proxy(real.agentProposal, {
    get(alvo, chave, receptor) {
      if (chave !== 'findFirst') return Reflect.get(alvo, chave, receptor);
      return async (args: never) => {
        const v = await alvo.findFirst(args);
        if (barreira.ativa) {
          barreira.chegaram += 1;
          if (barreira.chegaram >= 2) barreira.libera();
          await barreira.promessa;
        }
        return v;
      };
    },
  });
  return { default: new Proxy(real, { get: (t, k, r) => (k === 'agentProposal' ? agentProposal : Reflect.get(t, k, r)) }) };
});
vi.mock('../services/agentProposals.service.js', () => ({ executeProposal }));
vi.mock('../services/audit.service.js', () => ({ auditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/email.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
  resetPasswordEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
  welcomeEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
}));

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/agent', agentRoutes);

const EMAIL = 'agent-dupla@test.com';
let token = '';
let userId = '';

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  const r = await request(app).post('/api/auth/register').send({ name: 'Agente Teste', email: EMAIL, password: 'senha123' });
  token = r.body.token;
  userId = r.body.user.id;
});
afterAll(async () => {
  await prisma.agentProposal.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.$disconnect();
});
beforeEach(() => {
  executeProposal.mockReset();
  // Lento de propósito: a segunda chamada chega enquanto a primeira executa.
  executeProposal.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 150));
    return 'ok';
  });
});

describe('POST /agent/proposals/:id/decide — aprovação dupla', () => {
  it('duas aprovações concorrentes executam a proposta uma vez só', async () => {
    const p = await prisma.agentProposal.create({
      data: { userId, type: 'scale_budget', title: 't', description: 'd', payload: '{}' },
    });
    // Força o pior caso: as duas requisições leem a proposta como `pending`
    // ANTES de qualquer uma gravar (barreira no findFirst, ver o mock de
    // lib/prisma). Sem isso a segunda costuma chegar depois do update da
    // primeira e o teste passaria também com o código antigo.
    barreira.ativa = true;
    barreira.chegaram = 0;
    barreira.promessa = new Promise<void>((r) => { barreira.libera = r; });
    const decide = () => request(app).post(`/api/agent/proposals/${p.id}/decide`)
      .set('Authorization', `Bearer ${token}`).send({ decision: 'approve' });
    const [a, b] = await Promise.all([decide(), decide()]);
    barreira.ativa = false;
    expect(executeProposal).toHaveBeenCalledTimes(1);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await prisma.agentProposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('executed');
  });
});
