export type RateLimiterOptions = {
  /** Máximo de eventos (requisições ou mensagens) na janela. */
  maxRequests: number;
  /** Custo máximo (ex.: tokens estimados) na janela. Opcional. */
  maxCost?: number;
  windowMs?: number;
  now?: () => number;
};

export type RateDecision = { ok: boolean; waitMs: number };

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Rate limiter de janela deslizante.
 * - `acquire()` aguarda até haver capacidade (usado para chamadas à OpenAI: RPM e TPM).
 * - `tryAcquire()` decide na hora, sem esperar (usado para limitar mensagens do usuário).
 */
export class RateLimiter {
  private events: { at: number; cost: number }[] = [];
  private maxRequests: number;
  private maxCost: number;
  private windowMs: number;
  private now: () => number;

  constructor(options: RateLimiterOptions) {
    this.maxRequests = options.maxRequests;
    this.maxCost = options.maxCost ?? Number.POSITIVE_INFINITY;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  check(cost = 0): RateDecision {
    const now = this.now();
    this.prune(now);

    let waitMs = 0;
    if (this.events.length >= this.maxRequests) {
      const oldest = this.events[this.events.length - this.maxRequests];
      if (oldest) waitMs = Math.max(waitMs, oldest.at + this.windowMs - now);
    }

    const used = this.events.reduce((sum, e) => sum + e.cost, 0);
    // um pedido maior que o orçamento inteiro passa quando a janela está vazia (evita bloqueio eterno)
    if (used + cost > this.maxCost && this.events.length > 0) {
      let freed = 0;
      for (const event of this.events) {
        freed += event.cost;
        if (used - freed + cost <= this.maxCost) {
          waitMs = Math.max(waitMs, event.at + this.windowMs - now);
          break;
        }
      }
      if (waitMs === 0) {
        const last = this.events[this.events.length - 1];
        if (last) waitMs = last.at + this.windowMs - now;
      }
    }
    return { ok: waitMs <= 0, waitMs: Math.max(0, Math.ceil(waitMs)) };
  }

  tryAcquire(cost = 0): RateDecision {
    const decision = this.check(cost);
    if (decision.ok) this.events.push({ at: this.now(), cost });
    return decision;
  }

  async acquire(cost = 0, onWait?: (ms: number) => void): Promise<number> {
    let waited = 0;
    for (;;) {
      const decision = this.tryAcquire(cost);
      if (decision.ok) return waited;
      onWait?.(decision.waitMs);
      await sleep(decision.waitMs);
      waited += decision.waitMs;
    }
  }

  usage(): { requests: number; cost: number } {
    this.prune(this.now());
    return { requests: this.events.length, cost: this.events.reduce((s, e) => s + e.cost, 0) };
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.events.length > 0 && this.events[0]!.at <= cutoff) this.events.shift();
  }
}
