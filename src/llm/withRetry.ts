import { errorLabel, isRetryable, retryAfterMs } from "./errors.ts";
import { sleep } from "./rateLimiter.ts";

export type RetryInfo = {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
};

export type RetryOptions = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  onRetry?: (info: RetryInfo) => void;
  /** Permite injetar outra classificação de erro (testes). */
  shouldRetry?: (error: unknown) => boolean;
  random?: () => number;
};

/**
 * Executa `fn` com retry e backoff exponencial com jitter ("full jitter").
 * - Só repete erros transitórios: 429 (exceto cota esgotada), 408/409, 5xx, conexão/timeout.
 * - Respeita o cabeçalho retry-after quando a API informa quanto esperar.
 * - Erros definitivos (400, 401, 403, 404) sobem imediatamente.
 */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const shouldRetry = options.shouldRetry ?? isRetryable;
  const random = options.random ?? Math.random;

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= options.maxAttempts || !shouldRetry(error)) throw error;

      const exponential = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      const jittered = Math.round(exponential / 2 + random() * (exponential / 2));
      const delayMs = Math.min(options.maxDelayMs, Math.max(jittered, retryAfterMs(error) ?? 0));

      options.onRetry?.({ attempt, maxAttempts: options.maxAttempts, delayMs, reason: errorLabel(error) });
      await sleep(delayMs);
    }
  }
}
