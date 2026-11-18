import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import authRoutes from '../routes/auth.routes.js';

// P2-6: o SSO só vincula por e-mail com e-mail CONFIRMADO no Supabase e conta
// ainda sem vínculo; nunca sobrescreve o supabaseUserId de outra pessoa.

vi.mock('../services/plan.service.js', () => ({
  getSubscriptionAccess: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('../services/email.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
  resetPasswordEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
  welcomeEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
}));

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);

const emails = ['sso-a@test.com', 'sso-b@test.com', 'sso-c@test.com', 'sso-d@test.com'];
const limpa = () => prisma.user.deleteMany({ where: { email: { in: emails } } });

function supabaseResponde(user: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(user), { status: 200 })));
}
const sso = () => request(app).post('/api/auth/sso').send({ access_token: 'token-de-teste-123' });

beforeAll(() => {
  process.env.SUPABASE_URL = 'https://supabase.exemplo.test';
  process.env.SUPABASE_ANON_KEY = 'anon';
});
beforeEach(limpa);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await limpa(); await prisma.$disconnect(); });

const criaAntiga = (email: string, supabaseUserId: string | null = null) =>
  prisma.user.create({ data: { email, password: 'x', name: 'Antiga', supabaseUserId } });

describe('SSO — vínculo por e-mail', () => {
  it('vincula conta antiga sem vínculo quando o e-mail está confirmado', async () => {
    const antiga = await criaAntiga('sso-a@test.com');
    supabaseResponde({ id: 'sup-a', email: 'sso-a@test.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    const r = await sso();
    expect(r.status).toBe(200);
    expect(r.body.user.id).toBe(antiga.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: antiga.id } })).supabaseUserId).toBe('sup-a');
  });

  it('e-mail NÃO confirmado: 409 e a conta antiga fica intacta', async () => {
    const antiga = await criaAntiga('sso-b@test.com');
    supabaseResponde({ id: 'sup-b', email: 'sso-b@test.com', email_confirmed_at: null });
    const r = await sso();
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('Não foi possível vincular esta conta automaticamente. Fale com o suporte.');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: antiga.id } })).supabaseUserId).toBeNull();
  });

  it('conta já vinculada a OUTRO supabaseUserId: 409 e o vínculo não é sobrescrito', async () => {
    const antiga = await criaAntiga('sso-c@test.com', 'sup-dono-original');
    supabaseResponde({ id: 'sup-intruso', email: 'sso-c@test.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    const r = await sso();
    expect(r.status).toBe(409);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: antiga.id } })).supabaseUserId).toBe('sup-dono-original');
    expect(await prisma.user.count({ where: { email: 'sso-c@test.com' } })).toBe(1);
  });

  it('sem nenhuma conta, cria uma nova (como sempre)', async () => {
    supabaseResponde({ id: 'sup-d', email: 'sso-d@test.com', email_confirmed_at: null });
    const r = await sso();
    expect(r.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'sso-d@test.com' } })).supabaseUserId).toBe('sup-d');
  });
});
