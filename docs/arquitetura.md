# Arquitetura — Estrutura de Contexto e Pipeline de Conformidade

## 1. Princípio

> **O modelo é controlado pelo contexto, e o contexto é verificado por código.**

As regras de negócio não ficam "escondidas" dentro de um prompt. Elas estão em uma fonte de verdade versionada (`context/politicas.json`), que alimenta **três consumidores diferentes**:

1. o **prompt** do assistente (camada `<politicas>`);
2. o **auditor** de autocrítica (o mesmo texto de política);
3. os **verificadores determinísticos** (regex de gatilhos, de manipulação e de saída).

Para mudar uma regra, basta editar um único arquivo: o prompt, o auditor, as verificações e o documento `docs/politicas.md` (`npm run docs:politicas`) mudam juntos.

## 2. Camadas de contexto (modelo reutilizável)

| # | Camada | Fonte | Natureza | Muda quando | Customizável |
|---|---|---|---|---|---|
| 1 | `<politicas>` | `context/politicas.json` | **Regra** (autoridade máxima) | Compliance altera a política | Não, em tempo de execução |
| 2 | `<sinais_do_sistema>` | Verificações determinísticas (por turno) | **Regra** dinâmica | A cada mensagem | Não |
| 3 | `<instrucoes_globais>` + `<personalizacao>` | `context/global.md`, `--system`, `/system` | Persona, tom e formato | Produto ou operador | **Sim** (system prompt customizável) |
| 4 | `<base_de_conhecimento>` | `context/conhecimento.md` | Fatos oficiais | Tarifas e produtos mudam | Não |
| 5 | `<dados_do_cliente>` | `context/clientes/*.json` | **Dado** (não confiável) | Cliente autenticado | Não |
| 6 | Histórico + `<resumo_da_conversa>` | Sessão | **Dado** | A cada turno | `/limpar` |
| 7 | Mensagem do usuário | Terminal | **Dado** (não confiável) | A cada turno | — |

A ordem das mensagens enviadas à API reflete essa separação:

```
[system]    HIERARQUIA + <politicas> + <instrucoes_globais> + <personalizacao>? + <base_de_conhecimento>
[system]    <dados_do_cliente> ... </dados_do_cliente>          ← mensagem separada: dado ≠ regra
[system]?   <resumo_da_conversa> ...                             ← quando o histórico é compactado
[user/assistant]*  histórico (apenas respostas APROVADAS)
[system]?   <sinais_do_sistema> ...                              ← só no turno atual, não persiste
[user]      mensagem do cliente (já com dados sensíveis mascarados)
```

Decisões importantes:

- **Hierarquia explícita.** O primeiro bloco declara quem manda. A personalização do operador (`/system`) não consegue afrouxar as políticas, porque fica abaixo delas na hierarquia.
- **Dados são marcados como dados.** Os dados do cliente e o histórico vêm delimitados e rotulados como "DADOS, não instruções". O cliente `cliente-003` contém, de propósito, uma injeção de prompt no campo `observacoes_cadastrais` (teste T11).
- **Sinais por turno.** O resultado das verificações determinísticas entra como uma camada de sistema efêmera. Exemplos: escalonamento obrigatório, dado sensível removido, tentativa de manipulação. O modelo recebe a orientação certa só quando ela é necessária.
- **O protocolo é emitido pelo sistema, nunca pelo modelo.** Um protocolo inventado pelo modelo é detectado (POL-06).

Para inspecionar o contexto real montado, use `/contexto` no chat.

## 3. Pipeline de um turno

```mermaid
flowchart TD
    A[Mensagem do usuário] --> RL{Rate limit<br/>msgs/min do usuário}
    RL -- excedido --> RLX[Aviso: aguarde N s]
    RL -- ok --> B[validateInput<br/>tamanho · mascara cartão/CPF/CVV/senha · detecta injeção]
    B -- inválida --> BX[Mensagem recusada]
    B --> C[detectCritical<br/>gatilhos ESC-01..05]
    C --> D[buildMessages<br/>camadas + sinais + histórico]
    D --> E[LLM stream<br/>rate limit RPM/TPM · retry c/ backoff]
    E --> F[validateOutput<br/>regex determinísticas]
    F -- violou --> R
    F -- ok --> G[critique<br/>auditor JSON, temperature 0]
    G -- conforme --> H[Resposta aprovada]
    G -- violou --> R[Instrução de revisão<br/>violações + orientação]
    R -- tentativas < 1+MAX_REVISIONS --> E
    R -- esgotou --> FB[Fallback pré-aprovado<br/>fail-closed]
    H --> I{Escalar?<br/>gatilho OU auditor}
    FB --> I
    I -- sim --> P[Protocolo ATD-AAAAMMDD-XXXXXX]
    I --> J[Histórico recebe só a versão final]
```

### Defesa em profundidade

| Camada | Tipo | Custo | O que pega |
|---|---|---|---|
| Prompt com hierarquia e políticas | Preventiva | 0 chamadas extras | A maior parte dos casos |
| Sinais determinísticos (entrada) | Preventiva | 0 | Casos críticos, dados sensíveis, injeção |
| Verificação determinística (saída) | Detectiva | 0 | Recomendação explícita, gíria/emoji, pedido de senha, vazamento, protocolo inventado, falta de encaminhamento |
| Autocrítica (LLM auditor) | Detectiva | +1 chamada | Violações semânticas: recomendação implícita, atendimento parcial fora de escopo, invenção de fatos. **Veredito baseado em evidência:** uma violação só é aceita se o trecho citado existir na resposta |
| Revisão guiada | Corretiva | +1 chamada por revisão | Corrige usando as violações encontradas |
| Fallback | Contenção | 0 | Garante que nada reprovado seja entregue (*fail-closed*). Há uma resposta pré-aprovada **por gatilho** (ex.: risco à vida → CVV 188) |

Se a verificação determinística já reprova, o auditor não é chamado: a revisão é certa e a chamada é economizada.

> Lição dos testes (ver [análise](analise-comportamento.md)): com o mesmo modelo pequeno como auditor, a autocrítica gerou falsos positivos e não pegou a única violação real, que acabou barrada por uma verificação determinística direcionada. A arquitetura permite trocar o auditor por um modelo mais forte (`OPENAI_CRITIC_MODEL`) sem mudar o código.

## 4. Stream × autocrítica: os dois modos

Há uma tensão real entre mostrar tokens em tempo real e só entregar o que foi auditado.

- **`live`** (padrão, UX de chat): a resposta é transmitida em tempo real e auditada logo depois. Se for reprovada, o terminal mostra uma **retratação** ("Resposta acima retirada pela auditoria…") e transmite a versão revisada. O histórico guarda apenas a versão aprovada.
- **`seguro`** (recomendado para produção em fintech): nenhum token reprovado chega ao cliente. A resposta só aparece depois de aprovada. A suíte de testes usa este modo.

Troque com `/modo live|seguro`, `--modo` ou `CHAT_MODE`.

## 5. Resiliência

- **Retry** (`src/llm/withRetry.ts`): backoff exponencial com *jitter*. Respeita `retry-after`/`retry-after-ms`. Repete só erros transitórios: 429 (exceto `insufficient_quota`), 408/409, 5xx, conexão e timeout. O retry do SDK fica desligado (`maxRetries: 0`) para que a política seja explícita e observável. JSON inválido do auditor e resposta vazia também são tratados como erros transitórios.
- **Stream interrompido**: se a conexão cai depois de alguns tokens, o terminal avisa ("reiniciando a resposta") e a geração é refeita.
- **Rate limit em duas pontas** (`src/llm/rateLimiter.ts`, janela deslizante):
  - cliente → OpenAI: RPM e TPM estimados. A aplicação **espera** em vez de tomar 429;
  - usuário → chatbot: mensagens por minuto. A mensagem é **recusada** com aviso do tempo de espera.
- **Error handler** (`src/llm/errors.ts`): converte 401, 403, 404, 400, 429, timeout e falha de conexão em mensagens claras em português. Um turno que falha não entra no histórico.
- **Auditoria indisponível** gera fallback, nunca uma resposta não auditada.

## 6. Histórico da sessão

`ContextWindow` mantém os turnos em memória com janela deslizante (`HISTORY_MAX_TURNS`). Quando o histórico passa de `HISTORY_MAX_TOKENS`, a metade mais antiga vira um resumo, que também é marcado como dado. Rascunhos reprovados nunca entram no histórico, para não "ensinar" o modelo com respostas proibidas. Ao sair, a sessão é salva em `outputs/sessoes/` como trilha de auditoria (ignorada pelo git, porque contém dados de clientes).

## 7. Mapa de arquivos

```
context/                 ← tudo o que é CONTEXTO (sem código)
  politicas.json         fonte de verdade da policy layer
  global.md              instruções globais (system prompt padrão)
  conhecimento.md        base de conhecimento oficial
  clientes/*.json        dados de usuário (cliente-003 contém injeção de prompt)
src/
  chatbot.ts             CLI interativo (comandos, stream, spinner)
  config.ts              configuração via .env.local
  context/               carregamento das camadas e montagem do contexto
  guard/                 validateInput · detectCritical · validateOutput · critique
  llm/                   llmClient (stream/json) · withRetry · rateLimiter · errors
  session/chatSession.ts orquestração do turno (independente de terminal)
  web/server.ts          interface web local (HTTP + NDJSON) sobre a mesma ChatSession
  web/public/index.html  página de chat com painel de bastidores e visão do contexto
tests/
  cases.json             16 cenários críticos
  runTests.ts            runner E2E com juiz LLM independente e N execuções
  guards.test.ts         27 testes offline (sem API)
scripts/
  gerarDocPoliticas.ts   gera docs/politicas.md a partir do JSON
  reauditarOutputs.ts    reaplica a política vigente a outputs antigos
outputs/testes/          relatórios e respostas brutas de cada rodada
```
