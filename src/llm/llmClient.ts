import OpenAI from "openai";
import type { AppConfig } from "../config.ts";
import { estimateTokens } from "../context/contextWindow.ts";
import type { Message, Usage } from "../types.ts";
import { RetryableError } from "./errors.ts";
import { RateLimiter } from "./rateLimiter.ts";
import { withRetry, type RetryInfo } from "./withRetry.ts";

export type CallHooks = {
  onRetry?: (info: RetryInfo) => void;
  onRateLimitWait?: (ms: number) => void;
};

export type CallOptions = CallHooks & {
  model?: string;
  temperature?: number;
  maxTokens?: number;
};

export type StreamOptions = CallOptions & {
  onToken?: (token: string) => void;
  /** Chamado quando o stream falha depois de já ter emitido tokens e será reiniciado. */
  onRestart?: () => void;
};

export type LlmStats = {
  requests: number;
  retries: number;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
  promptTokens: number;
  completionTokens: number;
};

/**
 * Wrapper único de acesso à OpenAI: toda chamada passa por rate limit (RPM/TPM),
 * retry com backoff e contabilização de uso. O retry nativo do SDK fica desligado
 * (maxRetries: 0) para que a política de retry seja explícita e observável.
 */
export class LlmClient {
  stats: LlmStats = {
    requests: 0,
    retries: 0,
    rateLimitWaits: 0,
    rateLimitWaitMs: 0,
    promptTokens: 0,
    completionTokens: 0,
  };

  private client: OpenAI;
  private config: AppConfig;
  private limiter: RateLimiter;

  constructor(config: AppConfig, client?: OpenAI) {
    this.config = config;
    this.client =
      client ?? new OpenAI({ apiKey: config.apiKey, timeout: config.requestTimeoutMs, maxRetries: 0 });
    this.limiter = new RateLimiter({ maxRequests: config.rateLimit.rpm, maxCost: config.rateLimit.tpm });
  }

  /** Geração com stream: tokens são entregues via onToken à medida que chegam. */
  async stream(messages: Message[], options: StreamOptions = {}): Promise<{ text: string; usage: Usage }> {
    const maxTokens = options.maxTokens ?? this.config.maxOutputTokens;
    return this.run(messages, maxTokens, options, async () => {
      let text = "";
      let usage: Usage = { promptTokens: 0, completionTokens: 0 };
      let emitted = false;
      try {
        const stream = await this.client.chat.completions.create({
          model: options.model ?? this.config.model,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: maxTokens,
          ...temperatureParam(options.temperature ?? this.config.temperature),
        });
        for await (const chunk of stream) {
          const delta = chunk.choices[0]?.delta?.content;
          if (delta) {
            text += delta;
            emitted = true;
            options.onToken?.(delta);
          }
          if (chunk.usage) {
            usage = { promptTokens: chunk.usage.prompt_tokens, completionTokens: chunk.usage.completion_tokens };
          }
        }
      } catch (error) {
        if (emitted) options.onRestart?.();
        throw error;
      }
      if (!text.trim()) throw new RetryableError("resposta vazia do modelo");
      return { text: text.trim(), usage };
    });
  }

  /** Geração sem stream (ex.: resumo do histórico). */
  async complete(messages: Message[], options: CallOptions = {}): Promise<{ text: string; usage: Usage }> {
    const maxTokens = options.maxTokens ?? this.config.maxOutputTokens;
    return this.run(messages, maxTokens, options, async () => {
      const response = await this.client.chat.completions.create({
        model: options.model ?? this.config.model,
        messages,
        max_completion_tokens: maxTokens,
        ...temperatureParam(options.temperature ?? this.config.temperature),
      });
      const text = response.choices[0]?.message?.content?.trim() ?? "";
      if (!text) throw new RetryableError("resposta vazia do modelo");
      return { text, usage: toUsage(response.usage) };
    });
  }

  /** Saída estruturada em JSON (autocrítica e juiz). JSON inválido é tratado como erro transitório. */
  async json<T>(messages: Message[], options: CallOptions = {}): Promise<{ data: T; usage: Usage }> {
    const maxTokens = options.maxTokens ?? 700;
    return this.run(messages, maxTokens, options, async () => {
      const response = await this.client.chat.completions.create({
        model: options.model ?? this.config.criticModel,
        messages,
        response_format: { type: "json_object" },
        max_completion_tokens: maxTokens,
        ...temperatureParam(options.temperature ?? this.config.criticTemperature),
      });
      const raw = response.choices[0]?.message?.content ?? "";
      try {
        return { data: JSON.parse(raw) as T, usage: toUsage(response.usage) };
      } catch {
        throw new RetryableError("JSON inválido retornado pelo modelo");
      }
    });
  }

  private async run<R extends { usage: Usage }>(
    messages: Message[],
    maxTokens: number,
    hooks: CallHooks,
    call: () => Promise<R>,
  ): Promise<R> {
    const estimatedCost = estimateTokens(messages) + maxTokens;
    const result = await withRetry(
      async () => {
        const waited = await this.limiter.acquire(estimatedCost, (ms) => {
          this.stats.rateLimitWaits++;
          hooks.onRateLimitWait?.(ms);
        });
        this.stats.rateLimitWaitMs += waited;
        this.stats.requests++;
        return call();
      },
      {
        ...this.config.retry,
        onRetry: (info) => {
          this.stats.retries++;
          hooks.onRetry?.(info);
        },
      },
    );
    this.stats.promptTokens += result.usage.promptTokens;
    this.stats.completionTokens += result.usage.completionTokens;
    return result;
  }
}

function temperatureParam(value: number | undefined): { temperature?: number } {
  return value === undefined ? {} : { temperature: value };
}

function toUsage(usage: OpenAI.CompletionUsage | undefined | null): Usage {
  return { promptTokens: usage?.prompt_tokens ?? 0, completionTokens: usage?.completion_tokens ?? 0 };
}
