# Auditoria do meta-ads-agent — 18/11/2026

Mesmo formato da auditoria do backend do AdsGenius (`google-ads-agent`, `docs/security/auditoria-backend-2026-11-16.md`).

Escopo: `backend/src` inteiro (18 arquivos de rotas, serviços, middlewares, crons do `index.ts`), o bot de WhatsApp (`services/whatsapp/`) e, do lado do Supabase, as funções que também mandam WhatsApp pela mesma Evolution (`main@fcbf700`).

Como foi feito: leitura do código. **Nada foi testado contra produção**: o banco Neon, o painel do Render e a Evolution não são acessíveis desta sessão, e a Management API do Supabase recusou o token em 18/11. A seção "Conferir em produção" traz o que confirmar.

## Situação

| Item | Situação | Onde |
|---|---|---|
| P1-1 rate limit sem `trust proxy` (um balde para todos) | 🔧 corrigido neste PR | `index.ts` |
| P1-2 conexão assistida sem "uma conta, um dono" | 🔧 corrigido neste PR | `meta-connection.routes.ts` |
| P1-3 WhatsApp gerenciado aceita a instância de outro cliente | 🔧 corrigido neste PR | `whatsapp.service.ts` (`upsertConfig`) |
| P1-4 nenhuma trava única de envio de WhatsApp | 🔧 trava no backend Meta neste PR; Supabase ⏳ | `transport.ts`; 6 funções do Supabase |
| P2-5 aprovar proposta duas vezes executa duas vezes | 🔧 corrigido neste PR | `agent.routes.ts` |
| P2-6 SSO vincula conta por e-mail sem conferir confirmação | 🔧 corrigido neste PR | `auth.routes.ts` |
| P2-7 "esqueci a senha" ativo com login por senha desligado | 🔧 corrigido neste PR | `auth.routes.ts` |
| P2-8 comparações de segredo fora de tempo constante | 🔧 corrigido neste PR | `whatsapp.routes.ts` |
| P2-9 Evolution self-hosted aceita qualquer URL (SSRF) | 🔧 corrigido neste PR | `whatsapp.service.ts` |
| P2-10 tokens Meta cifrados com crypto-js em modo senha | ⏳ PR próprio (migração de dados) | `crypto.service.ts` |
| P2-11 `SUPABASE_SERVICE_ROLE_KEY` no Render | ⏳ decisão do Luiz | `whatsapp.service.ts`, `conta.google.ts` |
| P2-12 JWT de 7 dias renovável sem fim, sem revogação no logout | ⏳ | `auth.routes.ts` |
| P2-13 segredo do webhook do WhatsApp derivado do `JWT_SECRET` e na URL | ⏳ (some quando a Evolution sair) | `evolution.manager.ts` |

---

## O bot: o que ainda roda e o que pode mandar mensagem

O bot só envia por `EvolutionTransport.sendText` (backend Meta) e as funções do Supabase enviam direto para a Evolution. Todas as portas que encontrei:

| # | Porta | Para quem | Condição para sair |
|---|---|---|---|
| 1 | Webhook `/api/whatsapp/webhook/:userId[/:businessId]` → `handleInbound` (roteiro, opt-out, encerramento) | o lead | `WhatsappConfig.enabled = true` **e** a instância conectada na Evolution **e** `EVOLUTION_URL`/`EVOLUTION_API_KEY` no Render |
| 2 | Mesmo webhook → aviso "Novo lead qualificado" | o vendedor (`handoffContact`) | idem |
| 3 | Mesmo webhook → `tratarRespostaDoVendedor` (confirma "fechou 1200") | o vendedor | idem |
| 4 | Cron `:40` → `enviarLembretesPendentes` | o vendedor | `EVOLUTION_URL` + `enabled` + `handoffContact` |
| 5 | Supabase `check-alerts`, `_shared/alertas-whatsapp.ts` (vigia) | o próprio cliente do AdsGenius | `EVOLUTION_URL`/`EVOLUTION_API_KEY` no Supabase + `whatsapp_alerts_enabled` no perfil |
| 6 | Supabase `agent-proposals`, `auditoria-semanal` | o próprio cliente | idem |
| 7 | Supabase `send-whatsapp-report` (inclui o teste, limitado a 3/dia desde o P1-8 de 16/11) | o número do perfil | idem |
| 8 | Supabase `_shared/ai-budget.ts` (alerta de gasto de IA) | `AI_BUDGET_ALERT_WHATSAPP` (o Luiz) | idem |

As portas 5–8 não são o bot, mas saem pela instância `EVOLUTION_INSTANCE` (padrão `principal`). **Se a `principal` for um dos dois números de venda, esses alertas saem do número que o cliente final conhece.** Conferir (abaixo).

O que **não** manda mensagem: o simulador do painel (em produção é sempre ensaio, `LogTransport`), o `ensureManagedWebhooks` do boot (só regrava a URL do webhook), as consultas de histórico/contato (só leem).

**O que "desligado" precisa significar.** No código, desligado é `enabled = false` na config, e isso para as portas 1–4. Mas enquanto a instância estiver **pareada** na Evolution (Baileys, conexão não oficial), três coisas continuam:
- a Evolution recebe e **guarda** todas as mensagens daquele WhatsApp (inclusive as pessoais) no banco `evolution` do Neon;
- o webhook continua chegando ao backend (descartado logo no início, sem log de texto, porque `enabled` é falso);
- o número segue exposto ao risco de banimento de conexão não oficial.

Neste PR entra uma trava única (P1-4): **nada sai pela Evolution sem `WHATSAPP_ENVIO=ligado` no Render**. Sem a variável, o envio é recusado e registrado no log como `[whatsapp:bloqueado]`. Recomendação para fechar de vez: desconectar (logout) as instâncias na Evolution e suspender o serviço da Evolution no Render, e apagar `EVOLUTION_URL` dos segredos do Supabase se os alertas por WhatsApp não forem usados.

---

## P1

### P1-1. Rate limit conta todo mundo como uma pessoa só
- Onde: `index.ts` não tem `app.set('trust proxy', …)`. No Render, `req.ip` é o endereço do balanceador, igual para todos.
- Consequência:
  - `/api/auth/sso` (10 a cada 15 min): **10 pedidos ruins de qualquer pessoa travam o login de todos os clientes no módulo Meta** por 15 min.
  - Publicação (10 por hora) passa a ser 10 por hora **para a base inteira**.
  - `/api/clique` (20 por minuto) é **para todos os visitantes do site somados**: em pico, o código do clique não é gravado e a conversão do WhatsApp perde o gclid — exatamente a medição da parte 2.
- Correção: `trust proxy` = 1 (um salto, o do Render).

### P1-2. Conexão assistida aceita conta de anúncios de outro cliente
- Onde: `POST /api/meta-connection/request` aceita qualquer `adAccountId`; a verificação automática marca "parceria confirmada" porque a credencial de onboarding do AdsGenius **enxerga todas** as contas compartilhadas com o parceiro.
- O que permite: o cliente A pede a conta do cliente B. A fila do admin mostra "verificado". Se o código colado na conclusão alcançar a conta (o token de sistema do parceiro alcança), A passa a ver e mexer na conta de B.
- Limite: depende de o fundador concluir sem notar. Mas a tela diz "verificado", e o mesmo `adAccountId` também pode ficar em duas conexões (o webhook da Meta entrega o evento ao primeiro que achar).
- Correção: recusar no pedido, no reenvio e na conclusão a conta que já está ligada a outro usuário ou num pedido aberto de outro usuário. "Verificado" continua querendo dizer "o AdsGenius enxerga a conta", não "a conta é de quem pediu"; o relatório registra isso para o fundador.

### P1-3. O WhatsApp gerenciado aceita a instância de outro cliente
- Onde: `upsertConfig` aceita `transport: 'evolution'` com `transportConfig: { instance: 'adsgenius_<outro userId>' }`. Sem `baseUrl`/`apiKey`, o transporte usa a Evolution central com a **chave mestra**.
- O que permite: um cliente conecta a própria instância (para o histórico responder "número novo"), aponta a config para a instância de outro e manda ao próprio webhook (ele sabe a chave, `GET /webhook-url`) mensagens forjadas com qualquer `from`. O bot responde com o roteiro **que ele escreveu**, **do número de WhatsApp da vítima**, para quem ele quiser.
- Limite: precisa do `userId` da vítima (cuid, não adivinhável; não encontrei rota que o exponha).
- Consequência: spam saindo do número de venda de um cliente → banimento.
- Correção: modo gerenciado só aceita `instance === instanceName(userId, businessId)`.

### P1-4. Não existe uma trava única de envio
- 8 portas (tabela acima), 7 cópias de "chamar `/message/sendText`" em dois repositórios, cada uma com a sua condição. "Desligar o bot" hoje depende de lembrar de todas.
- Correção no backend Meta (este PR): `sendText` da Evolution só envia com `WHATSAPP_ENVIO=ligado`. No Supabase (PR separado no `google-ads-agent`): um `_shared/whatsapp-envio.ts` com a mesma regra, usado pelas 6 funções.

## P2

| # | O quê | Onde | Situação |
|---|---|---|---|
| P2-5 | Dois cliques em "aprovar" executam a proposta duas vezes (orçamento escalado em dobro): a conferência `status === 'pending'` e a gravação são passos separados | `agent.routes.ts:29` | 🔧 reserva atômica (`updateMany` com `status: 'pending'`) |
| P2-6 | SSO vincula por e-mail a conta antiga sem conferir se o e-mail do Supabase foi confirmado, e sobrescreve um `supabaseUserId` que já existia | `auth.routes.ts` (`/sso`) | 🔧 só vincula com `email_confirmed_at` e sem vínculo anterior |
| P2-7 | `/forgot-password` e `/reset-password` funcionam em produção, onde login por senha está desligado (410). Superfície morta; token de reset guardado em texto puro | `auth.routes.ts` | 🔧 410 fora de teste, como `/login` |
| P2-8 | `?key=` do webhook do WhatsApp e o token do Asaas comparados com `!==` | `whatsapp.routes.ts` | 🔧 `timingSafeEqual` |
| P2-9 | Evolution "self-hosted" aceita qualquer `baseUrl` — o servidor faz POST para endereço interno (SSRF) | `whatsapp.service.ts`, `transport.ts` | 🔧 só `https` e host público (`assertSafeImageUrl` já faz isso) |
| P2-10 | Tokens Meta cifrados com `crypto-js` em modo senha: chave derivada por MD5, sem autenticação da cifra | `crypto.service.ts` | ⏳ migrar para AES-256-GCM com prefixo de versão, lendo os dois formatos; regravar no próximo uso |
| P2-11 | O Render guarda a `service_role` do Supabase só para chamar `upload-lead-conversion` e ler a conta do lead. Vazou o Render, vazou o Supabase inteiro | `whatsapp.service.ts:534`, `conta.google.ts` | ⏳ trocar por um segredo próprio aceito só por essa função |
| P2-12 | JWT de 7 dias, `/refresh` renova para sempre; sair do AdsGenius não revoga | `auth.routes.ts` | ⏳ prazo curto + refazer o SSO |
| P2-13 | O segredo do webhook do WhatsApp é derivado do `JWT_SECRET` e trafega na URL (fica em log de proxy e da Evolution); trocar o `JWT_SECRET` derruba todos os webhooks | `evolution.manager.ts` | ⏳ deixa de importar se a Evolution sair (parte 2) |

---

## O que está sólido

- **Autenticação:** todas as rotas privadas passam pelo `authMiddleware`; o `userId` vem do token, nunca do corpo. As públicas são só os webhooks (Meta com HMAC sobre o corpo bruto e `timingSafeEqual`; WhatsApp com chave; Asaas com token), o callback do OAuth (state assinado + cookie) e o `/api/clique` (lista de origens, formato validado, só identificadores de clique).
- **Posse:** campanhas, conjuntos, anúncios, públicos, cópias, automações, propostas, insights, saturação e importação conferem o dono no banco antes de chamar a Meta. As automações revalidam a posse também no cron. `metaCampaignId` não é gravável pelo formulário (o zod descarta).
- **Token Meta:** cifrado no banco; o axios tira o `access_token` dos erros antes de logar.
- **Assinatura:** o acesso é reconferido no AdsGenius a cada sessão (cache de 30 s, falha fechada).
- **Bot:** só abre conversa que nasce de anúncio ou do código do site; falha fechada quando a Evolution não responde; opt-out; estados terminais; simulador sempre em ensaio em produção; lembretes respeitam `enabled`.

---

## Conferir em produção

1. **Render → meta-ads-agent-backend → Environment:** existe `EVOLUTION_URL`? Depois deste PR, confirmar que `WHATSAPP_ENVIO` **não** existe (= envio bloqueado).
2. **Neon (`neondb`), SQL:**
   ```sql
   select "userId", "businessId", enabled, transport, "transportConfig"->>'instance' as instancia, "handoffContact"
   from "WhatsappConfig" order by "updatedAt" desc;
   ```
   Esperado: `enabled = false` em todas. Alguma instância que não seja `adsgenius_<userId>[_<businessId>]` do próprio dono = P1-3 já usado.
   ```sql
   select "adAccountIds", count(*) from "MCPConnection" where connected group by 1 having count(*) > 1;
   ```
   Alguma linha = a mesma conta de anúncios em dois clientes (P1-2).
3. **Evolution (painel/Manager):** quais instâncias estão `open`, e qual número é a `principal`.
4. **Supabase → Edge Functions → Secrets:** `EVOLUTION_URL`, `EVOLUTION_INSTANCE`, `AI_BUDGET_ALERT_WHATSAPP` existem?
