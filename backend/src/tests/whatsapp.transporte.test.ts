import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import 'express-async-errors'; // como no index.ts: erro async vai ao handler
import request from 'supertest';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import authRoutes from '../routes/auth.routes.js';
import whatsappRoutes from '../routes/whatsapp.routes.js';
import { instanceName } from '../services/whatsapp/evolution.manager.js';

// P1-3 (instância de outro cliente) e P2-9 (SSRF no Evolution self-hosted):
// o cliente não escolhe livremente nem a instância nem o endereço.

vi.mock('../services/email.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
  resetPasswordEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
  welcomeEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
}));
vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn(async (host: string) => [
      { address: host === 'evolution.publica.test' ? '8.8.8.8' : '127.0.0.1', family: 4 },
    ]),
  },
}));

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/whatsapp', whatsappRoutes);
// Espelha o handler global do index.ts (status do erro + mensagem).
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status((err as { status?: number }).status ?? 500).json({ error: err.message });
});

let token = '';
let userId = '';
const EMAIL = 'wa-transporte@test.com';

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  const r = await request(app).post('/api/auth/register')
    .send({ name: 'WA Transp', email: EMAIL, password: 'senha123' });
  token = r.body.token;
  userId = r.body.user.id;
});
afterAll(async () => {
  await prisma.whatsappConfig.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.$disconnect();
});

function salva(businessId: string, transportConfig: Record<string, unknown>) {
  return request(app).post('/api/whatsapp/config').set('Authorization', `Bearer ${token}`)
    .send({ businessId, businessName: 'N', product: 'P', questions: ['Nome?'], transport: 'evolution', transportConfig });
}
const gravado = (businessId: string) =>
  prisma.whatsappConfig.findUnique({ where: { userId_businessId: { userId, businessId } } });

describe('instância do WhatsApp gerenciado', () => {
  it('recusa instância de outro cliente (400) e não grava', async () => {
    const r = await salva('inst-a', { instance: 'adsgenius_outroUser' });
    expect(r.status).toBe(400);
    expect(await gravado('inst-a')).toBeNull();
  });

  it('aceita a instância do próprio usuário/negócio', async () => {
    const r = await salva('inst-b', { instance: instanceName(userId, 'inst-b') });
    expect(r.status).toBe(200);
    expect((await gravado('inst-b'))?.transport).toBe('evolution');
  });
});

describe('Evolution self-hosted (SSRF)', () => {
  const cfg = (baseUrl: string) => ({ baseUrl, apiKey: 'k', instance: 'i' });

  it('recusa http://127.0.0.1', async () => {
    const r = await salva('ssrf-a', cfg('http://127.0.0.1'));
    expect(r.status).toBe(400);
    expect(await gravado('ssrf-a')).toBeNull();
  });

  it('recusa https://localhost (resolve para endereço interno)', async () => {
    const r = await salva('ssrf-b', cfg('https://localhost'));
    expect(r.status).toBe(400);
    expect(await gravado('ssrf-b')).toBeNull();
  });

  it('aceita https com host público', async () => {
    const r = await salva('ssrf-c', cfg('https://evolution.publica.test'));
    expect(r.status).toBe(200);
  });
});
