# WhatsApp oficial (Cloud API) para medir a conversa — levantamento de 18/11/2026

Objetivo: os números **(92) 99261-4358** (Samel) e **(92) 99211-3459** (geral) continuam atendidos por pessoas no app WhatsApp Business. O sistema só **lê** as mensagens que chegam, reconhece o código que o site põe na 1ª mensagem (`(ref. SAM-G-<campanha>~<código>)`) e manda a conversão "conversa iniciada" ao Google Ads com o gclid do clique. **Não envia nada.**

> **Grau de certeza.** A rede da sessão bloqueou `developers.facebook.com` e `business.whatsapp.com`: não consegui ler as páginas oficiais da Meta. O que está marcado ✅ tem fonte oficial ou mais de uma fonte independente; ⚠️ vem de revendedor (BSP) ou do que eu sabia até jun/2026 — **conferir antes de decidir**. Links no fim.

## Resposta curta

| Pergunta | Resposta |
|---|---|
| O número pode continuar no app WhatsApp Business? | **Sim, pela "coexistência"** (lançada em 2025): o mesmo número fica no app do celular **e** na Cloud API. O Brasil estava no grupo inicial. ⚠️ |
| Custo para só receber | **Zero.** A Meta cobra por **template enviado** (desde 01/07/2025). Receber mensagem não é cobrado. ✅ / ⚠️ ver nota de out/2026 |
| O atendente responde pelo app — o sistema fica sabendo? | Sim: a resposta do app chega no webhook como **eco** (`smb_message_echoes`). ✅ |
| O que muda no celular | Aparelhos vinculados: até 4, só os oficiais (WhatsApp Web/desktop). Pode ser preciso vincular de novo. Alguns recursos ficam limitados (⚠️ mensagens temporárias e "visualização única" costumam ser desligadas; grupos não passam pela API). |
| Trabalho no código | **Pequeno**: quase toda a cadeia já existe. Falta o **receptor do webhook oficial** e um **modo "só medir"**. Estimativa: 1 PR médio no `meta-ads-agent` + 1 linha de configuração no `google-ads-agent`. |

## 1. Requisitos

**Do número / do app**
- App **WhatsApp Business** (não o comum) atualizado — versão mínima citada: **2.24.17**. ⚠️
- Número já em uso no app há algum tempo, com conversas; país suportado (Brasil ✅ no grupo inicial, segundo revendedores ⚠️).
- O app do celular precisa ser aberto periodicamente (a Meta desfaz a coexistência de número parado — ⚠️ pelo que eu sabia, ~14 dias sem abrir).

**Da conta Meta**
- Um **Portfólio empresarial** (Business Manager) da Amazon Seguros, com a **conta do WhatsApp Business (WABA)** criada durante o cadastro.
- **Verificação da empresa**: não é obrigatória para começar, mas sobe limites e evita bloqueio; recomendável (CNPJ). ⚠️
- **Um app Meta separado do "AdGenius"** (o `976210158289852`). Motivo: o App Review do AdGenius está em andamento e usa a conta do revisor; misturar o produto WhatsApp nele muda o que o revisor vê. Um app só para a Amazon Seguros, tipo "Empresa", com o produto WhatsApp.
- Permissões `whatsapp_business_messaging` e `whatsapp_business_management`. Para atender **os números da própria empresa dona do app**, o acesso padrão basta, sem App Review. ⚠️ (vale para app que serve só ao próprio portfólio; servir números de clientes do AdsGenius exigiria virar *Tech Provider* — outra conversa)

**O ponto que pode travar — como se faz a coexistência**
- A coexistência é ativada pelo **Cadastro incorporado (Embedded Signup)**: na hora de escolher o número, opta-se por "conectar o app WhatsApp Business existente", e o celular mostra um QR para confirmar.
- Fontes de revendedor dizem que esse fluxo é oferecido por **Tech Providers / parceiros (BSP)**. ⚠️ Não confirmei se um desenvolvedor direto consegue fazer só com o próprio app.
- Dois caminhos, então:
  - **A — por um BSP que ofereça coexistência** (360dialog, Twilio, Gupshup, Zenvia, Blip…): o BSP faz o cadastro e repassa o webhook para o nosso backend. Mais simples; mensalidade do BSP (tipicamente US$ 0–50/mês por número — ⚠️ conferir o plano).
  - **B — o app próprio vira Tech Provider** (cadastro gratuito na Meta, exige verificação da empresa) e o nosso backend roda o Embedded Signup. Sem mensalidade, mais trabalho de configuração e mais um processo na Meta.
  - **Recomendação: A** para os dois números da Amazon Seguros. B só faz sentido se o AdsGenius for oferecer isso aos clientes.

## 2. Custo

- **Receber: grátis.** ✅ A cobrança é por **template** entregue (marketing, utilidade, autenticação), desde 01/07/2025.
- Responder dentro de 24 h ("serviço") era grátis em 2025. Uma fonte de BSP (Zenvia) diz que a partir de **01/10/2026** as respostas de serviço pela API passariam a ser cobradas a preço de utilidade. ⚠️ **Não confirmado na Meta — e não nos afeta**: o desenho aqui não envia nada, e o que o atendente responde **pelo app** não passa pela cobrança da API.
- Templates no Brasil (só para referência, se um dia enviar): marketing ≈ US$ 0,06–0,07, utilidade ≈ US$ 0,007–0,008 por mensagem. ⚠️ (duas fontes de terceiros divergem)
- Número/conta: sem custo na Meta. Custo real = mensalidade do BSP no caminho A.

## 3. Riscos e cuidados

- **A Evolution (Baileys) precisa sair do número.** É conexão não oficial, ocupa um dos aparelhos vinculados e é o maior risco de banimento. Desconectar as instâncias antes da coexistência (a auditoria de 18/11 já recomenda).
- **Desfazer:** a coexistência pode ser desligada pelo próprio app (o número volta a ser só do app). ⚠️
- **O código pode ser apagado pelo cliente.** O código vai no texto pronto da mensagem; quem edita antes de enviar perde o rastreio. Um BSP relata que, em fluxos assim, a maioria das mensagens chega sem o código. ⚠️ Por isso a medida certa é **comparar**: toques no botão (ação "Clique WhatsApp") × conversas com código × conversas sem código. A API mostra o tamanho real do buraco — hoje ninguém sabe.
- **Mensagem de anúncio do Meta (clique para WhatsApp)** chega com o objeto `referral` (com `ctwa_clid`) — a origem Meta vem de graça, sem depender do código. ✅ (o código já lê isso no formato da Evolution; precisa ler no formato oficial)
- **Prazo do Google:** conversão por gclid só é aceita até **90 dias** depois do clique ✅ — irrelevante aqui, porque a conversa nasce minutos depois.

## 4. O que já existe e o que falta no código

Já funciona hoje (do clique ao Google):
1. Site grava código ↔ gclid no `POST /api/clique` (`clique.routes.ts`) e põe `~código` na mensagem (`site.js`).
2. O backend lê `(ref. SAM-G-<campanha>~<código>)` (`origem.ts`), acha o gclid (`clique.ts`) e descobre a conta do Google pela campanha (`conta.google.ts`).
3. `upload-lead-conversion` (Supabase) sobe a conversão com gclid na conta certa, conferindo a posse.

Falta:

| # | O quê | Onde | Tamanho |
|---|---|---|---|
| 1 | **Receptor do webhook oficial**: `GET` (verificação `hub.verify_token`) e `POST` (assinatura `X-Hub-Signature-256` com o App Secret do app novo, sobre o corpo bruto — o mesmo esquema que já existe em `/api/mcp/webhook`) | nova rota `/api/whatsapp/oficial/webhook` | pequeno |
| 2 | **Transporte oficial** `MetaCloudTransport.parseInbound`: `messages` → `InboundMessage` (texto, `from`, `timestamp`, `referral.ctwa_clid`), `smb_message_echoes` → `fromMe`. `sendText` **sempre** recusa (não existe envio neste modo) | `transport.ts` (o `case 'meta'` já está reservado) | pequeno |
| 3 | **Número → negócio**: cada `phone_number_id` aponta para (usuário, negócio) | campo novo em `WhatsappConfig` (migration idempotente) | pequeno |
| 4 | **Modo "só medir"**: abre a conversa (origem, código, gclid) sem roteiro e sem aviso ao vendedor; dispara **uma** conversão por conversa com a ação nova "Conversa WhatsApp" | `whatsapp.service.ts` | médio — é a parte que exige cuidado (não pode cair no roteiro nem no handoff) |
| 5 | **Relatório**: toques no botão × conversas com código × sem código, por campanha | o `funil-por-campanha` já agrupa por campanha; acrescentar "com/sem código" | pequeno |
| 6 | Criar a ação **"Conversa WhatsApp"** na conta 728 como **secundária** por 2–4 semanas, comparar com "Clique WhatsApp", e só então trocar a principal | Google Ads (tela) | decisão do Luiz |

O item 6 é o que evita a **contagem dupla**: as duas ações como principais fariam o Google otimizar para o mesmo lead duas vezes.

## 5. Ordem sugerida

1. Merge da auditoria de 18/11 (trava de envio + correções).
2. Luiz desconecta a Evolution dos dois números e suspende o serviço da Evolution no Render.
3. Luiz escolhe o BSP (ou Tech Provider) e faz o cadastro com coexistência do número **geral** primeiro — o de menor risco.
4. PR do receptor + modo "só medir" (itens 1–5), em produção com a ação nova como secundária.
5. Duas semanas de dados → decidir a ação principal → repetir para o número da Samel.

## Fontes

- Coexistência (página oficial, não lida por bloqueio de rede): https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
- Webhooks de coexistência / `smb_message_echoes`, 20 msg/s, versão 2.24.17: https://docs.360dialog.com/partner/waba-management/whatsapp-coexistence/coexistence-webhooks e https://developers.telnyx.com/docs/messaging/whatsapp/coexistence/webhooks
- Aparelhos vinculados na coexistência: https://github.com/tulir/whatsmeow/issues/916
- Países e histórico de 6 meses (BSP): https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/
- Preço por mensagem desde 01/07/2025: https://developers.facebook.com/docs/whatsapp/pricing ; valores Brasil (terceiros): https://newbyte.net.br/en/blog/precificacao-do-whatsapp-business-api , https://talkall.com.br/en/novidades/tarifas-whatsapp-2026
- Mudança de out/2026 citada pela Zenvia (não confirmada): https://zenvia.movidesk.com/kb/en/article/600343/frequently-asked-questions-new-whatsapp-business-pricing-rules-2
- Prazo de 90 dias da importação offline: https://support.google.com/google-ads/answer/7012522
- Código apagado pelo cliente (relato de BSP): https://feedback.sleekflow.io/sleekflow-product-requests/p/native-google-ads-gclid-capture-offline-conversion-upload-for-whatsapp-journeys
