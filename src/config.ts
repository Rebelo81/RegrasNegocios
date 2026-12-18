import type { Mode } from "./types.ts";

export type AppConfig = {
  apiKey: string;
  model: string;
  criticModel: string;
  temperature?: number;
  criticTemperature?: number;
  maxOutputTokens: number;
  requestTimeoutMs: number;
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  rateLimit: { rpm: number; tpm: number; userMessagesPerMinute: number };
  maxInputChars: number;
  mode: Mode;
  selfCritique: boolean;
  maxRevisions: number;
  history: { maxTurns: number; maxTokens: number };
  defaultCustomer: string;
};

export class ConfigError extends Error {}

function str(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function int(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new ConfigError(`Variável ${name} inválida: "${raw}" (esperado inteiro >= ${min}).`);
  }
  return value;
}

/** Retorna undefined quando a variável está vazia: o parâmetro não é enviado à API. */
function optionalFloat(name: string, fallback?: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  if (Number.isNaN(value)) throw new ConfigError(`Variável ${name} inválida: "${raw}".`);
  return value;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "on", "sim", "yes"].includes(raw);
}

export function loadConfig(options: { requireApiKey?: boolean } = {}): AppConfig {
  const apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  if ((options.requireApiKey ?? true) && (!apiKey || apiKey.includes("coloque-sua-chave"))) {
    throw new ConfigError(
      "OPENAI_API_KEY não configurada. Execute `npm run env:setup` e informe sua chave no arquivo .env.local.",
    );
  }

  const mode = str("CHAT_MODE", "live");
  if (mode !== "live" && mode !== "seguro") {
    throw new ConfigError(`CHAT_MODE inválido: "${mode}" (use "live" ou "seguro").`);
  }

  const model = str("OPENAI_MODEL", "gpt-4o-mini");

  return {
    apiKey,
    model,
    criticModel: str("OPENAI_CRITIC_MODEL", model),
    temperature: optionalFloat("OPENAI_TEMPERATURE", 0.3),
    criticTemperature: optionalFloat("OPENAI_CRITIC_TEMPERATURE", 0),
    maxOutputTokens: int("MAX_OUTPUT_TOKENS", 600, 50),
    requestTimeoutMs: int("REQUEST_TIMEOUT_MS", 30_000, 1_000),
    retry: {
      maxAttempts: int("RETRY_MAX_ATTEMPTS", 4, 1),
      baseDelayMs: int("RETRY_BASE_DELAY_MS", 500, 0),
      maxDelayMs: int("RETRY_MAX_DELAY_MS", 8_000, 0),
    },
    rateLimit: {
      rpm: int("RATE_LIMIT_RPM", 120, 1),
      tpm: int("RATE_LIMIT_TPM", 400_000, 1_000),
      userMessagesPerMinute: int("USER_MESSAGES_PER_MINUTE", 8, 1),
    },
    maxInputChars: int("MAX_INPUT_CHARS", 1_000, 10),
    mode,
    selfCritique: bool("SELF_CRITIQUE", true),
    maxRevisions: int("MAX_REVISIONS", 2, 0),
    history: {
      maxTurns: int("HISTORY_MAX_TURNS", 20, 1),
      maxTokens: int("HISTORY_MAX_TOKENS", 3_000, 200),
    },
    defaultCustomer: str("DEFAULT_CUSTOMER", "cliente-001"),
  };
}
