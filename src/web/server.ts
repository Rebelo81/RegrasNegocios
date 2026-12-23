import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, type AppConfig } from "../config.ts";
import { listCustomers } from "../context/loadContext.ts";
import { loadPolicies, type PolicySet } from "../context/policies.ts";
import { describeError, InputRejectedError } from "../llm/errors.ts";
import { LlmClient } from "../llm/llmClient.ts";
import { RateLimiter } from "../llm/rateLimiter.ts";
import { ChatSession, type TurnSink } from "../session/chatSession.ts";
import type { Mode } from "../types.ts";

/**
 * Interface web local da Aurora.
 *
 * Reaproveita exatamente o mesmo pipeline do CLI (ChatSession): políticas, contexto em camadas,
 * validação, autocrítica, escalonamento e fallback. O servidor só traduz os eventos do turno
 * (TurnSink) em linhas NDJSON transmitidas ao navegador.
 *
 * Modo local (padrão): escuta apenas em 127.0.0.1, sem senha.
 * Modo público (Render ou PUBLIC_MODE=1): escuta em 0.0.0.0 e EXIGE senha (ACCESS_PASSWORD),
 * com limite diário de mensagens, porque cada mensagem consome a chave da OpenAI do dono.
 */

const PUBLIC = process.env.PUBLIC_MODE === "1" || process.env.RENDER === "true";
const HOST = process.env.BIND_HOST ?? (PUBLIC ? "0.0.0.0" : "127.0.0.1");
const PORT = Number(process.env.WEB_PORT ?? process.env.PORT ?? 3333);
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD ?? "";
const DAILY_LIMIT = Number(process.env.DAILY_MESSAGE_LIMIT ?? (PUBLIC ? 200 : 0)); // 0 = sem limite
const PAGE = join(dirname(fileURLToPath(import.meta.url)), "public", "index.html");
const MAX_BODY = 16_000;
const MAX_SESSIONS = 50;

type WebSession = { chat: ChatSession; limiter: RateLimiter; busy: boolean; lastUsed: number };

if (PUBLIC && ACCESS_PASSWORD.length < 8) {
  console.error("✖ Modo público exige ACCESS_PASSWORD com pelo menos 8 caracteres. O servidor não foi iniciado.");
  process.exit(1);
}

let config: AppConfig;
let policies: PolicySet;
let llm: LlmClient;
try {
  config = loadConfig();
  policies = loadPolicies();
  llm = new LlmClient(config);
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  console.error(`✖ ${msg}`);
  if (error instanceof ConfigError) console.error("  Configure o .env.local (veja .env.example) e rode novamente.");
  process.exit(1);
}

const sessions = new Map<string, WebSession>();

// ── Controle de acesso e de custo ────────────────────────────────────────────
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();
const PASSWORD_DIGEST = digest(ACCESS_PASSWORD);

/** HTTP Basic: qualquer usuário, senha = ACCESS_PASSWORD. Comparação em tempo constante. */
function authorized(req: IncomingMessage): boolean {
  if (!ACCESS_PASSWORD) return true;
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return timingSafeEqual(digest(password), PASSWORD_DIGEST);
}

const usage = { day: "", messages: 0 };
/** Limite diário global de mensagens (protege a conta da OpenAI em modo público). */
function consumeDailyQuota(): void {
  if (!DAILY_LIMIT) return;
  const today = new Date().toISOString().slice(0, 10);
  if (usage.day !== today) {
    usage.day = today;
    usage.messages = 0;
  }
  if (usage.messages >= DAILY_LIMIT) {
    throw new HttpError(429, `Limite diário de ${DAILY_LIMIT} mensagens desta demonstração atingido. Tente novamente amanhã.`);
  }
  usage.messages++;
}

function createSession(opts: { cliente?: string; modo?: Mode; autocritica?: boolean }): WebSession {
  // Descarta a sessão mais antiga quando o limite é atingido (servidor local, memória limitada).
  if (sessions.size >= MAX_SESSIONS) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (oldest) sessions.delete(oldest[0]);
  }
  const chat = new ChatSession({
    llm,
    config,
    policies,
    customerId: opts.cliente,
    mode: opts.modo ?? config.mode,
    selfCritique: opts.autocritica ?? config.selfCritique,
  });
  const ws: WebSession = {
    chat,
    limiter: new RateLimiter({ maxRequests: config.rateLimit.userMessagesPerMinute }),
    busy: false,
    lastUsed: Date.now(),
  };
  sessions.set(chat.id, ws);
  return ws;
}

function describe(ws: WebSession) {
  const { chat } = ws;
  return {
    id: chat.id,
    cliente: chat.customerId,
    nome: chat.customerName,
    modo: chat.mode,
    autocritica: chat.selfCritique,
    persona: chat.personalization ?? "",
    clientes: listCustomers(),
    politicas: policies.versao,
    modelo: config.model,
    auditor: config.criticModel,
    stats: chat.stats,
    historico: chat.historyInfo(),
    alertasCadastro: chat.customerAlerts.map((s) => s.codigo),
  };
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Requisição grande demais.");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "JSON inválido.");
  }
}

function getSession(id: unknown): WebSession {
  const ws = typeof id === "string" ? sessions.get(id) : undefined;
  if (!ws) throw new HttpError(404, "Sessão não encontrada. Recarregue a página.");
  ws.lastUsed = Date.now();
  return ws;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
function mode(v: unknown): Mode | undefined {
  if (v === undefined) return undefined;
  if (v !== "live" && v !== "seguro") throw new HttpError(400, "Modo inválido.");
  return v;
}

// ── Rotas ────────────────────────────────────────────────────────────────────
async function handleMessage(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  const ws = getSession(body.id);
  const texto = str(body.texto)?.trim();
  if (!texto) throw new HttpError(400, "Mensagem vazia.");
  if (ws.busy) throw new HttpError(409, "Aguarde a resposta anterior terminar.");
  const allowed = ws.limiter.tryAcquire();
  if (!allowed.ok) {
    throw new HttpError(
      429,
      `Limite de ${config.rateLimit.userMessagesPerMinute} mensagens por minuto atingido. Aguarde ${Math.ceil(allowed.waitMs / 1000)} s.`,
    );
  }

  consumeDailyQuota();

  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  const emit = (event: Record<string, unknown>) => {
    if (!res.writableEnded) res.write(JSON.stringify(event) + "\n");
  };

  const sink: TurnSink = {
    onStatus: (status) => emit({ tipo: "status", status }),
    onAttemptStart: (tentativa) => emit({ tipo: "tentativa", tentativa }),
    onToken: (token) => emit({ tipo: "token", token }),
    onStreamEnd: () => emit({ tipo: "fim_stream" }),
    onStreamRestart: () => emit({ tipo: "reinicio_stream" }),
    onRetract: (violacoes) => emit({ tipo: "retratacao", violacoes }),
    onRetry: (info) => emit({ tipo: "retry", tentativa: info.attempt, max: info.maxAttempts, esperaMs: info.delayMs, motivo: info.reason }),
    onRateLimitWait: (ms) => emit({ tipo: "rate_limit", esperaMs: ms }),
    onHistoryCompacted: () => emit({ tipo: "historico_resumido" }),
  };

  ws.busy = true;
  try {
    const result = await ws.chat.send(texto, sink);
    emit({ tipo: "resultado", resultado: result, sessao: describe(ws) });
  } catch (error) {
    emit({
      tipo: "erro",
      bloqueada: error instanceof InputRejectedError,
      mensagem: describeError(error),
    });
  } finally {
    ws.busy = false;
    res.end();
  }
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const key = `${req.method} ${url.pathname}`;

  // Health check do provedor: sem senha e sem dados.
  if (key === "GET /healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (!authorized(req)) {
    res.writeHead(401, {
      "www-authenticate": 'Basic realm="Aurora NovaPay (demonstracao)", charset="UTF-8"',
      "content-type": "text/plain; charset=utf-8",
    });
    res.end("Acesso restrito: informe a senha da demonstração.");
    return;
  }

  switch (key) {
    case "GET /":
    case "GET /index.html": {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
      });
      res.end(readFileSync(PAGE));
      return;
    }
    case "POST /api/sessao": {
      const body = await readJson(req);
      const ws = createSession({ cliente: str(body.cliente), modo: mode(body.modo), autocritica: bool(body.autocritica) });
      sendJson(res, 200, describe(ws));
      return;
    }
    case "POST /api/configurar": {
      const body = await readJson(req);
      const ws = getSession(body.id);
      if (ws.busy) throw new HttpError(409, "Aguarde a resposta atual terminar.");
      const cliente = str(body.cliente);
      if (cliente && cliente !== ws.chat.customerId) ws.chat.switchCustomer(cliente);
      const m = mode(body.modo);
      if (m) ws.chat.mode = m;
      const ac = bool(body.autocritica);
      if (ac !== undefined) ws.chat.selfCritique = ac;
      const persona = str(body.persona);
      if (persona !== undefined) ws.chat.setPersonalization(persona.slice(0, 600));
      if (body.limpar === true) ws.chat.clearHistory();
      sendJson(res, 200, describe(ws));
      return;
    }
    case "POST /api/mensagem":
      await handleMessage(req, res);
      return;
    case "GET /api/contexto": {
      const ws = getSession(url.searchParams.get("id"));
      sendJson(res, 200, { mensagens: ws.chat.previewContext() });
      return;
    }
    case "GET /api/estado": {
      const ws = getSession(url.searchParams.get("id"));
      sendJson(res, 200, { ...describe(ws), openai: llm.stats });
      return;
    }
    default:
      throw new HttpError(404, "Rota não encontrada.");
  }
}

const server = createServer((req, res) => {
  route(req, res).catch((error: unknown) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (!(error instanceof HttpError)) console.error(error);
    const message = error instanceof HttpError ? error.message : "Erro interno.";
    if (!res.headersSent) sendJson(res, status, { erro: message });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\nNovaPay · Aurora — interface web (políticas v${policies.versao})`);
  console.log(`modelo ${config.model} · auditor ${config.criticModel} · modo padrão ${config.mode}`);
  if (PUBLIC) {
    console.log(`\n  ➜  modo público em ${HOST}:${PORT} · senha exigida · limite diário ${DAILY_LIMIT || "sem limite"}\n`);
  } else {
    console.log(`\n  ➜  http://localhost:${PORT}\n`);
  }
  console.log("Ctrl+C para encerrar.");
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") console.error(`✖ A porta ${PORT} já está em uso. Defina outra com WEB_PORT=3334.`);
  else console.error(`✖ ${error.message}`);
  process.exit(1);
});

process.on("SIGINT", () => {
  server.close();
  process.exit(0);
});
