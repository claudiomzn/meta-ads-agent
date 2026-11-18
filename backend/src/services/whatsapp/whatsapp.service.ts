// Orquestrador da qualificação de leads via WhatsApp (agnóstico de transporte).
// Fluxo: mensagem recebida → carrega config + conversa → IA gera resposta →
// envia pelo transporte → dispara conversão (1ª msg) → handoff se qualificado.

import prisma from '../../lib/prisma.js';
import { cliqueDaConversa } from './clique.js';
import { contaGoogleDoLead, type ContaDoLead } from './conta.google.js';
import { historicoDoNumero, lookupContact } from './contacts.js';
import { assertSafePublicUrl } from '../safe-image-url.service.js';
import { instanceName } from './evolution.manager.js';
import { LogTransport, PREFIXO_ENSAIO, foiEnviadaPeloRobo, resolveTransport, type InboundMessage } from './transport.js';
import { lerRefDoSite, linhaDeOrigem, resolverOrigem } from './origem.js';
import { roteiroEfetivo } from './roteiro.efetivo.js';
import { resolverCampanhaDoAnuncio } from './origem.meta.js';
import {
  lerRoteiro,
  lerResposta,
  roteiroTerminou,
  gravarCampo,
  rotuloDoLead,
  montarResumoDoRoteiro,
  lerFichaDoSite,
  proximoPassoPendente,
  type PassoDoRoteiro,
  type DadosDoRoteiro,
} from './script.service.js';
import { ehOVendedor, tratarRespostaDoVendedor } from './resultado.service.js';
import { montarAvisoAoVendedor } from './resultado.js';
import { CapiService } from '../capi.service.js';
import { sendMail } from '../email.service.js';
import { asaasConfigured, ensureAsaasCustomer, createOverageCharge as createRechargeCharge } from '../asaas.service.js';

interface HistoryItem { role: 'user' | 'assistant'; text: string; at: string }

/** A linha de config como o Prisma devolve — evita repetir o shape à mão e
 *  divergir dele em silêncio quando o schema mudar. */
type WhatsappConfigRow = NonNullable<Awaited<ReturnType<WhatsappService['getConfig']>>>;

// Mutex simples em memória, por processo — o webhook (ver whatsapp.routes.ts)
// responde ao provedor sem esperar handleInbound terminar, então mensagens do
// MESMO lead chegando quase juntas processavam em paralelo, cada uma lendo a
// mesma conversa antes de qualquer escrever de volta. Roda num processo só
// (Render free, sem múltiplas instâncias), então um Map em memória resolve
// sem precisar de lock distribuído no banco — se um dia isto escalar
// horizontalmente, precisa virar lock no Postgres (ex.: advisory lock).
const leadLocks = new Map<string, Promise<unknown>>();

function withLeadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = leadLocks.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn); // roda fn mesmo se a chamada anterior falhou
  // Guarda uma versão sem o valor tipado, só pra encadear a próxima chamada —
  // erro aqui é tratado por quem chamou fn, não deve vazar pro mapa.
  leadLocks.set(key, next.catch(() => undefined));
  return next;
}

// Normaliza texto para comparação de palavra-gatilho: minúsculas, sem
// diacríticos (NFD + remoção dos combining marks) e sem espaços nas pontas —
// "Cotação" vira "cotacao", casando com "quero uma cotacao".
function normalizeForTrigger(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

// O campo aceita UMA frase ou VÁRIAS separadas por vírgula (ex.: campanhas
// diferentes com mensagens pré-escritas diferentes, todas pro mesmo número).
// PURO: split, trim, descarta vazio ("a,,b" ou ", " nas pontas não vira
// gatilho fantasma que nunca casa).
export function parseTriggerKeywords(raw: string): string[] {
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

// Pedidos de PARAR. Caso real (22/09/2026): um contato conhecido recebeu a
// qualificação inteira e respondeu "Para de mandar isso pfv. Ta me
// atrapalhando." — e até aqui não existia nada que tratasse isso. Naquele caso
// a conversa já tinha ido pra handoff (que silencia o bot), mas quem pedisse
// para parar NO MEIO da qualificação continuaria recebendo.
//
// A lista é curta e sem ambiguidade de propósito. O risco assimétrico aqui é o
// oposto do resto do arquivo: fechar a conversa de um lead REAL por engano
// custa uma venda. Por isso nada de "para" ou "não quero" soltos — em
// português eles aparecem o tempo todo em frase legítima ("plano PARA
// empresa", "NÃO QUERO o empresarial, quero individual"). Só frases que
// ninguém escreve por acaso.
const OPT_OUT_PHRASES = [
  'para de mandar', 'pare de mandar', 'para de enviar', 'pare de enviar',
  'para com isso', 'pare com isso', 'para de me', 'pare de me',
  'nao tenho interesse', 'sem interesse', 'nao me interessa',
  'nao quero receber', 'nao quero mais', 'nao me manda', 'nao me mande',
  'nao perturbe', 'me atrapalhando', 'descadastr', 'sair da lista',
  'me tira da lista', 'stop',
];

// PURA: o lead está pedindo para o bot parar?
export function isOptOut(messageText: string): boolean {
  const msg = normalizeForTrigger(messageText);
  if (!msg) return false;
  if (OPT_OUT_PHRASES.some((p) => msg.includes(p))) return true;
  // "pare" sozinho é imperativo e não aparece por acaso — mas só vale como
  // palavra inteira, senão casaria dentro de "comparecer", "preparem"...
  return /\bpare\b/.test(msg);
}

// Resposta única ao pedido de parar: reconhece, pede desculpa e encerra. Uma
// mensagem só — quem pediu silêncio não quer um sermão de despedida.
const REPLY_OPT_OUT = 'Desculpa pelo incômodo! Não te mando mais mensagens por aqui. 🙏';

// A mensagem do lead casa com ALGUM dos gatilhos configurados? Lista vazia
// (campo em branco) = sem restrição, atende todo mundo — comportamento de
// sempre, preservado.
/**
 * O bot só ABRE conversa com quem nasceu de um anúncio (06/10/2026). Antes,
 * com o gatilho em branco, qualquer número novo virava conversa — parente,
 * fornecedor, cliente antigo — e o bot passava a responder aquele número para
 * sempre. Foi assim que importunou contato pessoal do Luiz.
 *
 * Nasce de anúncio quem traz o referral do clique-para-WhatsApp da Meta ou o
 * código do site "(ref. …)". O gatilho, quando configurado, é a outra porta
 * (é o que pega o texto pronto do anúncio). Sem gatilho, o simulador do painel
 * faz o papel do lead de anúncio — ele existe para testar justamente isso.
 */
export function podeAbrirConversa(
  triggerField: string | null | undefined,
  msg: Pick<InboundMessage, 'text' | 'anuncio' | 'simulado'>,
): boolean {
  if (msg.anuncio) return true;
  if (lerRefDoSite(msg.text)) return true;
  const temGatilho = parseTriggerKeywords(triggerField ?? '').length > 0;
  return temGatilho ? matchesAnyTrigger(triggerField, msg.text) : Boolean(msg.simulado);
}

export { cliqueDaConversa };

/** Mensagem que o lead enviou há mais que isto é reentrega, não lead chegando. */
export const MENSAGEM_VELHA_MS = 15 * 60 * 1000;

/**
 * Para ABRIR conversa, a mensagem tem de ter chegado com atraso curto
 * (21/10/2026). A Evolution do Luiz chega a entregar com minutos de atraso, e
 * nesse tempo a atendente já respondeu pelo celular: o robô entrava depois
 * dela, no meio da conversa. Conversa já aberta segue com MENSAGEM_VELHA_MS.
 */
export const ATRASO_MAXIMO_PARA_ABRIR_MS = 2 * 60 * 1000;

/** Estados em que o robô não fala mais naquele número. `humano` = uma pessoa
 *  da equipe respondeu pelo WhatsApp da empresa — nunca reabre sozinho. */
const ESTADOS_TERMINAIS = ['closed', 'handoff', 'cold', 'humano'];

/** Por quanto tempo lembrar que a equipe falou com um número que ainda não
 *  tinha conversa do robô (a resposta dela chegou antes da mensagem do lead). */
const EQUIPE_FALOU_TTL_MS = 24 * 60 * 60 * 1000;
const equipeFalouCom = new Map<string, number>();

function marcarEquipeFalou(chave: string, agora = Date.now()): void {
  equipeFalouCom.set(chave, agora);
  for (const [k, em] of equipeFalouCom) {
    if (agora - em > EQUIPE_FALOU_TTL_MS) equipeFalouCom.delete(k);
  }
}

function equipeJaFalou(chave: string, agora = Date.now()): boolean {
  const em = equipeFalouCom.get(chave);
  return em != null && agora - em <= EQUIPE_FALOU_TTL_MS;
}

/** Conversa sem nenhuma mensagem por este tempo é encerrada em silêncio. */
export const CONVERSA_EXPIRA_MS = 48 * 60 * 60 * 1000;

export function matchesAnyTrigger(triggerField: string | null | undefined, messageText: string): boolean {
  const keywords = parseTriggerKeywords(triggerField ?? '');
  if (keywords.length === 0) return true;
  const msg = normalizeForTrigger(messageText);
  return keywords.some((k) => msg.includes(normalizeForTrigger(k)));
}

// Negócio "default" — mesmo sentinela do schema (WhatsappConfig.businessId) e
// do evolution.manager (DEFAULT_BUSINESS). Contas de hoje (1 config por
// usuário) continuam funcionando: businessId ausente = "default".
export const DEFAULT_BUSINESS = 'default';

export class WhatsappService {
  private businessId: string;

  constructor(private userId: string, businessId?: string | null) {
    this.businessId = businessId && businessId.trim() ? businessId : DEFAULT_BUSINESS;
  }

  // ── Config ────────────────────────────────────────────────────────────────
  async getConfig() {
    return prisma.whatsappConfig.findUnique({
      where: { userId_businessId: { userId: this.userId, businessId: this.businessId } },
    });
  }

  // Lista os negócios (configs) da conta — para o seletor no painel.
  async listBusinesses() {
    return prisma.whatsappConfig.findMany({
      where: { userId: this.userId },
      orderBy: { createdAt: 'asc' },
      select: {
        businessId: true,
        businessName: true,
        enabled: true,
        transport: true,
        transportConfig: true,
        createdAt: true,
      },
    });
  }

  // Remove um negócio não-padrão: desativa a config (não apaga conversas —
  // histórico fica). O negócio "default" nunca pode ser removido por aqui
  // (é o fallback das rotas/webhook legados).
  async removeBusiness() {
    if (this.businessId === DEFAULT_BUSINESS) {
      throw new Error('O negócio padrão não pode ser removido');
    }
    await prisma.whatsappConfig.updateMany({
      where: { userId: this.userId, businessId: this.businessId },
      data: { enabled: false, transport: 'none' },
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // `transport`/`transportConfig` são geridos por /evolution/connect (modo
  // gerenciado, que grava a instância direto no banco) e pela seção
  // "Transporte avançado" (self-hosted) — não pelo formulário principal de
  // persona/perguntas. O frontend reenvia aqui o que tem em memória local, e
  // esse estado local só reflete `transport` depois de conectar (nunca
  // `transportConfig.instance`, que só existe no banco). Sem esta trava,
  // salvar QUALQUER outro campo (pergunta, gatilho, critério) sobrescrevia
  // `transportConfig` para `{}`, apagando a instância conectada — o bot
  // ficava mudo pra mensagens reais enquanto a tela ainda mostrava
  // "conectado" (esse status vem da Evolution, não deste campo). Caso real:
  // 15/09/2026.
  //
  // Regra: só aceita mudar transport/transportConfig quando o payload chega
  // COMPLETO para o que ele mesmo declara — gerenciado: `instance` presente
  // e nenhum campo de self-hosted; self-hosted: baseUrl+apiKey+instance
  // todos presentes; ou `'none'` explícito. Fora isso, preserva o que já
  // está gravado — melhor ignorar um envio incompleto do que apagar uma
  // conexão que funciona.
  private declaraTransporteCompleto(transport: unknown, cfg: Record<string, any>): boolean {
    if (transport === 'none') return true;
    if (transport !== 'evolution') return false;
    const selfHosted = Boolean(cfg.baseUrl || cfg.apiKey);
    if (selfHosted) return Boolean(cfg.baseUrl && cfg.apiKey && cfg.instance);
    return Boolean(cfg.instance);
  }

  // Recusa o que o cliente não pode escolher sozinho:
  //  - gerenciado (sem baseUrl/apiKey): a instância é SEMPRE a deste usuário/
  //    negócio. Aceitar outro nome deixaria o cliente ligar o bot na instância
  //    de outro cliente (ler as mensagens e enviar pelo número dele).
  //  - self-hosted: o servidor faz POST em baseUrl; só https e host público,
  //    senão vira SSRF contra a rede interna do Render.
  private async validaTransporteEvolution(cfg: Record<string, any>): Promise<void> {
    const recusa = (msg: string) => Object.assign(new Error(msg), { status: 400 });
    const selfHosted = Boolean(cfg.baseUrl || cfg.apiKey);
    if (!selfHosted) {
      if (cfg.instance !== instanceName(this.userId, this.businessId)) {
        throw recusa('Instância do WhatsApp inválida para este cadastro.');
      }
      return;
    }
    try {
      await assertSafePublicUrl(String(cfg.baseUrl));
    } catch (e) {
      throw recusa(`Endereço da Evolution não permitido: ${e instanceof Error ? e.message : 'inválido'}`);
    }
  }

  async upsertConfig(data: Record<string, any>) {
    const existing = await this.getConfig();
    const incomingCfg: Record<string, any> = data.transportConfig ?? {};
    const mantemTransporteAtual = !this.declaraTransporteCompleto(data.transport, incomingCfg);
    if (!mantemTransporteAtual && data.transport === 'evolution') {
      await this.validaTransporteEvolution(incomingCfg);
    }
    const transport: string = mantemTransporteAtual ? (existing?.transport ?? 'none') : data.transport;
    const transportConfig: any = mantemTransporteAtual
      ? (existing?.transportConfig ?? {})
      : incomingCfg;

    const base = {
      businessName: data.businessName ?? 'Meu Negócio',
      product: data.product ?? '',
      differentials: data.differentials ?? null,
      region: data.region ?? null,
      tone: data.tone ?? 'amigável e profissional',
      questions: data.questions ?? [],
      qualifiedCriteria: data.qualifiedCriteria ?? 'Respondeu às perguntas de qualificação',
      maxQuestions: data.maxQuestions ?? 4,
      maxBotMessages: data.maxBotMessages ?? 8,
      handoffContact: data.handoffContact ?? null,
      businessHours: data.businessHours ?? null,
      triggerKeyword: data.triggerKeyword ?? null,
      transport,
      transportConfig,
      conversionId: data.conversionId ?? null,
      conversionLabel: data.conversionLabel ?? null,
      enabled: data.enabled ?? false,
      billingCpfCnpj: data.billingCpfCnpj ?? null,

      // ⭐ Roteiro fixo: cai para o valor QUE JÁ ESTAVA no banco, não para o
      // default. Todo campo acima usa `data.X ?? <default>` porque a tela
      // manda o formulário inteiro a cada save — mas a tela de hoje NÃO
      // conhece o roteiro. Com `?? false` aqui, salvar a persona pelo painel
      // desligaria o roteiro em silêncio e o bot voltaria a conversar
      // sozinho, que é exatamente o que o cliente pediu para acabar.
      scriptEnabled: data.scriptEnabled ?? existing?.scriptEnabled ?? false,
      scriptIntro: data.scriptIntro ?? existing?.scriptIntro ?? null,
      scriptClosing: data.scriptClosing ?? existing?.scriptClosing ?? null,
      scriptSteps: data.scriptSteps ?? existing?.scriptSteps ?? [],
    };
    return prisma.whatsappConfig.upsert({
      where: { userId_businessId: { userId: this.userId, businessId: this.businessId } },
      create: { userId: this.userId, businessId: this.businessId, ...base },
      update: base,
    });
  }

  // ── Uso/cobrança (para o painel do cliente) ─────────────────────────────────
  async getUsageStatus() {
    const config = await this.getConfig();
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const [todayCount, lastCharges] = await Promise.all([
      prisma.whatsappConversation.count({
        where: {
          userId: this.userId, businessId: this.businessId, createdAt: { gte: startOfToday },
          // ensaio do simulador não consome a franquia — mesma regra do handleInbound
          NOT: { leadPhone: { startsWith: PREFIXO_ENSAIO } },
        },
      }),
      prisma.whatsappCharge.findMany({
        where: { userId: this.userId, businessId: this.businessId },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
    ]);
    const dailyFreeConversations = config?.dailyFreeConversations ?? 12;
    const prepaidMessagesRemaining = config?.prepaidMessagesRemaining ?? 0;
    return {
      dailyFreeConversations,
      dailyOverageCentsPerMsg: config?.dailyOverageCentsPerMsg ?? 15,
      rechargeAmountCents: config?.rechargeAmountCents ?? 2000,
      prepaidMessagesRemaining,
      todayConversations: todayCount,
      billingCpfCnpj: config?.billingCpfCnpj ?? null,
      charges: lastCharges,
      // Sinal pro painel: o bot está mudo pra leads novos/excedentes agora?
      paused: todayCount >= dailyFreeConversations && prepaidMessagesRemaining <= 0,
    };
  }

  // ── Processamento de mensagem recebida ──────────────────────────────────────
  // Retorna a resposta enviada (ou null se o bot estiver desligado/sem config).
  //
  // Serializada por lead (ver withLeadLock): o webhook responde 200 rápido e
  // NÃO espera handleInbound terminar (propositalmente, pra evitar reentrega
  // do provedor) — então duas mensagens do MESMO lead chegando quase juntas
  // (o lead manda 2-3 mensagens seguidas, comportamento comum no WhatsApp; ou
  // o provedor reentrega por algum motivo) processavam em PARALELO. Cada
  // chamada lia a MESMA conversa antes de qualquer uma escrever de volta,
  // cada uma decidia sozinha "hora do handoff" e mandava a mensagem — real,
  // ao vivo (18/09/2026): a mesma mensagem final repetida 4x seguidas pro
  // mesmo lead, cliente achando o bot "descontrolado". Com o lock, a segunda
  // chamada só começa depois que a primeira já escreveu o estado novo.
  async handleInbound(msg: InboundMessage): Promise<{ reply: string; state: string } | null> {
    const lockKey = `${this.userId}:${this.businessId}:${msg.from}`;
    return withLeadLock(lockKey, () => this.handleInboundLocked(msg));
  }

  private async handleInboundLocked(msg: InboundMessage): Promise<{ reply: string; state: string } | null> {
    const config = await this.getConfig();
    if (!config || !config.enabled) return null;

    // Mensagem ENVIADA pelo WhatsApp da empresa: eco do robô ou a atendente.
    // Antes de tudo — nunca é lead falando, nem o vendedor (o aviso que o
    // robô manda ao vendedor também volta como fromMe).
    if (msg.fromMe) return await this.tratarMensagemDaEquipe(msg);

    // Mensagem velha reentregue (15/10/2026): quando o WhatsApp reconecta, a
    // Evolution pode repassar mensagens de horas ou dias atrás como se fossem
    // novas — e o bot respondia cliente que nem estava falando com ele. Quem
    // escreveu há mais de 15 minutos já está na tela do vendedor; o bot cala.
    // Vale também para o vendedor: um "fechou 1200" reentregue horas depois
    // não pode registrar a venda de novo.
    if (!msg.ensaio && msg.enviadaEm && Date.now() - msg.enviadaEm > MENSAGEM_VELHA_MS) {
      console.log(`[whatsapp:velha] mensagem enviada em ${new Date(msg.enviadaEm).toISOString()} chegou agora — ignorada (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
      return null;
    }

    // ── O VENDEDOR respondendo o aviso de um lead (12/10/2026) ──────────────
    // ANTES de carregar/criar conversa, de propósito: o número do vendedor não
    // é lead. Até aqui a mensagem dele caía em podeAbrirConversa e era
    // ignorada em silêncio; se virasse conversa, ele entraria no funil, na
    // franquia diária e receberia o roteiro de qualificação.
    //
    // Este caminho NUNCA fala com o lead — só com o número cadastrado como
    // vendedor, e só quando a mensagem é um desfecho ("fechou 1200",
    // "perdeu preço"). Qualquer outra coisa que ele escreva: silêncio.
    if (ehOVendedor(config.handoffContact, msg.from)) {
      return await tratarRespostaDoVendedor(this.userId, this.businessId, config, msg);
    }

    // Carrega ou cria a conversa deste lead. Escopada por (userId, businessId,
    // leadPhone): o mesmo número pode falar com dois negócios da mesma conta,
    // e cada um vê uma conversa independente.
    let conv = await prisma.whatsappConversation.findUnique({
      where: {
        userId_businessId_leadPhone: { userId: this.userId, businessId: this.businessId, leadPhone: msg.from },
      },
    });
    if (!conv) {
      // Palavra-gatilho: com triggerKeyword configurado, uma conversa NOVA só
      // nasce se a 1ª mensagem contiver o gatilho (sem caixa/acentos). Sem o
      // gatilho, ignora em silêncio — ANTES de contar franquia/billable e de
      // chamar a IA: mensagem ignorada não pode consumir nada nem criar
      // conversa. Conversa já existente (ramo de baixo) nunca reavalia isto.
      if (!podeAbrirConversa(config.triggerKeyword, msg)) {
        // Log inclui o texto RECEBIDO (truncado) — sem isso não dá pra saber se
        // o gatilho não bateu porque a mensagem realmente não continha a frase,
        // ou porque o texto extraído do payload não é o que o lead digitou.
        console.log(`[whatsapp:trigger] msg que não veio de anúncio nem tem gatilho ("${config.triggerKeyword ?? ''}") ignorada — texto recebido: ${JSON.stringify(msg.text.slice(0, 200))} (userId ${this.userId}, negócio ${this.businessId}, lead ${msg.from})`);
        return null;
      }

      // A equipe já respondeu este número pelo celular (a resposta dela
      // chegou ao webhook antes da mensagem do lead): a conversa é dela.
      if (equipeJaFalou(this.chaveDoNumero(msg.from))) {
        console.log(`[whatsapp:humano] a equipe já respondeu este número — bot não abre conversa (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
        return null;
      }

      if (config.transport === 'evolution' && !msg.ensaio && !msg.simulado) {
        // Só abre com mensagem FRESCA (21/10/2026): com atraso de entrega, a
        // atendente já está conversando quando o robô fica sabendo do lead.
        // Sem horário legível também não abre — na dúvida, não entra.
        const atraso = msg.enviadaEm ? Date.now() - msg.enviadaEm : null;
        if (atraso === null || atraso > ATRASO_MAXIMO_PARA_ABRIR_MS) {
          console.log(`[whatsapp:atrasada] mensagem chegou ${atraso === null ? 'sem horário de envio' : `${Math.round(atraso / 1000)}s depois de enviada`} — bot não abre conversa (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
          return null;
        }

        // Só CLIENTE NOVO (15/10/2026): cliente antigo também clica no anúncio
        // ou no botão do site, e chegava aqui como lead. Quem já tem conversa
        // com este WhatsApp é do vendedor — o bot não abre conversa com ele.
        //
        // FALHA FECHADA (21/10/2026): sem resposta da Evolution (null), o bot
        // NÃO abre. Até aqui a dúvida virava "número novo", e com a Evolution
        // lenta (timeouts de 18/10) o robô entrava em conversa que a atendente
        // já tocava. O lead novo perdido para o robô continua com a equipe —
        // o Luiz prefere isso a atrapalhar.
        const cfg = (config.transportConfig ?? {}) as { baseUrl?: string; apiKey?: string };
        const historico = await historicoDoNumero(
          instanceName(this.userId, this.businessId), msg.from, msg,
          { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey },
        );
        if (historico.existente) {
          console.log(`[whatsapp:cliente-antigo] ${historico.reason} — bot não abre conversa (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
          return null;
        }
        if (historico.existente === null) {
          console.warn(`[whatsapp:cliente-antigo] histórico indisponível — bot não abre (falha fechada): ${historico.reason} (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
          return null;
        }
      }

      // Limite diário: as primeiras N conversas NOVAS do dia são grátis; a
      // partir da (N+1)ª, toda mensagem do bot nesta conversa é cobrada.
      // Franquia é por negócio — cada negócio tem sua própria cota diária.
      const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
      const todayCount = await prisma.whatsappConversation.count({
        where: {
          userId: this.userId, businessId: this.businessId, createdAt: { gte: startOfToday },
          NOT: { leadPhone: { startsWith: PREFIXO_ENSAIO } },
        },
      });
      // Ensaio do simulador nunca é cobrado nem consome a franquia do dia.
      const billable = !msg.ensaio && todayCount >= config.dailyFreeConversations;
      // Origem: só aqui, na 1ª mensagem — é a única que traz o código do site
      // e o referral do anúncio. Nunca sobrescrita depois.
      const origem = resolverOrigem(msg.text, msg.anuncio ?? null);
      conv = await prisma.whatsappConversation.create({
        data: {
          userId: this.userId, businessId: this.businessId, leadPhone: msg.from,
          state: 'greeting', billable,
          // Nome que o WhatsApp mostra: é por ele que o vendedor reconhece o
          // lead no aviso e no lembrete, e é como ele responde ("fechou 1200
          // João").
          leadNome: msg.nomeDoContato ?? null,
          ...origem,
        },
      });
      // Anúncio CTWA: a campanha sai da Meta, em segundo plano — o lead não
      // espera a Graph API para receber a resposta do bot.
      if (origem.origemAnuncioId && !origem.origemCampanhaId) {
        const convId = conv.id;
        void resolverCampanhaDoAnuncio(this.userId, origem.origemAnuncioId).then((campanhaId) => {
          if (!campanhaId) return;
          return prisma.whatsappConversation.updateMany({
            where: { id: convId, origemCampanhaId: null }, data: { origemCampanhaId: campanhaId },
          });
        }).catch((e) => console.warn('[whatsapp:origem] gravação da campanha falhou:', (e as Error).message));
      }
      if (origem.origemCanal) {
        console.log(`[whatsapp:origem] conversa nova de ${origem.origemCanal}${origem.origemRef ? ` (ref. ${origem.origemRef})` : ''}${origem.origemAnuncioId ? ` anúncio ${origem.origemAnuncioId}` : ''} (userId ${this.userId}, negócio ${this.businessId})`);
      }

      // MODO OBSERVAÇÃO (ver contacts.ts): pergunta à Evolution se este número
      // já é contato conhecido e só registra. Nada é bloqueado ainda — é o log
      // destas linhas que vai dizer se o sinal é confiável o bastante para,
      // depois, o bot deixar de responder quem já está na agenda.
      if (config.transport === 'evolution' && !msg.ensaio) {
        const veredito = await lookupContact(instanceName(this.userId, this.businessId), msg.from);
        console.log(`[whatsapp:contato] lead ${msg.from} — conhecido=${veredito.known} (${veredito.reason})${veredito.name ? ` nome="${veredito.name}"` : ''} (userId ${this.userId}, negócio ${this.businessId})`);
      }
    }
    // Conversa largada no meio (06/10/2026): o lead parou de responder e volta
    // dias depois com outro assunto — o bot retomava o roteiro de onde parou.
    // Passado o prazo, ela fecha em silêncio e o número fica com o vendedor.
    if (!ESTADOS_TERMINAIS.includes(conv.state)
      && Date.now() - conv.updatedAt.getTime() > CONVERSA_EXPIRA_MS) {
      await prisma.whatsappConversation.update({ where: { id: conv.id }, data: { state: 'closed' } });
      console.log(`[whatsapp:expirou] conversa sem resposta há mais de 48h encerrada em silêncio (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
      return null;
    }
    if (ESTADOS_TERMINAIS.includes(conv.state)) {
      // Já encaminhado/encerrado — não responde mais (humano assume).
      // `humano` (21/10/2026): a atendente respondeu pelo celular.
      //
      // `cold` entrou aqui em 22/09/2026: a IA já podia concluir "sem
      // intenção" (label FRIO → state cold), mas esse estado NÃO silenciava
      // nada — o bot seguia respondendo tudo o que aquele número mandasse,
      // para sempre. Um fornecedor que mandou orçamento de material de
      // construção estava nessa situação. Se a IA já decidiu que acabou,
      // acabou.
      return null;
    }

    // Pediu para parar: encerra na hora, ANTES da IA e antes de consumir
    // franquia/saldo. Uma desculpa curta e nunca mais.
    if (isOptOut(msg.text)) {
      const historyOut = ((conv.history as unknown as HistoryItem[]) ?? []).slice();
      historyOut.push({ role: 'user', text: msg.text, at: new Date().toISOString() });
      historyOut.push({ role: 'assistant', text: REPLY_OPT_OUT, at: new Date().toISOString() });
      const transportOut = this.transporte(config, msg);
      await transportOut.sendText(msg.from, REPLY_OPT_OUT);
      await prisma.whatsappConversation.update({
        where: { id: conv.id },
        data: { state: 'closed', history: historyOut as unknown as object },
      });
      console.log(`[whatsapp:optout] lead ${msg.from} pediu para parar — conversa encerrada (userId ${this.userId}, negócio ${this.businessId})`);
      return { reply: REPLY_OPT_OUT, state: 'closed' };
    }

    const history = (conv.history as unknown as HistoryItem[]) ?? [];
    history.push({ role: 'user', text: msg.text, at: new Date().toISOString() });

    // Conversa além da franquia diária: só responde se houver saldo pago. Sem
    // saldo, o bot fica MUDO (nunca responde "fiado") e dispara uma cobrança
    // de recarga — quando o Asaas confirmar o pagamento (webhook), o saldo é
    // creditado e as próximas mensagens voltam a ser respondidas.
    if (conv.billable) {
      const hasCredit = await this.tryConsumePrepaidMessage();
      if (!hasCredit) {
        await this.ensureRechargeCharge(config).catch((e) =>
          console.error('[whatsapp:billing] erro ao gerar cobrança de recarga:', e));
        await prisma.whatsappConversation.update({
          where: { id: conv.id },
          data: { history: history as unknown as object },
        });
        console.log(`[whatsapp:billing] bot mudo p/ userId ${this.userId} (lead ${msg.from}) — sem saldo pago`);
        return null;
      }
    }

    // SÓ ROTEIRO (15/10/2026): a IA não fala mais com o lead. O antigo "modo
    // IA" escrevia cada mensagem e mandou conversa fora de contexto a leads de
    // verdade. Config que ainda não tem roteiro salvo usa as perguntas que o
    // cliente escreveu para o modo IA, literais (ver roteiro.efetivo.ts).
    const roteiro = roteiroEfetivo(config);
    if (roteiro.convertido && conv.botMessages === 0) {
      console.log(`[whatsapp:roteiro] sem roteiro salvo — usando as ${roteiro.passos.length} perguntas da config como roteiro (userId ${this.userId}, negócio ${this.businessId})`);
    }
    return await this.handleScript(
      { ...config, scriptSteps: roteiro.passos as unknown as typeof config.scriptSteps, scriptIntro: roteiro.intro, scriptClosing: roteiro.encerramento },
      conv, msg, history,
    );
  }

  private chaveDoNumero(phone: string): string {
    return `${this.userId}:${this.businessId}:${phone}`;
  }

  // ── A pessoa assumiu, o robô sai (21/10/2026) ───────────────────────────────
  // Relato do Luiz: "ele entra na hora errada, no meio da conversa com os
  // clientes". A atendente respondia pelo celular da empresa e o robô, que
  // não via essa resposta, mandava a próxima pergunta do roteiro por cima.
  //
  // Toda mensagem fromMe que NÃO é eco do robô é gente. Eco = id que o próprio
  // envio devolveu (transport.ts) OU texto que o robô gravou no histórico
  // desta conversa — o lock por lead garante que o histórico já foi gravado
  // quando o eco é processado. Nunca responde nada.
  private async tratarMensagemDaEquipe(msg: InboundMessage): Promise<null> {
    if (foiEnviadaPeloRobo(msg.mensagemId)) return null;

    const conv = await prisma.whatsappConversation.findUnique({
      where: {
        userId_businessId_leadPhone: { userId: this.userId, businessId: this.businessId, leadPhone: msg.from },
      },
    });
    if (!conv) {
      // Ainda sem conversa do robô: a equipe chegou primeiro. Lembra, para a
      // mensagem do lead (que pode chegar depois, atrasada) não abrir conversa.
      marcarEquipeFalou(this.chaveDoNumero(msg.from));
      return null;
    }

    const texto = msg.text.trim();
    const history = (conv.history as unknown as HistoryItem[]) ?? [];
    if (texto && history.some((h) => h.role === 'assistant' && h.text.trim() === texto)) return null;

    if (!ESTADOS_TERMINAIS.includes(conv.state)) {
      await prisma.whatsappConversation.update({ where: { id: conv.id }, data: { state: 'humano' } });
      console.log(`[whatsapp:humano] a equipe respondeu pelo WhatsApp da empresa — bot sai desta conversa (lead ${msg.from}, userId ${this.userId}, negócio ${this.businessId})`);
    }
    return null;
  }

  // ── Modo ROTEIRO FIXO ───────────────────────────────────────────────────────
  // O bot manda as perguntas da config, uma por vez, com o texto LITERAL que o
  // cliente escreveu. A IA entra só para ler a resposta e preencher um campo —
  // nada que ela devolve chega ao lead (ver script.service.ts).
  private async handleScript(
    config: WhatsappConfigRow,
    conv: { id: string; botMessages: number; scriptStep: number; scriptRetried: boolean; scriptData: unknown },
    msg: InboundMessage,
    history: HistoryItem[],
  ): Promise<{ reply: string; state: string } | null> {
    const passos = lerRoteiro(config.scriptSteps);
    if (!passos.length) {
      // Sem roteiro e sem perguntas: o bot fica MUDO. Não existe mais fluxo
      // generativo para onde cair — e calar é melhor do que improvisar.
      console.warn(`[whatsapp:roteiro] sem roteiro nem perguntas na config — bot mudo (userId ${this.userId}, negócio ${this.businessId})`);
      return null;
    }

    let dados = { ...((conv.scriptData ?? {}) as DadosDoRoteiro) };
    let passoAtual = conv.scriptStep;
    let repetiu = conv.scriptRetried;
    const aEnviar: string[] = [];

    if (conv.botMessages === 0) {
      // Primeiro contato: apresenta e já faz a 1ª pergunta. São duas bolhas
      // (é assim que uma pessoa escreve no WhatsApp), mas UMA pergunta só —
      // e sem turno morto, que é o que aconteceria se a apresentação fosse
      // sozinha e o lead tivesse que falar de novo só para ser perguntado.
      //
      // Se a 1ª mensagem é a ficha do site (balão de chat ou simulador), o que
      // ela já responde NÃO é perguntado de novo (ver lerFichaDoSite).
      dados = { ...dados, ...lerFichaDoSite(msg.text) };
      passoAtual = proximoPassoPendente(passos, 0, dados);
      if (config.scriptIntro?.trim()) aEnviar.push(config.scriptIntro.trim());
      if (!roteiroTerminou(passos, passoAtual)) aEnviar.push(passos[passoAtual].pergunta);
    } else {
      const passo = passos[passoAtual];
      const valor = passo.campo ? await lerResposta(this.userId, passo, msg.text) : null;

      if (passo.campo && valor === null && !repetiu) {
        // Não deu para aproveitar a resposta: repete a pergunta UMA vez.
        repetiu = true;
        aEnviar.push(passo.pergunta);
      } else {
        // Ou respondeu, ou já insistimos uma vez — segue em frente. Gravar
        // `null` é de propósito: diz ao vendedor "perguntamos e não veio".
        if (passo.campo) dados = gravarCampo(dados, passo.campo, valor);
        passoAtual = proximoPassoPendente(passos, passoAtual + 1, dados);
        repetiu = false;
        if (!roteiroTerminou(passos, passoAtual)) aEnviar.push(passos[passoAtual].pergunta);
      }
    }

    const terminou = roteiroTerminou(passos, passoAtual);
    const transport = this.transporte(config, msg);

    for (const texto of aEnviar) {
      await transport.sendText(msg.from, texto);
      history.push({ role: 'assistant', text: texto, at: new Date().toISOString() });
    }

    let fechamento = '';
    let rotulo: 'QUENTE' | 'FRIO' | undefined;
    if (terminou) {
      const r = await this.fecharRoteiro(config, conv.id, msg.from, passos, dados, transport, Boolean(msg.ensaio));
      fechamento = r.texto;
      rotulo = r.rotulo;
      for (const texto of r.enviados) history.push({ role: 'assistant', text: texto, at: new Date().toISOString() });
    }

    await prisma.whatsappConversation.update({
      where: { id: conv.id },
      data: {
        state: terminou ? 'handoff' : (passoAtual === 0 ? 'greeting' : 'qualifying'),
        label: rotulo,
        // Ver o comentário no fluxo generativo: marco do handoff, só na
        // transição, para o lembrete contar os dias 2/5/10 de um ponto fixo.
        ...(terminou ? { handoffEm: new Date() } : {}),
        scriptStep: passoAtual,
        scriptRetried: repetiu,
        scriptData: dados as unknown as object,
        questionsAsked: passoAtual,
        botMessages: conv.botMessages + aEnviar.length,
        history: history as unknown as object,
        summary: terminou ? montarResumoDoRoteiro(passos, dados) : undefined,
      },
    });

    const tudo = [...aEnviar, fechamento].filter(Boolean).join('\n\n');
    return { reply: tudo, state: terminou ? 'handoff' : 'qualifying' };
  }

  // Fim do roteiro: cota se der, avisa o vendedor, sobe a conversão e cala.
  private async fecharRoteiro(
    config: WhatsappConfigRow,
    convId: string,
    leadPhone: string,
    passos: PassoDoRoteiro[],
    dados: DadosDoRoteiro,
    transport: ReturnType<typeof resolveTransport>,
    ensaio = false,
  ): Promise<{ texto: string; enviados: string[]; rotulo: 'QUENTE' | 'FRIO' }> {
    const rotulo = rotuloDoLead(dados);
    const enviados: string[] = [];

    // SEM COTAÇÃO AO LEAD (Luiz, 15/10/2026): "o bot faz o atendimento inicial e
    // passa para o corretor fazer o orçamento. Faz isso em todas." Antes, na
    // conta com a integração Cote+, o lead QUENTE recebia preços na hora — de
    // todas as operadoras quando ninguém sabia qual plano ele queria. Preço é
    // conversa do corretor: o robô só pergunta, encerra e passa.
    const origem = await prisma.whatsappConversation.findUnique({
      where: { id: convId }, select: { origemCanal: true, origemRef: true },
    });
    let textoFinal = '';

    // A ÚLTIMA frase que o lead ouve do bot, e ela sai AGORA — não na próxima
    // mensagem dele. Quem acabou de responder cinco perguntas não pode receber
    // silêncio: é justamente aí que ele acha que falou com uma parede. Depois
    // desta linha o estado vira `handoff` e o gate de estado terminal cala o
    // bot para sempre naquele número.
    if (config.scriptClosing?.trim()) {
      const fim = config.scriptClosing.trim();
      await transport.sendText(leadPhone, fim).catch((e) =>
        console.error('[whatsapp:roteiro] falha ao enviar a frase de encerramento:', e));
      enviados.push(fim);
      textoFinal = textoFinal ? `${textoFinal}\n\n${fim}` : fim;
    }

    // O vendedor recebe SEMPRE — com ou sem cotação, QUENTE ou FRIO. Quem
    // respondeu um roteiro inteiro merece um humano olhando, e o resumo diz
    // o que ficou faltando (ver montarResumoDoRoteiro).
    if (config.handoffContact) {
      const resumo = [montarResumoDoRoteiro(passos, dados), origem ? linhaDeOrigem(origem) : null]
        .filter(Boolean).join('\n');
      const aviso = await this.notifyVendor(config.handoffContact, leadPhone, resumo, transport, ensaio);
      // No ensaio, o aviso que iria para o vendedor volta na resposta da tela.
      if (ensaio) textoFinal = textoFinal ? `${textoFinal}\n\n${aviso}` : aviso;
    }

    // Conversão de lead QUALIFICADO — só para quem disse que quer contratar.
    // Ensaio nunca sobe conversão.
    if (rotulo === 'QUENTE' && !ensaio) {
      await this.fireCapiLead(convId, leadPhone, null);
      await this.fireGoogleLeadConversion(leadPhone, convId);
    }

    console.log(`[whatsapp:roteiro] roteiro concluído (lead ${leadPhone}, rótulo ${rotulo}) — bot em silêncio a partir daqui`);
    return { texto: textoFinal, enviados, rotulo };
  }

  // ── Saldo pré-pago (sem dívida) ──────────────────────────────────────────────
  // Consome 1 mensagem do saldo pago, atomicamente (só decrementa se > 0) —
  // evita sobrar saldo negativo sob concorrência. Retorna false se não havia
  // saldo (bot deve ficar mudo).
  private async tryConsumePrepaidMessage(): Promise<boolean> {
    const claim = await prisma.whatsappConfig.updateMany({
      where: { userId: this.userId, businessId: this.businessId, prepaidMessagesRemaining: { gt: 0 } },
      data: { prepaidMessagesRemaining: { decrement: 1 } },
    });
    return claim.count === 1;
  }

  // Garante que existe uma cobrança de recarga em aberto quando o saldo zera.
  // Não gera cobrança duplicada enquanto já houver uma PENDING — o cliente só
  // recebe um link de pagamento por vez.
  private async ensureRechargeCharge(config: {
    rechargeAmountCents: number;
    dailyOverageCentsPerMsg: number;
    dailyFreeConversations: number;
    billingCpfCnpj: string | null;
    asaasCustomerId: string | null;
  }): Promise<void> {
    // Checagem rápida (não é a garantia de corretude — só evita trabalho
    // desnecessário no caminho comum, quando já existe cobrança aberta).
    // Escopada por negócio: cada negócio tem seu próprio saldo/cobrança.
    const openCharge = await prisma.whatsappCharge.findFirst({
      where: { userId: this.userId, businessId: this.businessId, status: 'PENDING' },
    });
    if (openCharge) return;

    if (!asaasConfigured()) {
      console.warn(`[whatsapp:billing] saldo zerado (userId ${this.userId}) — ASAAS_API_KEY não configurada, bot seguirá mudo`);
      return;
    }
    if (!config.billingCpfCnpj) {
      console.warn(`[whatsapp:billing] saldo zerado (userId ${this.userId}) — falta CPF/CNPJ de faturamento, configure em WhatsApp (Leads IA)`);
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: this.userId }, select: { name: true, email: true } });
    if (!user) return;

    const messagesGranted = Math.floor(config.rechargeAmountCents / config.dailyOverageCentsPerMsg);

    // Reclama o "direito" de criar a cobrança ANTES de chamar o Asaas — o
    // índice único parcial em pendingKey (`${userId}:${businessId}`) garante,
    // no próprio banco, que só uma chamada concorrente consegue este insert;
    // as demais caem no catch e desistem (evita criar duas cobranças reais se
    // dois leads do MESMO negócio baterem o limite quase ao mesmo tempo — o
    // negócio B pode gerar a sua própria cobrança em paralelo, sem conflito).
    let placeholder;
    try {
      placeholder = await prisma.whatsappCharge.create({
        data: {
          userId: this.userId,
          businessId: this.businessId,
          amountCents: config.rechargeAmountCents,
          messagesGranted,
          asaasPaymentId: `pending:${this.userId}:${this.businessId}:${Date.now()}`,
          invoiceUrl: '',
          status: 'PENDING',
          pendingKey: `${this.userId}:${this.businessId}`,
        },
      });
    } catch {
      return; // outra chamada concorrente já reclamou o slot
    }

    try {
      // externalReference: mantém EXATAMENTE o formato legado (só userId)
      // para o negócio "default" — clientes que já têm asaasCustomerId salvo
      // nunca chamam ensureAsaasCustomer de novo (cacheado em config), mas
      // preservar o formato evita duplicar cliente Asaas caso essa chamada
      // precise rodar de novo (ex: charge anterior falhou antes de salvar o
      // id). Negócios extras usam "userId:businessId" — cliente Asaas
      // separado por negócio, como pedido (CPF/CNPJ pode ser diferente).
      const externalReference = this.businessId === DEFAULT_BUSINESS
        ? this.userId
        : `${this.userId}:${this.businessId}`;
      const customerId = config.asaasCustomerId ?? await ensureAsaasCustomer({
        name: user.name,
        email: user.email,
        cpfCnpj: config.billingCpfCnpj,
        externalReference,
      });
      if (!config.asaasCustomerId) {
        await prisma.whatsappConfig.update({
          where: { userId_businessId: { userId: this.userId, businessId: this.businessId } },
          data: { asaasCustomerId: customerId },
        });
      }

      const charge = await createRechargeCharge(
        customerId,
        config.rechargeAmountCents,
        'AdsGenius — recarga de mensagens WhatsApp (Leads IA)',
      );

      // O saldo só é creditado quando o webhook do Asaas confirmar o pagamento
      // (ver whatsapp.routes.ts /webhook/asaas) — nunca aqui, para nunca responder fiado.
      await prisma.whatsappCharge.update({
        where: { id: placeholder.id },
        data: { asaasPaymentId: charge.asaasPaymentId, invoiceUrl: charge.invoiceUrl },
      });

      await sendMail({
        to: user.email,
        subject: 'AdsGenius — seu WhatsApp (Leads IA) está pausado, pague para reativar',
        html: `<p>Olá, ${user.name}!</p>
<p>Seu WhatsApp (Leads IA) atingiu o limite de ${config.dailyFreeConversations} conversas grátis de hoje e o
saldo pago acabou. O bot está <strong>pausado</strong> e não vai responder novos leads até você recarregar —
ou esperar a virada do dia, quando as conversas grátis renovam sozinhas.</p>
<p><a href="${charge.invoiceUrl}">Pagar R$ ${(config.rechargeAmountCents / 100).toFixed(2)} e reativar agora (PIX, boleto ou cartão)</a></p>
<p>Essa recarga libera mais ${messagesGranted} mensagens do bot.</p>`,
        text: `Seu bot está pausado. Pague R$ ${(config.rechargeAmountCents / 100).toFixed(2)} para reativar: ${charge.invoiceUrl}`,
      });
    } catch (e) {
      // Falhou ao criar a cobrança no Asaas (fora do ar, CPF inválido, etc.) —
      // libera o slot apagando o placeholder, pra próxima mensagem tentar de novo.
      await prisma.whatsappCharge.delete({ where: { id: placeholder.id } }).catch(() => {});
      throw e;
    }
  }

  // Envia o evento Lead ao Meta via CAPI. event_id estável por conversa para
  // deduplicar com o Pixel. Não-fatal: erro aqui não pode quebrar o atendimento.
  private async fireCapiLead(convId: string, leadPhone: string, ctwaClid?: string | null) {
    try {
      // O click id do anúncio vem SÓ na 1ª mensagem e fica gravado na conversa;
      // o Lead QUENTE sai mensagens depois. Usar só o da mensagem atual (o que
      // se fazia até 01/10/2026) mandava o Lead sempre sem vínculo com o anúncio.
      const salvo = await prisma.whatsappConversation.findUnique({
        where: { id: convId }, select: { ctwaClid: true },
      });
      const capi = new CapiService(this.userId);
      const res = await capi.sendLead({
        phone: leadPhone,
        eventId: `lead_${convId}`,
        ctwaClid: salvo?.ctwaClid ?? ctwaClid ?? null,
      });
      if (res.ok) console.log(`[capi] Lead enviado (lead ${leadPhone}, conv ${convId})`);
      else console.warn(`[capi] Lead não enviado (lead ${leadPhone}): ${res.error}`);
    } catch (e) {
      console.error('[capi] erro inesperado ao enviar Lead:', e);
    }
  }

  // Envia a conversão de Lead ao Google Ads (server-side, Enhanced Conversions),
  // chamando a edge function do AdsGenius. Precisa do supabaseUserId do dono
  // (identidade unificada) para a função achar a conexão Google. Não-fatal.
  //
  // ⚠️ Usa uma ação de conversão PRÓPRIA ("Lead Qualificado"), separada da
  // "Lead — AdsGenius" que o clique cru no WhatsApp do site já dispara.
  // Achado ao vivo 18/09/2026 (conta Tabelasamel): as duas caíam na MESMA
  // ação antes disso — o Smart Bidding do Google via uma pilha só, misturando
  // clique curioso (dispara na hora, sem esforço) com lead de verdade
  // qualificado pelo bot (só depois de uma conversa inteira). O clique cru
  // afoga o sinal bom em volume, e a IA de lance otimiza pro que é fácil de
  // conseguir, não pro que vira venda. Separar os dois deixa o Smart Bidding
  // aprender com o sinal certo.
  //
  // A ação "Lead Qualificado — AdsGenius" é criada pela própria
  // upload-lead-conversion no primeiro lead QUENTE da conta, quando falta
  // (google-ads-agent, PR #8, 01/10/2026) — antes disso esta chamada falhava
  // em toda conta. Ela nasce SECUNDÁRIA, por decisão do Luiz (30/09/2026):
  // aparece nos relatórios, mas não muda lance. Fazer uma campanha otimizar
  // por ela é decisão por campanha, tomada no Google Ads com dado na mão.
  private static readonly QUALIFIED_CONVERSION_ACTION = 'Lead Qualificado — AdsGenius';

  private async fireGoogleLeadConversion(leadPhone: string, convId: string) {
    try {
      const base = process.env.SUPABASE_URL;
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!base || !serviceKey) return; // sem credenciais Supabase configuradas

      const user = await prisma.user.findUnique({
        where: { id: this.userId },
        select: { supabaseUserId: true },
      });
      if (!user?.supabaseUserId) {
        console.log('[google-conv] usuário sem supabaseUserId (sem SSO) — pulando upload');
        return;
      }

      // Clique do anúncio que o site registrou (07/10/2026): com o gclid o
      // Google liga o lead ao anúncio exato; só o telefone quase nunca casava.
      // Lido AGORA, não na 1ª mensagem: o registro do site pode chegar depois.
      const clique = await cliqueDaConversa(convId);

      // Conta do ANÚNCIO que trouxe o lead, não a ativa (16/10/2026): o lead
      // da campanha da 728 subia na 413 e o Google recusava ou não casava.
      // Sem campanha resolvida, a function cai na ativa — e isso fica no log.
      const conv = await prisma.whatsappConversation.findUnique({
        where: { id: convId }, select: { origemCanal: true, origemCampanhaId: true },
      });
      const campanhaGoogleId = conv?.origemCanal === 'google' ? conv.origemCampanhaId : null;
      let conta: ContaDoLead;
      try {
        conta = await contaGoogleDoLead(base, serviceKey, user.supabaseUserId, campanhaGoogleId);
      } catch (e) {
        // O lead QUENTE não tem segunda chance: sem resposta do Supabase,
        // sobe na ativa a avisar — melhor que não subir nada.
        conta = { customerId: null, origem: 'ativa', aviso: `conta do anúncio ilegível (${e instanceof Error ? e.message : 'erro'})` };
      }
      if (conta.aviso) {
        console.warn(`[google-conv] ⚠️ lead ${leadPhone} vai para a conta ATIVA — ${conta.aviso}. Se veio de anúncio de outra conta, o Google não vai casar.`);
      }

      const resp = await fetch(`${base}/functions/v1/upload-lead-conversion`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
        },
        body: JSON.stringify({
          user_id: user.supabaseUserId,
          phone: leadPhone,
          conversion_action_name: WhatsappService.QUALIFIED_CONVERSION_ACTION,
          // Só a conta resolvida pela campanha vai no pedido; sem ela, a
          // function usa a ativa (e avisa também do lado de lá).
          ...(conta.origem === 'campanha' && conta.customerId ? { customer_id: conta.customerId } : {}),
          ...clique,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (data?.ok) console.log(`[google-conv] Lead enviado à conta ${data.customer_id ?? '?'} (${conta.origem === 'campanha' ? 'a da campanha' : 'a ATIVA'}; lead ${leadPhone}${clique.gclid || clique.gbraid || clique.wbraid ? ', com o clique do anúncio' : ''})`);
      else console.warn(`[google-conv] Lead não enviado (lead ${leadPhone}):`, data?.error ?? data?.partial_failure_error ?? resp.status);
    } catch (e) {
      console.error('[google-conv] erro inesperado ao enviar conversão:', e);
    }
  }

  private async notifyVendor(
    contact: string,
    lead: string,
    summary: string,
    transport: ReturnType<typeof resolveTransport>,
    ensaio = false,
  ): Promise<string> {
    // Texto em resultado.ts: a linha "Contato:" é o que a resposta citada do
    // vendedor usa para achar o lead, então o formato mora junto de quem o lê.
    const text = montarAvisoAoVendedor(lead, summary, ensaio);
    await transport.sendText(contact, text).catch((e) =>
      console.error('[whatsapp] falha ao notificar vendedor:', e),
    );
    return text;
  }

  /** Transporte da conversa: no ensaio do simulador, só registra — nada sai. */
  private transporte(config: { transport: string; transportConfig: unknown }, msg: InboundMessage) {
    return msg.ensaio
      ? new LogTransport()
      : resolveTransport(config.transport, config.transportConfig as Record<string, unknown>);
  }
}


// Credita o saldo pré-pago quando o Asaas confirma que uma recarga foi paga
// (chamado pelo webhook — ver whatsapp.routes.ts). Idempotente: cobrança que
// já estiver PAID é ignorada (o Asaas pode reenviar o mesmo evento).
export async function creditPaidRecharge(asaasPaymentId: string): Promise<void> {
  const charge = await prisma.whatsappCharge.findUnique({ where: { asaasPaymentId } });
  if (!charge) {
    console.warn(`[whatsapp:billing] webhook Asaas: cobrança ${asaasPaymentId} não encontrada`);
    return;
  }
  if (charge.status === 'PAID') return; // já processado (reenvio do webhook)

  // updateMany com status atual no WHERE — evita creditar 2x se o Asaas
  // reenviar o evento quase ao mesmo tempo (só uma chamada "ganha" o PENDING).
  // pendingKey: null libera o slot do índice único parcial — sem isso, o
  // usuário+negócio nunca mais conseguiria gerar outra recarga depois da primeira.
  const claimed = await prisma.whatsappCharge.updateMany({
    where: { asaasPaymentId, status: 'PENDING' },
    data: { status: 'PAID', pendingKey: null },
  });
  if (claimed.count !== 1) return;

  // Credita o saldo do NEGÓCIO certo — a cobrança já carrega o businessId
  // gravado no momento em que foi criada (ver ensureRechargeCharge), então o
  // webhook credita sempre o negócio que efetivamente gerou a cobrança,
  // mesmo que a conta tenha vários negócios em paralelo.
  await prisma.whatsappConfig.update({
    where: { userId_businessId: { userId: charge.userId, businessId: charge.businessId } },
    data: { prepaidMessagesRemaining: { increment: charge.messagesGranted } },
  });
  console.log(`[whatsapp:billing] recarga confirmada: +${charge.messagesGranted} mensagens (userId ${charge.userId}, negócio ${charge.businessId}, pagamento ${asaasPaymentId})`);
}
