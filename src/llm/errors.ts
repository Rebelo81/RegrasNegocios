import OpenAI from "openai";

/** Erro transitório gerado pela própria aplicação (ex.: JSON malformado, resposta vazia). */
export class RetryableError extends Error {}

/** Entrada recusada antes de chegar ao modelo. */
export class InputRejectedError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(errors.join(" "));
    this.errors = errors;
  }
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof RetryableError) return true;
  // APIConnectionError cobre também APIConnectionTimeoutError
  if (error instanceof OpenAI.APIConnectionError) return true;
  if (error instanceof OpenAI.APIError) {
    // 429 por cota esgotada não se resolve esperando
    if (error.status === 429) return error.code !== "insufficient_quota";
    if (error.status === 408 || error.status === 409) return true;
    return typeof error.status === "number" && error.status >= 500;
  }
  return false;
}

/** Lê os cabeçalhos retry-after-ms / retry-after enviados pela OpenAI. */
export function retryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof OpenAI.APIError) || !error.headers) return undefined;
  const headers = error.headers as Headers;
  const ms = Number(headers.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Rótulo curto para logs de retry. */
export function errorLabel(error: unknown): string {
  if (error instanceof OpenAI.APIConnectionTimeoutError) return "timeout";
  if (error instanceof OpenAI.APIConnectionError) return "falha de conexão";
  if (error instanceof OpenAI.APIError) {
    if (error.status === 429) return "429 rate limit";
    return `HTTP ${error.status ?? "?"}`;
  }
  if (error instanceof RetryableError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** Converte qualquer erro em uma mensagem amigável, em português, para o usuário do CLI. */
export function describeError(error: unknown): string {
  if (error instanceof InputRejectedError) return `Mensagem não enviada: ${error.errors.join(" ")}`;
  if (error instanceof OpenAI.AuthenticationError) {
    return "Chave da OpenAI inválida ou revogada (401). Verifique OPENAI_API_KEY no arquivo .env.local.";
  }
  if (error instanceof OpenAI.PermissionDeniedError) {
    return "Acesso negado pela OpenAI (403). Verifique as permissões do projeto/chave.";
  }
  if (error instanceof OpenAI.NotFoundError) {
    return "Modelo não encontrado (404). Verifique OPENAI_MODEL e OPENAI_CRITIC_MODEL.";
  }
  if (error instanceof OpenAI.RateLimitError) {
    return error.code === "insufficient_quota"
      ? "Cota da OpenAI esgotada (insufficient_quota). Verifique o faturamento da conta."
      : "Limite de requisições da OpenAI atingido mesmo após novas tentativas. Aguarde alguns instantes.";
  }
  if (error instanceof OpenAI.BadRequestError) {
    return `Requisição recusada pela OpenAI (400): ${error.message}`;
  }
  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    return "A OpenAI não respondeu dentro do tempo limite, mesmo após novas tentativas.";
  }
  if (error instanceof OpenAI.APIConnectionError) {
    return "Não foi possível conectar à OpenAI. Verifique sua conexão com a internet.";
  }
  if (error instanceof OpenAI.APIError) {
    return `Erro da OpenAI (${error.status ?? "sem status"}): ${error.message}`;
  }
  return `Erro inesperado: ${error instanceof Error ? error.message : String(error)}`;
}
