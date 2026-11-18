import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import authRoutes from '../routes/auth.routes.js';
import metaConnectionRoutes from '../routes/meta-connection.routes.js';
import mcpRoutes from '../routes/mcp.routes.js';

// Uma conta de anúncios, um dono: a segunda pessoa a pedir/ligar uma conta já
// ligada a outro cadastro leva 409 em todas as portas que gravam adAccountIds.

const { mockListTokenAdAccountIds } = vi.hoisted(() => ({
  mockListTokenAdAccountIds: vi.fn(),
}));

vi.mock('../lib/metaAdAccounts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/metaAdAccounts.js')>();
  return { ...actual, listTokenAdAccountIds: mockListTokenAdAccountIds };
});
vi.mock('../services/audit.service.js', () => ({ auditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/email.service.js', () => ({ sendMail: vi.fn().mockResolvedValue(undefined) }));

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/meta-connection', metaConnectionRoutes);
app.use('/api/mcp', mcpRoutes);

const emails = {
  dono: 'conta-dono@test.com',
  outro: 'conta-outro@test.com',
  founder: 'conta-founder@test.com',
};
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

async function registra(chave: keyof typeof emails) {
  const r = await request(app).post('/api/auth/register').send({
    name: chave, email: emails[chave], password: 'senha123',
  });
  tokens[chave] = r.body.token;
  ids[chave] = r.body.user.id;
}

beforeAll(async () => {
  process.env.META_PARTNER_BUSINESS_ID = '123456789012345';
  process.env.META_MCP_URL = 'https://mcp.exemplo.test/meta';
  process.env.FOUNDER_EMAILS = emails.founder;
  await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
  await registra('dono');
  await registra('outro');
  await registra('founder');
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  mockListTokenAdAccountIds.mockResolvedValue(new Set(['7001', '7002', '7003', '7004', '70055']));
  await prisma.metaConnectionRequest.deleteMany({ where: { userId: { in: Object.values(ids) } } });
  await prisma.mCPConnection.deleteMany({ where: { userId: { in: Object.values(ids) } } });
  await prisma.mCPConnection.create({
    data: {
      userId: ids.dono, metaAccessToken: 'x', connected: true,
      adAccountIds: JSON.stringify(['700100000']),
    },
  });
});

const auth = (k: string) => ({ Authorization: `Bearer ${tokens[k]}` });

describe('uma conta de anúncios, um dono', () => {
  it('POST /request recusa conta já conectada a outro usuário (com ou sem act_)', async () => {
    const r = await request(app).post('/api/meta-connection/request')
      .set(auth('outro')).send({ adAccountId: 'act_700100000' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/já está ligada a outro cadastro/);
  });

  it('compara item a item: id que é substring de outro não conflita', async () => {
    const r = await request(app).post('/api/meta-connection/request')
      .set(auth('outro')).send({ adAccountId: '70010' });
    expect(r.status).toBe(201);
  });

  it('POST /request recusa conta que tem pedido aberto de outro usuário', async () => {
    await prisma.metaConnectionRequest.create({
      data: { userId: ids.dono, adAccountId: '700200000', status: 'configuring' },
    });
    const r = await request(app).post('/api/meta-connection/request')
      .set(auth('outro')).send({ adAccountId: 'act_700200000' });
    expect(r.status).toBe(409);
  });

  it('PATCH /request/:id recusa trocar para conta de outro usuário', async () => {
    const mine = await prisma.metaConnectionRequest.create({
      data: { userId: ids.outro, adAccountId: '700300000', status: 'needs_adjustment' },
    });
    const r = await request(app).patch(`/api/meta-connection/request/${mine.id}`)
      .set(auth('outro')).send({ adAccountId: '700100000' });
    expect(r.status).toBe(409);
    const depois = await prisma.metaConnectionRequest.findUniqueOrThrow({ where: { id: mine.id } });
    expect(depois.adAccountId).toBe('700300000');
  });

  it('admin /complete recusa e não grava quando a conta já está em outro usuário', async () => {
    const pedido = await prisma.metaConnectionRequest.create({
      data: { userId: ids.outro, adAccountId: '700100000', status: 'pending' },
    });
    mockListTokenAdAccountIds.mockResolvedValue(new Set(['700100000']));
    const r = await request(app)
      .post(`/api/meta-connection/admin/requests/${pedido.id}/complete`)
      .set(auth('founder')).send({ accessToken: `EAA${'z'.repeat(40)}` });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/outro usuário/);
    expect(await prisma.mCPConnection.findUnique({ where: { userId: ids.outro } })).toBeNull();
    const depois = await prisma.metaConnectionRequest.findUniqueOrThrow({ where: { id: pedido.id } });
    expect(depois.status).toBe('pending');
  });

  it('POST /api/mcp/connect recusa conta de outro usuário', async () => {
    mockListTokenAdAccountIds.mockResolvedValue(new Set(['700100000']));
    const r = await request(app).post('/api/mcp/connect').set(auth('outro')).send({
      accessToken: 'EAA...', mcpProvider: 'pipeboard', adAccountIds: ['act_700100000'],
    });
    expect(r.status).toBe(409);
    expect(await prisma.mCPConnection.findUnique({ where: { userId: ids.outro } })).toBeNull();
  });

  it('o próprio dono continua podendo pedir/reconectar a sua conta', async () => {
    mockListTokenAdAccountIds.mockResolvedValue(new Set(['700100000']));
    const r = await request(app).post('/api/mcp/connect').set(auth('dono')).send({
      accessToken: 'EAA...', mcpProvider: 'pipeboard', adAccountIds: ['700100000'],
    });
    expect(r.status).toBe(200);
  });
});
