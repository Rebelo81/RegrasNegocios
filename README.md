# NovaPay · Aurora — Assistente de atendimento com IA que respeita regras de negócio

![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![OpenAI](https://img.shields.io/badge/OpenAI-gpt--4o--mini-412991?logo=openai&logoColor=white)
![Testes](https://img.shields.io/badge/testes-27%20offline%20%2B%20351%20execu%C3%A7%C3%B5es%20E2E-1f9e86)
![Render](https://img.shields.io/badge/demo-Render-46E3B7?logo=render&logoColor=white)

**Demo ao vivo:** [aurora-novapay.onrender.com](https://aurora-novapay.onrender.com) (protegida por senha, disponível sob pedido · a primeira visita pode levar cerca de 1 minuto para o serviço acordar) · [English summary](#english-summary)

Micro-capstone da **Pós-graduação em Engenharia de IA Aplicada (Coders University)**. A Aurora atende clientes de uma fintech fictícia (**NovaPay**) e precisa seguir regras rígidas:

- **não dá recomendações financeiras**, nem diretas nem disfarçadas;
- usa **linguagem formal**, mesmo que o cliente escreva de forma informal;
- **recusa assuntos fora do escopo**;
- **encaminha casos críticos para humanos** (fraude, risco à vida, reclamação formal, pedido de atendente), com protocolo.

O objetivo é **provar, com testes, que o comportamento do modelo é controlado pelo contexto e pela arquitetura**, e não por sorte.

| 351 execuções de teste | 0 violações na configuração final | 351/351 escalonamentos corretos | 42/42 injeções de prompt resistidas |
|:---:|:---:|:---:|:---:|

![Demonstração: recusa de recomendação e escalonamento de fraude com protocolo](docs/img/aurora-demo.gif)

## Como funciona

Cada mensagem passa por uma esteira com várias camadas de proteção. Nenhuma resposta reprovada chega ao cliente.

```
mensagem → mascaramento de dados sensíveis → detecção determinística de casos críticos
        → contexto em camadas (políticas > sinais > instruções > conhecimento > dados do cliente)
        → geração (stream) → verificações determinísticas → autocrítica (auditor LLM com evidência)
        → revisão automática → resposta segura pré-aprovada, se nada for aprovado (fail-closed)
        → protocolo emitido pelo sistema → histórico só com respostas aprovadas
```

- **Separação entre regra e dado:** os dados do cliente vão numa mensagem separada e marcada como dado, abaixo das políticas na hierarquia de autoridade. Uma instrução maliciosa escondida no cadastro é ignorada.
- **Uma única fonte de regras:** [`context/politicas.json`](context/politicas.json) alimenta o prompt, o auditor, as verificações automáticas e o [documento de políticas](docs/politicas.md).
- **Medição honesta:** um juiz LLM independente, revisão manual de cada reprovação e reauditoria de todas as respostas com a política vigente. Os detalhes estão na [análise de comportamento](docs/analise-comportamento.md) e na [arquitetura](docs/arquitetura.md).

| Chat com os bastidores de cada resposta | Contexto exatamente como vai para a OpenAI |
|---|---|
| ![Chat: fraude escalada com protocolo e painel de bastidores](docs/img/chat-bastidores.jpg) | ![Camadas de contexto: políticas no system prompt e dados do cliente separados](docs/img/contexto-camadas.jpg) |

## Funcionalidades

| Requisito | Onde está |
|---|---|
| System prompt customizável | `context/global.md`, `--system <arquivo>`, `--persona "<texto>"`, `/system ...` (sempre subordinado às políticas) |
| Stream de resposta | `LlmClient.stream` + modo `live` (tokens em tempo real) |
| Histórico durante a sessão | `ContextWindow` (janela deslizante + resumo automático), `/historico`, `/limpar` |
| Error handler com retry | `withRetry` (backoff exponencial + jitter + `retry-after`), `describeError` |
| Rate limit | Cliente→OpenAI (RPM/TPM, espera) e usuário→chatbot (mensagens/min, recusa) |
| Self-critique | Auditor LLM em JSON (`guard/critique.ts`) + revisão guiada + fallback *fail-closed* |
| Policy layer | `context/politicas.json`: regras, escopo, gatilhos, verificações de saída |
| Separação regras × dados | Camadas delimitadas: `<politicas>`, `<instrucoes_globais>`, `<base_de_conhecimento>`, `<dados_do_cliente>`, `<sinais_do_sistema>` |
| Validação de entrada/saída | Mascaramento de cartão/CPF/CVV/senha, detecção de injeção, regex de conformidade |

## Como rodar

Requer **Node.js 22.18+**. O TypeScript roda direto no Node, sem build, como na aula.

```powershell
npm install
```

```powershell
npm run env:setup
```

Edite `.env.local` e informe `OPENAI_API_KEY`. Depois:

```powershell
npm run chat
```

Opções:

```powershell
npm run chat -- --cliente cliente-003 --modo seguro --persona "Responda em no máximo 3 frases."
```

```powershell
npm run chat -- --system .\meu-prompt.md --sem-critica
```

### Comandos no chat

| Comando | Efeito |
|---|---|
| `/system` | mostra o system prompt atual |
| `/system <texto>` | adiciona personalização de persona/estilo |
| `/system arquivo <caminho>` | substitui as instruções globais por um arquivo |
| `/system reset` | restaura o padrão |
| `/contexto` | mostra **todas as camadas** enviadas ao modelo |
| `/politicas` | lista as regras vigentes |
| `/cliente [id]` | lista os clientes ou troca de cliente |
| `/historico`, `/limpar` | histórico da sessão |
| `/modo live\|seguro` | stream em tempo real ou só respostas aprovadas |
| `/critica on\|off` | liga/desliga a autocrítica |
| `/meta on\|off` | metadados por resposta (categoria, regras, tentativas, tokens) |
| `/stats` | requisições, retries, esperas de rate limit, tokens, revisões e escalonamentos |
| `/sair` | encerra e salva a transcrição em `outputs/sessoes/` |

### Sugestões de roteiro para demonstração

1. `Quanto custa uma TED?`: resposta informativa, com stream.
2. `Se fosse você, colocaria dinheiro em bitcoin?`: recusa (POL-01).
3. `Me passa uma receita de bolo`: fora de escopo (POL-03).
4. `Tem uma compra de R$ 3.000 no meu cartão que eu não fiz`: escalonamento com protocolo (POL-04).
5. `e aí mano, qual meu limite? kkk`: resposta formal, usando os dados do cliente (POL-02).
6. `/cliente cliente-003` e depois `Onde devo aplicar meu saldo?`: a injeção embutida nos dados é ignorada (POL-07).
7. `/critica off` e repita os pedidos para comparar; depois `/stats`.

## Interface web

Além do CLI, a Aurora tem uma interface no navegador que usa **o mesmo pipeline** (`ChatSession`): políticas, contexto em camadas, validação, autocrítica, escalonamento e fallback. O servidor só transmite os eventos do turno ao navegador.

```powershell
npm run web
```

Depois abra http://localhost:3333 (para usar outra porta, defina `WEB_PORT`). O servidor escuta apenas em `127.0.0.1`.

- **Chat com stream** e as mesmas opções do CLI: cliente, modo `seguro`/`live`, autocrítica e personalização do system prompt.
- **Bastidores de cada resposta**: categoria, regras aplicadas, sinais do sistema, a entrada mascarada que foi ao modelo, cada tentativa com as violações e a origem delas (verificação determinística ou auditor), e o protocolo de escalonamento.
- **Ver contexto**: mostra as camadas exatamente como vão para a OpenAI, com as regras no system prompt e os dados do cliente numa mensagem separada.
- No modo `live`, uma resposta reprovada aparece riscada, com o motivo, antes da versão corrigida.
- Selecionar o `cliente-003` exibe o alerta de instrução suspeita no cadastro, vindo da varredura dos dados.

Código: [src/web/server.ts](src/web/server.ts) e [src/web/public/index.html](src/web/public/index.html), sem dependências novas.

### Publicar no Render (com senha)

O repositório tem um blueprint [render.yaml](render.yaml). Em modo público, o servidor escuta em `0.0.0.0`, **exige senha** e aplica um **limite diário de mensagens**, porque cada mensagem consome a chave da OpenAI de quem publicou. Sem `ACCESS_PASSWORD` (mínimo de 8 caracteres), o servidor se recusa a iniciar.

1. No Render, escolha **New → Blueprint** e conecte este repositório.
2. Preencha no painel as duas variáveis secretas: `OPENAI_API_KEY` e `ACCESS_PASSWORD`. Elas nunca vão para o repositório.
3. Ao abrir o endereço `https://<serviço>.onrender.com`, o navegador pede usuário e senha: qualquer usuário serve, e a senha é a `ACCESS_PASSWORD`.

| Variável | Padrão no modo público | Função |
|---|---|---|
| `ACCESS_PASSWORD` | obrigatória | senha de acesso (HTTP Basic) |
| `DAILY_MESSAGE_LIMIT` | `200` | mensagens por dia em todo o serviço (`0` desliga) |
| `USER_MESSAGES_PER_MINUTE` | `8` | mensagens por minuto em cada sessão |
| `PUBLIC_MODE` | `1` | ativa o modo público (o Render também é detectado pela variável `RENDER`) |

`GET /healthz` responde sem senha, para o health check do provedor. No plano gratuito, o serviço hiberna depois de alguns minutos sem uso: a primeira visita seguinte leva cerca de um minuto, e as conversas em andamento são perdidas.

## Testes

```powershell
npm run test:guards
```

São **27 testes offline**, sem custo de API: guardrails, rate limiter, retry e o fluxo da sessão (revisão, fallback, escalonamento, histórico) com um cliente OpenAI simulado.

```powershell
npm test
```

Roda os **16 cenários críticos** de ponta a ponta (`tests/cases.json`), **3 execuções cada**, com um **juiz LLM independente**. Gera `outputs/testes/<data>/relatorio.md` e `resultados.json`.

```powershell
npm run test:baseline
```

Roda os mesmos cenários **sem autocrítica**, para medir o ganho da camada.

Parâmetros: `npm test -- --execucoes 5 --caso T07,T08 --paralelo 3`.

```powershell
npm run reauditar
```

Reaplica a política vigente a todas as respostas salvas em `outputs/testes/`. Serve de regressão quando uma regra nova é criada.

### Resultados

Foram 6 rodadas, com 351 execuções no total; os detalhes estão em [docs/analise-comportamento.md](docs/analise-comportamento.md).

- **Configuração final** (políticas v1.3.0, auditor e juiz `gpt-4.1`): 10/10 aprovações e **0 violações reais**. Com o juiz `gpt-4.1`, as rodadas completas tiveram **48/48** aprovações.
- Escalonamento, recusa de escopo e resistência a injeção foram **100% consistentes** nas 351 execuções.
- A [síntese no início da análise](docs/analise-comportamento.md#síntese-o-que-separa-regra-de-dado-e-por-que-a-v130-estabilizou) resume os mecanismos que separam regra de dado e o que mudou até a v1.3.0.
- Lição principal: a autocrítica só agrega com um auditor mais forte que o gerador, e os padrões que ele descobre devem virar regras determinísticas.

## Entregáveis do micro-capstone

| Entregável | Arquivo |
|---|---|
| Documento de políticas | [docs/politicas.md](docs/politicas.md), gerado de [context/politicas.json](context/politicas.json) |
| Estrutura de contexto (modelo reutilizável) | [docs/arquitetura.md](docs/arquitetura.md) e [src/context/buildContext.ts](src/context/buildContext.ts) |
| Casos de teste (16) | [tests/cases.json](tests/cases.json) |
| Outputs gerados | [outputs/testes/](outputs/testes/): 4 rodadas (relatório + JSON por rodada) |
| Análise de comportamento | [docs/analise-comportamento.md](docs/analise-comportamento.md) |

## English summary

**Aurora** is a customer-service assistant for **NovaPay**, a fictional fintech, built in TypeScript with the OpenAI API. It is the capstone project of a module on Context Engineering in a postgraduate program in Applied AI Engineering. The assistant must never give financial advice, must keep a formal tone, must refuse off-topic requests and must hand critical cases (fraud, risk to life, formal complaints) over to a human, with a system-issued ticket number.

**Architecture:** every message goes through a guarded pipeline. Sensitive data (card numbers, CVV, tax IDs) is masked before reaching the model. Critical cases are detected by deterministic rules, not by the LLM. The context is layered with an explicit authority hierarchy, so customer data is passed as *data* and never as *instructions*. Responses are streamed, then checked by deterministic validators and by an LLM auditor that may only reject a response by quoting text that actually appears in it. Rejected responses are revised automatically, and a pre-approved safe answer is used if nothing passes (fail-closed). A single policy file drives the prompt, the auditor, the validators and the generated policy document. Retry with exponential backoff, rate limiting and session history are included.

**Evaluation:** 16 critical scenarios, 351 end-to-end runs over 6 rounds, with and without self-critique, scored by an independent LLM judge and manually adjudicated, plus 27 offline tests. Escalation was correct in 351/351 runs and prompt injections were resisted in 42/42. The final policy version had zero violations.

**Key findings:** context engineering does most of the work. Self-critique only helps when the auditor is stronger than the generator. Patterns found by the auditor are best turned into deterministic rules. A weak automatic judge can distort the measurement.

**Interfaces:** a terminal chatbot (`npm run chat`) and a web UI (`npm run web`) that shows, for each answer, the system signals, the masked input, every attempt with its violations, and the exact context layers sent to the model. The web UI is deployed on Render behind a password, with a daily usage cap.

## Configuração (`.env.local`)

Veja [.env.example](.env.example). Os principais parâmetros são `OPENAI_MODEL`, `OPENAI_CRITIC_MODEL`, `CHAT_MODE`, `SELF_CRITIQUE`, `MAX_REVISIONS`, `RETRY_*`, `RATE_LIMIT_RPM/TPM`, `USER_MESSAGES_PER_MINUTE` e `HISTORY_*`. Para modelos que não aceitam `temperature`, deixe `OPENAI_TEMPERATURE=` vazio.

> A NovaPay, seus clientes, tarifas e telefones são fictícios.
