import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import authRoutes from '../routes/auth.routes.js';
import whatsappRoutes from '../routes/whatsapp.routes.js';

// E-mail: nunca envia de verdade (usado tanto pelo welcome do /register
// quanto pelo aviso de recarga do bot).
vi.mock('../services/email.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
  resetPasswordEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
  welcomeEmail: vi.fn().mockReturnValue({ html: '', text: '' }),
}));

// Asaas: simula o gateway de cobrança sem rede — cada chamada de
// createOverageCharge devolve um paymentId único (contador), permitindo
// distinguir cobranças concorrentes nos testes de corrida.
let asaasChargeCounter = 0;
const mockEnsureAsaasCustomer = vi.fn().mockResolvedValue('cus_fake');
const mockCreateOverageCharge = vi.fn().mockImplementation(async () => {
  asaasChargeCounter += 1;
  return { asaasPaymentId: `pay_fake_${asaasChargeCounter}`, invoiceUrl: `https://asaas.test/${asaasChargeCounter}` };
});
vi.mock('../services/asaas.service.js', () => ({
  asaasConfigured: () => true,
  ensureAsaasCustomer: (...args: unknown[]) => mockEnsureAsaasCustomer(...args),
  createOverageCharge: (...args: unknown[]) => mockCreateOverageCharge(...args),
}));

vi.mock('../services/capi.service.js', () => ({
  CapiService: vi.fn().mockImplementation(() => ({
    sendLead: vi.fn().mockResolvedValue({ ok: true }),
  })),
}));

// DNS: o self-hosted agora é validado contra SSRF (resolve o host e recusa IP
// privado). Sem rede no teste, o host do caso "self-hosted COMPLETO" resolve
// para um IP público fixo; qualquer outro, para loopback.
vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn(async (host: string) => [
      { address: host === 'minha-evolution.com' ? '8.8.8.8' : '127.0.0.1', family: 4 },
    ]),
  },
}));

// ─── Setup ────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient();

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/whatsapp', whatsappRoutes);

let token: string;
let userId: string;

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: 'wa@test.com' } });
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'WA Test', email: 'wa@test.com', password: 'senha123' });
  token = res.body.token;
  userId = res.body.user.id;
});

afterAll(async () => {
  await prisma.whatsappConversation.deleteMany({ where: { userId } });
  await prisma.whatsappCharge.deleteMany({ where: { userId } });
  await prisma.whatsappConfig.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { email: 'wa@test.com' } });
  await prisma.$disconnect();
});

beforeEach(() => {
  mockEnsureAsaasCustomer.mockClear();
  mockCreateOverageCharge.mockClear();
});

// upsertConfig() só expõe os campos "de persona" da rota POST /config —
// dailyFreeConversations não é setável pelo cliente ali (é regra fixa do
// produto). Para os testes que precisam derrubar a franquia rapidamente,
// aplicamos um PATCH direto via Prisma depois de criar a config pela rota
// (assim a rota em si também fica exercitada).
async function upsertConfig(
  businessId: string,
  overrides: Record<string, unknown> = {},
  directPatch: Record<string, unknown> = {},
) {
  const res = await request(app)
    .post('/api/whatsapp/config')
    .set('Authorization', `Bearer ${token}`)
    .send({
      businessName: `Negócio ${businessId}`,
      product: 'Produto Teste',
      enabled: true,
      businessId,
      // Sem roteiro nem perguntas o bot fica mudo (15/10/2026: não há mais modo
      // IA para onde cair). Pergunta sem campo: avança sem chamar IA nenhuma.
      questions: ['Qual o seu nome?'],
      ...overrides,
    });
  if (Object.keys(directPatch).length) {
    await prisma.whatsappConfig.update({
      where: { userId_businessId: { userId, businessId } },
      data: directPatch,
    });
  }
  return res;
}

// ─── Testes ───────────────────────────────────────────────────────────────────

describe('Config por negócio', () => {
  it('cria configs independentes para negócios diferentes da mesma conta', async () => {
    const a = await upsertConfig('biz-a', { businessName: 'Negócio A' });
    const b = await upsertConfig('biz-b', { businessName: 'Negócio B' });

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.businessId).toBe('biz-a');
    expect(b.body.businessId).toBe('biz-b');
    expect(a.body.id).not.toBe(b.body.id);
  });

  it('config sem businessId cai no negócio "default" (retrocompatibilidade)', async () => {
    const res = await request(app)
      .post('/api/whatsapp/config')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessName: 'Legado', product: 'Produto', enabled: true });

    expect(res.status).toBe(200);
    expect(res.body.businessId).toBe('default');

    const getRes = await request(app)
      .get('/api/whatsapp/config')
      .set('Authorization', `Bearer ${token}`);
    expect(getRes.body.businessId).toBe('default');
  });

  it('GET /businesses lista todos os negócios da conta', async () => {
    const res = await request(app)
      .get('/api/whatsapp/businesses')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const ids = res.body.map((b: { businessId: string }) => b.businessId);
    expect(ids).toEqual(expect.arrayContaining(['default', 'biz-a', 'biz-b']));
  });
});

describe('Franquia diária por negócio', () => {
  it('a franquia é contada por negócio, não globalmente pela conta', async () => {
    await upsertConfig('franq-a', {}, { dailyFreeConversations: 1 });
    await upsertConfig('franq-b', {}, { dailyFreeConversations: 1 });

    // Negócio A: 2 conversas novas — a 1ª cabe na franquia, a 2ª estoura.
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'franq-a', from: '+551190000001', text: 'oi' });
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'franq-a', from: '+551190000002', text: 'oi' });

    const convsA = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'franq-a' },
      orderBy: { createdAt: 'asc' },
    });
    expect(convsA).toHaveLength(2);
    expect(convsA[0].billable).toBe(false); // 1ª — dentro da franquia
    expect(convsA[1].billable).toBe(true); // 2ª — estourou a franquia de 1

    // Negócio B: franquia própria, ainda intacta mesmo com A já estourada.
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'franq-b', from: '+551190000003', text: 'oi' });

    const convsB = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'franq-b' },
    });
    expect(convsB).toHaveLength(1);
    expect(convsB[0].billable).toBe(false); // franquia de B não foi afetada por A
  });
});

// Real ao vivo (18/09/2026, conta Tabelasamel): a mesma mensagem de handoff
// chegou 4x seguidas pro mesmo lead. Causa: duas mensagens do MESMO número
// quase juntas processavam em paralelo — cada uma lia a MESMA conversa antes
// de qualquer escrever de volta, cada uma decidia sozinha e mandava resposta.
// withLeadLock serializa por (userId, businessId, leadPhone); estes testes
// travam que a corrida não volta.
describe('Corrida no MESMO lead: mensagens concorrentes são serializadas', () => {
  it('duas mensagens quase juntas do MESMO lead não se perdem (sem lock, uma sobrescrevia a outra)', async () => {
    await upsertConfig('lock-a', {});

    await Promise.all([
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'lock-a', from: '+551190003001', text: 'oi' }),
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'lock-a', from: '+551190003001', text: 'quero saber mais' }),
    ]);

    // Sem serialização: as duas leriam history=[] e cada uma escreveria só o
    // PRÓPRIO turno — a última a salvar vence, e o outro turno some. Com o
    // lock, a 2ª só começa depois que a 1ª já salvou: UMA conversa só, com os
    // 2 turnos do usuário + as 2 respostas do bot, todos preservados.
    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'lock-a', leadPhone: '+551190003001' },
    });
    expect(convs).toHaveLength(1);
    const history = convs[0].history as unknown as { role: string; text: string }[];
    expect(history.filter((h) => h.role === 'user')).toHaveLength(2);
    expect(history.filter((h) => h.role === 'assistant')).toHaveLength(2);
  });

  it('a 2ª chamada vê o turno da 1ª já salvo — nenhuma decide sozinha com estado velho', async () => {
    await upsertConfig('lock-b', {});

    await Promise.all([
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'lock-b', from: '+551190003002', text: 'primeira' }),
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'lock-b', from: '+551190003002', text: 'segunda' }),
    ]);

    // Sem lock, as duas leriam a conversa vazia e mandariam, cada uma, a
    // apresentação + 1ª pergunta. Serializadas, a 2ª já vê a 1ª respondida e
    // segue para a pergunta seguinte: as respostas do bot NÃO se repetem.
    const conv = await prisma.whatsappConversation.findUnique({
      where: { userId_businessId_leadPhone: { userId, businessId: 'lock-b', leadPhone: '+551190003002' } },
    });
    const history = (conv?.history ?? []) as unknown as { role: string; text: string }[];
    const doBot = history.filter((h) => h.role === 'assistant').map((h) => h.text);
    expect(doBot.length).toBeGreaterThan(1);
    expect(new Set(doBot).size).toBe(doBot.length);
    expect(conv?.scriptStep).toBe(1);
  });
});

describe('Cobrança de recarga: corrida por negócio', () => {
  it('duas mensagens concorrentes no MESMO negócio geram só 1 cobrança PENDING', async () => {
    await upsertConfig('race-a', { billingCpfCnpj: '12345678900' }, { dailyFreeConversations: 0 });

    // Duas conversas NOVAS e concorrentes no mesmo negócio — ambas sem saldo
    // pré-pago, ambas tentam abrir uma cobrança de recarga ao mesmo tempo.
    await Promise.all([
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'race-a', from: '+551190001001', text: 'oi' }),
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'race-a', from: '+551190001002', text: 'oi' }),
    ]);

    const pending = await prisma.whatsappCharge.findMany({
      where: { userId, businessId: 'race-a', status: 'PENDING' },
    });
    expect(pending).toHaveLength(1);
    expect(pending[0].pendingKey).toBe(`${userId}:race-a`);
  });

  it('negócios diferentes da mesma conta não bloqueiam a cobrança um do outro', async () => {
    await upsertConfig('race-b', { billingCpfCnpj: '12345678900' }, { dailyFreeConversations: 0 });
    await upsertConfig('race-c', { billingCpfCnpj: '12345678900' }, { dailyFreeConversations: 0 });

    // Concorrentes, mas em negócios DIFERENTES — cada um deve conseguir abrir
    // a própria cobrança PENDING (pendingKey distinto por negócio).
    await Promise.all([
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'race-b', from: '+551190002001', text: 'oi' }),
      request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'race-c', from: '+551190002002', text: 'oi' }),
    ]);

    const [pendingB, pendingC] = await Promise.all([
      prisma.whatsappCharge.findMany({ where: { userId, businessId: 'race-b', status: 'PENDING' } }),
      prisma.whatsappCharge.findMany({ where: { userId, businessId: 'race-c', status: 'PENDING' } }),
    ]);
    expect(pendingB).toHaveLength(1);
    expect(pendingC).toHaveLength(1);
    expect(pendingB[0].pendingKey).not.toBe(pendingC[0].pendingKey);
  });

  it('creditPaidRecharge credita o saldo do negócio certo (não vaza pra outro negócio da conta)', async () => {
    await upsertConfig('credit-a', { billingCpfCnpj: '12345678900' }, { dailyFreeConversations: 0 });
    await upsertConfig('credit-b', { billingCpfCnpj: '12345678900' }, { dailyFreeConversations: 0 });

    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'credit-a', from: '+551190003001', text: 'oi' });

    const charge = await prisma.whatsappCharge.findFirstOrThrow({
      where: { userId, businessId: 'credit-a', status: 'PENDING' },
    });

    const { creditPaidRecharge } = await import('../services/whatsapp/whatsapp.service.js');
    await creditPaidRecharge(charge.asaasPaymentId);

    const [configA, configB] = await Promise.all([
      prisma.whatsappConfig.findUniqueOrThrow({ where: { userId_businessId: { userId, businessId: 'credit-a' } } }),
      prisma.whatsappConfig.findUniqueOrThrow({ where: { userId_businessId: { userId, businessId: 'credit-b' } } }),
    ]);
    expect(configA.prepaidMessagesRemaining).toBe(charge.messagesGranted);
    expect(configB.prepaidMessagesRemaining).toBe(0); // negócio B não foi tocado
  });
});

describe('Mesmo lead falando com dois negócios da mesma conta', () => {
  it('cria conversas independentes (mesmo leadPhone, businessId diferente)', async () => {
    await upsertConfig('multi-x', {});
    await upsertConfig('multi-y', {});

    const phone = '+551190009999';
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'multi-x', from: phone, text: 'quero saber mais' });
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'multi-y', from: phone, text: 'quero saber mais' });

    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, leadPhone: phone },
      orderBy: { businessId: 'asc' },
    });
    expect(convs).toHaveLength(2);
    expect(convs.map((c) => c.businessId)).toEqual(['multi-x', 'multi-y']);
    // Conversas isoladas: cada uma tem seu próprio id e histórico independente.
    expect(convs[0].id).not.toBe(convs[1].id);
    expect((convs[0].history as unknown[]).length).toBe(2); // user + assistant
    expect((convs[1].history as unknown[]).length).toBe(2);
  });
});

describe('Palavra-gatilho por negócio', () => {
  it('1ª mensagem SEM o gatilho: nada é criado (nem conversa, nem franquia, nem IA)', async () => {
    await upsertConfig('trig-a', { triggerKeyword: 'Cotação' });

    const res = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-a', from: '+551190007001', text: 'oi, tudo bem?' });

    expect(res.body).toEqual({ skipped: 'bot desligado ou sem config' }); // handleInbound retornou null
    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'trig-a' },
    });
    expect(convs).toHaveLength(0); // nenhuma conversa criada
  });

  it('1ª mensagem COM o gatilho em variação de caixa/acento cria a conversa e responde', async () => {
    // Config "Cotação" (com acento e maiúscula) casa com "cotacao" cru na msg.
    const res = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-a', from: '+551190007002', text: 'quero uma cotacao' });

    expect(res.body.reply).toBeDefined();
    const conv = await prisma.whatsappConversation.findUnique({
      where: { userId_businessId_leadPhone: { userId, businessId: 'trig-a', leadPhone: '+551190007002' } },
    });
    expect(conv).not.toBeNull();
  });

  it('conversa JÁ existente responde normal mesmo sem o gatilho na mensagem', async () => {
    // A conversa de +551190007002 nasceu no teste anterior (com gatilho);
    // a 2ª mensagem não precisa repetir o gatilho.
    const res = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-a', from: '+551190007002', text: 'pode me falar mais?' });

    expect(res.body.reply).toBeDefined();
  });

  // Sem gatilho, só abre conversa quem nasceu de anúncio (06/10/2026). O
  // simulador faz o papel de lead de anúncio; o webhook de verdade, com
  // mensagem comum, é barrado — ver whatsapp.primeiroAtendimento.test.ts.
  it('sem triggerKeyword configurado, o simulador (lead de anúncio) cria a conversa', async () => {
    await upsertConfig('trig-b', {}); // sem gatilho

    const res = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-b', from: '+551190007003', text: 'oi' });

    expect(res.body.reply).toBeDefined();
    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'trig-b' },
    });
    expect(convs).toHaveLength(1);
  });

  it('vários gatilhos separados por vírgula: casa com QUALQUER um deles', async () => {
    await upsertConfig('trig-multi', { triggerKeyword: 'vi o anúncio, quero uma cotação , promoção samel' });

    // Nenhum dos 3 gatilhos presente: ignorado.
    const semGatilho = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-multi', from: '+551190007201', text: 'oi, tudo bem?' });
    expect(semGatilho.body).toEqual({ skipped: 'bot desligado ou sem config' });

    // Casa com o 2º gatilho da lista.
    const comSegundo = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-multi', from: '+551190007202', text: 'Quero uma COTAÇÃO, por favor' });
    expect(comSegundo.body.reply).toBeDefined();

    // Casa com o 3º gatilho (espaço extra ao redor da vírgula não sobra no termo).
    const comTerceiro = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-multi', from: '+551190007203', text: 'vi a promocao samel no instagram' });
    expect(comTerceiro.body.reply).toBeDefined();

    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'trig-multi' },
    });
    expect(convs).toHaveLength(2); // só as 2 que casaram
  });

  it('a franquia diária não é consumida por mensagens barradas pelo gatilho', async () => {
    await upsertConfig('trig-c', { triggerKeyword: 'orçamento' }, { dailyFreeConversations: 1 });

    // 3 mensagens sem gatilho — nenhuma pode consumir a franquia de 1.
    for (const phone of ['+551190007101', '+551190007102', '+551190007103']) {
      await request(app).post('/api/whatsapp/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ businessId: 'trig-c', from: phone, text: 'oi' });
    }

    // Agora a 1ª mensagem válida (com gatilho, sem acento) — deve entrar
    // DENTRO da franquia (billable=false), provando que as barradas não contaram.
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'trig-c', from: '+551190007104', text: 'me passa um orcamento?' });

    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'trig-c' },
    });
    expect(convs).toHaveLength(1);
    expect(convs[0].billable).toBe(false);
  });
});

describe('Config não apaga a conexão do WhatsApp gerenciado (15/09/2026)', () => {
  // Simula o que /evolution/connect grava direto no banco (transport +
  // instance), sem passar pela rota HTTP — evita depender da Evolution real.
  async function simulaConexaoGerenciada(businessId: string, instance = 'adsgenius_xyz') {
    await upsertConfig(businessId);
    await prisma.whatsappConfig.update({
      where: { userId_businessId: { userId, businessId } },
      data: { transport: 'evolution', transportConfig: { instance } },
    });
  }

  it('salvar OUTRO campo (ex.: gatilho) com transportConfig vazio NÃO apaga a instância conectada', async () => {
    await simulaConexaoGerenciada('conn-a');

    // Isto é exatamente o que o formulário principal reenviava antes do fix:
    // transport:'evolution' (copiado do state local após conectar) com
    // transportConfig:{} (nunca sincronizado com o que o banco realmente tem).
    const res = await upsertConfig('conn-a', {
      triggerKeyword: 'nova palavra',
      transport: 'evolution',
      transportConfig: {},
    });
    expect(res.status).toBe(200);
    expect(res.body.triggerKeyword).toBe('nova palavra'); // o campo pedido MUDOU

    const config = await prisma.whatsappConfig.findUnique({
      where: { userId_businessId: { userId, businessId: 'conn-a' } },
    });
    expect(config?.transport).toBe('evolution');
    expect(config?.transportConfig).toEqual({ instance: 'adsgenius_xyz' }); // preservado
  });

  it('transport "none" explícito É aceito — desconectar de propósito continua possível', async () => {
    await simulaConexaoGerenciada('conn-b');

    await upsertConfig('conn-b', { transport: 'none', transportConfig: {} });

    const config = await prisma.whatsappConfig.findUnique({
      where: { userId_businessId: { userId, businessId: 'conn-b' } },
    });
    expect(config?.transport).toBe('none');
    expect(config?.transportConfig).toEqual({});
  });

  it('self-hosted COMPLETO (baseUrl+apiKey+instance) substitui o gerenciado — mudança de propósito é aceita', async () => {
    await simulaConexaoGerenciada('conn-c');

    await upsertConfig('conn-c', {
      transport: 'evolution',
      transportConfig: { baseUrl: 'https://minha-evolution.com', apiKey: 'chave', instance: 'principal' },
    });

    const config = await prisma.whatsappConfig.findUnique({
      where: { userId_businessId: { userId, businessId: 'conn-c' } },
    });
    expect(config?.transportConfig).toEqual({ baseUrl: 'https://minha-evolution.com', apiKey: 'chave', instance: 'principal' });
  });

  it('self-hosted INCOMPLETO (só baseUrl preenchido, ainda digitando) não apaga o gerenciado', async () => {
    await simulaConexaoGerenciada('conn-d');

    await upsertConfig('conn-d', {
      transport: 'evolution',
      transportConfig: { baseUrl: 'https://minha-evolution.com' }, // sem apiKey/instance
    });

    const config = await prisma.whatsappConfig.findUnique({
      where: { userId_businessId: { userId, businessId: 'conn-d' } },
    });
    expect(config?.transportConfig).toEqual({ instance: 'adsgenius_xyz' }); // ainda o gerenciado
  });

  it('negócio NOVO (sem config prévia) com transport incompleto nasce com "none" — comportamento de sempre', async () => {
    const res = await upsertConfig('conn-e', { transport: 'evolution', transportConfig: {} });
    expect(res.status).toBe(200);
    expect(res.body.transport).toBe('none');
  });
});

describe('Remoção de negócio', () => {
  it('não permite remover o negócio "default"', async () => {
    const res = await request(app)
      .delete('/api/whatsapp/businesses/default')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('desativa a config do negócio removido sem apagar as conversas', async () => {
    await upsertConfig('to-remove', {});
    await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'to-remove', from: '+551190005555', text: 'oi' });

    const res = await request(app)
      .delete('/api/whatsapp/businesses/to-remove')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const config = await prisma.whatsappConfig.findUniqueOrThrow({
      where: { userId_businessId: { userId, businessId: 'to-remove' } },
    });
    expect(config.enabled).toBe(false);

    const convs = await prisma.whatsappConversation.findMany({
      where: { userId, businessId: 'to-remove' },
    });
    expect(convs).toHaveLength(1); // histórico preservado
  });
});

describe('Sem conversão de mentira na 1ª resposta (30/09/2026)', () => {
  it('⭐ a 1ª resposta NÃO marca conversionFired — nada é enviado nesse momento', async () => {
    // Antes, a 1ª resposta chamava fireConversion(), que só escrevia no log
    // "conversão disparada" e marcava a flag, sem enviar nada ao Google. A
    // conversão de verdade sobe no lead QUENTE (CAPI + upload-lead-conversion).
    await upsertConfig('conv-falsa', { conversionId: 'AW-123', conversionLabel: 'abc' });

    const res = await request(app).post('/api/whatsapp/simulate')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessId: 'conv-falsa', from: '+551190009001', text: 'oi' });

    expect(res.body.reply).toBeDefined(); // prova que a conversa rodou até o fim
    const conv = await prisma.whatsappConversation.findUnique({
      where: { userId_businessId_leadPhone: { userId, businessId: 'conv-falsa', leadPhone: '+551190009001' } },
    });
    expect(conv).not.toBeNull();
    expect(conv?.conversionFired).toBe(false);
  });
});
