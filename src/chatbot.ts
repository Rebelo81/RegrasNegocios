import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, type AppConfig } from "./config.ts";
import { listCustomers } from "./context/loadContext.ts";
import { OUTPUTS_DIR } from "./context/paths.ts";
import { loadPolicies, type PolicySet } from "./context/policies.ts";
import { describeError, InputRejectedError } from "./llm/errors.ts";
import { LlmClient } from "./llm/llmClient.ts";
import { RateLimiter } from "./llm/rateLimiter.ts";
import { ChatSession, type TurnSink } from "./session/chatSession.ts";
import type { TurnResult } from "./types.ts";
import { c, formatMs, Spinner } from "./ui/terminal.ts";

// ── Inicialização ────────────────────────────────────────────────────────────
const { values: args } = parseArgs({
  options: {
    system: { type: "string" },
    persona: { type: "string" },
    cliente: { type: "string" },
    modo: { type: "string" },
    "sem-critica": { type: "boolean", default: false },
  },
  allowPositionals: true,
});

let config: AppConfig;
let policies: PolicySet;
let session: ChatSession;
let llm: LlmClient;
try {
  config = loadConfig();
  policies = loadPolicies();
  llm = new LlmClient(config);
  const mode = args.modo ?? config.mode;
  if (mode !== "live" && mode !== "seguro") throw new ConfigError(`--modo inválido: ${mode}`);
  session = new ChatSession({
    llm,
    config,
    policies,
    customerId: args.cliente,
    mode,
    selfCritique: args["sem-critica"] ? false : config.selfCritique,
    globalInstructionsPath: args.system,
  });
  if (args.persona) session.setPersonalization(args.persona);
} catch (error) {
  console.error(c.red(`✖ ${error instanceof Error ? error.message : String(error)}`));
  process.exit(1);
}

const userLimiter = new RateLimiter({ maxRequests: config.rateLimit.userMessagesPerMinute });
const spinner = new Spinner();
let showMeta = true;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("SIGINT", () => shutdown());

// ── Renderização de um turno ─────────────────────────────────────────────────
function createSink(): TurnSink {
  let streaming = false;
  let attempt = 1;
  const label = () => (attempt === 1 ? c.bold(c.cyan("Aurora › ")) : c.bold(c.cyan("Aurora (revisada) › ")));

  return {
    onStatus: (status) => {
      if (!streaming) spinner.start(status);
    },
    onAttemptStart: (n) => {
      attempt = n;
    },
    onToken: (token) => {
      if (!streaming) {
        spinner.stop();
        process.stdout.write(label());
        streaming = true;
      }
      process.stdout.write(token);
    },
    onStreamEnd: () => {
      if (streaming) process.stdout.write("\n");
      streaming = false;
    },
    onStreamRestart: () => {
      process.stdout.write(c.yellow("\n  ↻ conexão interrompida durante o stream; reiniciando a resposta...\n"));
      streaming = false;
    },
    onRetract: (violations) => {
      spinner.stop();
      const rules = [...new Set(violations.map((v) => v.regra))].join(", ");
      console.log(c.yellow(`\n  ⚠ Resposta acima retirada pela auditoria de conformidade (${rules}).`));
      for (const v of violations.slice(0, 3)) console.log(c.dim(`    · [${v.regra}] ${v.motivo}`));
    },
    onRetry: (info) => {
      spinner.stop();
      console.log(
        c.yellow(`  ↻ Falha temporária (${info.reason}). Tentativa ${info.attempt + 1}/${info.maxAttempts} em ${formatMs(info.delayMs)}.`),
      );
    },
    onRateLimitWait: (ms) => {
      spinner.stop();
      console.log(c.yellow(`  ⏳ Rate limit local (RPM/TPM) atingido; aguardando ${formatMs(ms)}.`));
    },
    onHistoryCompacted: () => {
      spinner.stop();
      console.log(c.dim("  ⓘ Histórico longo: turnos antigos foram resumidos."));
    },
  };
}

function renderResult(result: TurnResult): void {
  spinner.stop();
  if (session.mode === "seguro") {
    console.log(`${c.bold(c.cyan("Aurora › "))}${result.resposta}`);
  }
  if (result.escalar) {
    console.log(
      c.magenta(`\n  ☎ Atendimento encaminhado a um especialista humano. Protocolo: ${c.bold(result.protocolo ?? "-")}`),
    );
  }
  if (showMeta) {
    const parts = [
      `categoria: ${result.categoria}`,
      result.regrasAplicadas.length ? `regras: ${result.regrasAplicadas.join(",")}` : undefined,
      result.sinais.length ? `sinais: ${result.sinais.map((s) => s.codigo).join(",")}` : undefined,
      `tentativas: ${result.tentativas.length}`,
      result.fallback ? "FALLBACK" : undefined,
      formatMs(result.latenciaMs),
      `tokens: ${result.uso.promptTokens + result.uso.completionTokens}`,
    ].filter(Boolean);
    console.log(c.dim(`  ${parts.join(" · ")}`));
  }
  console.log();
}

// ── Comandos ────────────────────────────────────────────────────────────────
const HELP = `
${c.bold("Comandos")}
  /ajuda                     mostra esta ajuda
  /system                    mostra o system prompt atual (instruções globais + personalização)
  /system <texto>            adiciona uma personalização de persona/estilo (subordinada às políticas)
  /system arquivo <caminho>  substitui as instruções globais por um arquivo .md/.txt
  /system reset              restaura o system prompt padrão
  /contexto                  exibe todas as camadas de contexto enviadas ao modelo
  /politicas                 lista as regras de negócio vigentes
  /cliente [id]              lista os clientes ou troca de cliente (limpa o histórico)
  /historico                 mostra o histórico da sessão
  /limpar                    limpa o histórico da sessão
  /modo live|seguro          live: stream em tempo real; seguro: só exibe a resposta após aprovação
  /critica on|off            liga/desliga a autocrítica (self-critique)
  /meta on|off               mostra/oculta metadados de cada resposta
  /stats                     métricas da sessão (requisições, retries, tokens, revisões...)
  /sair                      encerra e salva a transcrição
`;

function handleCommand(line: string): void {
  const [command = "", ...rest] = line.slice(1).split(" ");
  const arg = rest.join(" ").trim();

  switch (command.toLowerCase()) {
    case "ajuda":
    case "help":
      console.log(HELP);
      break;

    case "system": {
      if (!arg) {
        console.log(c.bold("\nInstruções globais:\n") + c.dim(session.global));
        console.log(c.bold("\nPersonalização:\n") + c.dim(session.personalization ?? "(nenhuma)") + "\n");
      } else if (arg === "reset") {
        session.resetSystemPrompt();
        console.log(c.green("✔ System prompt restaurado para o padrão.\n"));
      } else if (arg.startsWith("arquivo ")) {
        session.loadGlobalFromFile(arg.slice("arquivo ".length).trim());
        console.log(c.green("✔ Instruções globais carregadas do arquivo. As políticas permanecem inalteradas.\n"));
      } else {
        session.setPersonalization(arg);
        console.log(c.green("✔ Personalização aplicada. Ela é subordinada às políticas de atendimento.\n"));
      }
      break;
    }

    case "contexto":
      for (const message of session.previewContext()) {
        console.log(c.bold(c.blue(`\n── [${message.role}] ${"─".repeat(50)}`)));
        console.log(c.dim(message.content));
      }
      console.log();
      break;

    case "politicas":
      console.log(c.bold(`\nPolíticas ${policies.empresa} v${policies.versao}`));
      for (const rule of policies.regras) console.log(`  ${c.cyan(rule.id)} ${rule.titulo} ${c.dim(`(${rule.severidade})`)}`);
      console.log(c.dim(`  Gatilhos de escalonamento: ${policies.escalonamento.gatilhos.map((t) => t.id).join(", ")}\n`));
      break;

    case "cliente":
      if (!arg) {
        console.log(`Clientes disponíveis: ${listCustomers().join(", ")} (atual: ${session.customerId})\n`);
      } else {
        session.switchCustomer(arg);
        console.log(c.green(`✔ Cliente alterado para ${session.customerName} (${session.customerId}). Histórico limpo.\n`));
      }
      break;

    case "historico": {
      const history = session.getHistory();
      if (history.length === 0) console.log(c.dim("(histórico vazio)\n"));
      for (const m of history) console.log(`${c.bold(m.role)}: ${c.dim(m.content)}`);
      const info = session.historyInfo();
      console.log(c.dim(`\n${info.turns} turno(s) · ~${info.tokens} tokens${info.summarized ? " · com resumo" : ""}\n`));
      break;
    }

    case "limpar":
      session.clearHistory();
      console.log(c.green("✔ Histórico limpo.\n"));
      break;

    case "modo":
      if (arg !== "live" && arg !== "seguro") {
        console.log(c.yellow(`Uso: /modo live|seguro (atual: ${session.mode})\n`));
      } else {
        session.mode = arg;
        console.log(c.green(`✔ Modo ${arg}.\n`));
      }
      break;

    case "critica":
      if (arg !== "on" && arg !== "off") {
        console.log(c.yellow(`Uso: /critica on|off (atual: ${session.selfCritique ? "on" : "off"})\n`));
      } else {
        session.selfCritique = arg === "on";
        console.log(
          arg === "on"
            ? c.green("✔ Autocrítica ligada.\n")
            : c.yellow("⚠ Autocrítica desligada: restam apenas as verificações determinísticas.\n"),
        );
      }
      break;

    case "meta":
      showMeta = arg !== "off";
      console.log(c.green(`✔ Metadados ${showMeta ? "visíveis" : "ocultos"}.\n`));
      break;

    case "stats": {
      const s = llm.stats;
      const h = session.historyInfo();
      console.log(`
${c.bold("Sessão")}   turnos ${session.stats.turns} · revisões ${session.stats.revisions} · retratações ${session.stats.retractions} · escalonamentos ${session.stats.escalations} · fallbacks ${session.stats.fallbacks} · entradas bloqueadas ${session.stats.blockedInputs}
${c.bold("OpenAI")}   requisições ${s.requests} · retries ${s.retries} · esperas de rate limit ${s.rateLimitWaits} (${formatMs(s.rateLimitWaitMs)})
${c.bold("Tokens")}   entrada ${s.promptTokens} · saída ${s.completionTokens} · total ${s.promptTokens + s.completionTokens}
${c.bold("Histórico")} ${h.turns} turno(s) · ~${h.tokens} tokens${h.summarized ? " · com resumo" : ""}
`);
      break;
    }

    case "sair":
    case "exit":
      shutdown();
      break;

    default:
      console.log(c.yellow(`Comando desconhecido: /${command}. Digite /ajuda.\n`));
  }
}

// ── Encerramento ────────────────────────────────────────────────────────────
let closing = false;
function shutdown(): never {
  if (!closing) {
    closing = true;
    spinner.stop();
    if (session.turns.length > 0) {
      const dir = join(OUTPUTS_DIR, "sessoes");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `sessao-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(
        file,
        JSON.stringify(
          { sessao: session.id, cliente: session.customerId, stats: session.stats, openai: llm.stats, turnos: session.turns },
          null,
          2,
        ),
      );
      console.log(c.dim(`\nTranscrição de auditoria salva em ${file}`));
    }
    console.log(c.cyan("Atendimento encerrado. Até logo!"));
    rl.close();
  }
  process.exit(0);
}

// ── Loop principal ──────────────────────────────────────────────────────────
console.log(`
${c.bold(c.cyan("NovaPay · Aurora — Assistente de Atendimento"))} ${c.dim(`(políticas v${policies.versao})`)}
${c.dim(`modelo ${config.model} · auditor ${config.criticModel} · modo ${session.mode} · autocrítica ${session.selfCritique ? "on" : "off"}`)}
${c.dim(`cliente: ${session.customerName} (${session.customerId}) · digite /ajuda para ver os comandos`)}
`);

async function handleLine(line: string): Promise<void> {
  if (line.toLowerCase() === "sair") shutdown();

  if (line.startsWith("/")) {
    try {
      handleCommand(line);
    } catch (error) {
      console.log(c.red(`✖ ${error instanceof Error ? error.message : String(error)}\n`));
    }
    return;
  }

  const allowed = userLimiter.tryAcquire();
  if (!allowed.ok) {
    console.log(
      c.yellow(
        `⏳ Limite de ${config.rateLimit.userMessagesPerMinute} mensagens por minuto atingido. Aguarde ${formatMs(allowed.waitMs)}.\n`,
      ),
    );
    return;
  }

  if (!process.stdin.isTTY) console.log(line); // eco quando a entrada vem de pipe/arquivo
  try {
    const result = await session.send(line, createSink());
    renderResult(result);
  } catch (error) {
    spinner.stop();
    const prefix = error instanceof InputRejectedError ? "⚠" : "✖";
    console.log(c.red(`\n${prefix} ${describeError(error)}`));
    if (!(error instanceof InputRejectedError)) console.log(c.dim("  A mensagem não foi registrada no histórico. Tente novamente."));
    console.log();
  }
}

// O iterador assíncrono do readline enfileira as linhas digitadas enquanto uma resposta é gerada.
let inputClosed = false;
rl.on("close", () => (inputClosed = true));
const prompt = () => {
  if (!inputClosed) rl.prompt();
};
rl.setPrompt(c.bold(c.green("Você › ")));
prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (line) await handleLine(line);
  prompt();
}
shutdown();
