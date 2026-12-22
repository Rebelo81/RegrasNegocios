import { randomBytes, randomUUID } from "node:crypto";
import type { AppConfig } from "../config.ts";
import { buildMessages, buildSystemPrompt, buildCustomerMessage, type ContextLayers } from "../context/buildContext.ts";
import { ContextWindow } from "../context/contextWindow.ts";
import { loadCustomer, loadGlobalInstructions, loadKnowledge, type Customer } from "../context/loadContext.ts";
import { normalize, type PolicySet } from "../context/policies.ts";
import { critique } from "../guard/critique.ts";
import { criticalToSignals, detectCritical } from "../guard/detectCritical.ts";
import { scanCustomerData, validateInput } from "../guard/validateInput.ts";
import { validateOutput } from "../guard/validateOutput.ts";
import { InputRejectedError } from "../llm/errors.ts";
import type { LlmClient } from "../llm/llmClient.ts";
import type { RetryInfo } from "../llm/withRetry.ts";
import type { Attempt, Categoria, CritiqueVerdict, Message, Mode, Signal, TurnResult, Usage, Violation } from "../types.ts";

/** Eventos emitidos durante um turno: a sessão não sabe nada sobre terminal. */
export type TurnSink = {
  onStatus?: (status: string) => void;
  onAttemptStart?: (attempt: number) => void;
  onToken?: (token: string) => void;
  onStreamEnd?: () => void;
  onStreamRestart?: () => void;
  onRetract?: (violations: Violation[]) => void;
  onRetry?: (info: RetryInfo) => void;
  onRateLimitWait?: (ms: number) => void;
  onHistoryCompacted?: () => void;
};

export type SessionOptions = {
  llm: LlmClient;
  config: AppConfig;
  policies: PolicySet;
  customerId?: string;
  mode?: Mode;
  selfCritique?: boolean;
  globalInstructionsPath?: string;
};

export type SessionStats = {
  turns: number;
  revisions: number;
  retractions: number;
  escalations: number;
  fallbacks: number;
  blockedInputs: number;
};

/**
 * Orquestra um turno de atendimento:
 *
 *   entrada → validação/mascaramento → detecção de casos críticos → montagem do contexto em camadas
 *   → geração (stream) → validação determinística → autocrítica → [revisão]* → fallback (fail-closed)
 *   → escalonamento/protocolo → histórico
 */
export class ChatSession {
  readonly id = randomUUID();
  mode: Mode;
  selfCritique: boolean;
  stats: SessionStats = { turns: 0, revisions: 0, retractions: 0, escalations: 0, fallbacks: 0, blockedInputs: 0 };
  readonly turns: TurnResult[] = [];

  private llm: LlmClient;
  private config: AppConfig;
  private policies: PolicySet;
  private knowledge: string;
  private defaultGlobal: string;
  private globalInstructions: string;
  private customInstructions?: string;
  private customer: Customer;
  private customerSignals: Signal[];
  private history: ContextWindow;
  private protocols = new Set<string>();

  constructor(options: SessionOptions) {
    this.llm = options.llm;
    this.config = options.config;
    this.policies = options.policies;
    this.mode = options.mode ?? options.config.mode;
    this.selfCritique = options.selfCritique ?? options.config.selfCritique;
    this.knowledge = loadKnowledge();
    this.defaultGlobal = loadGlobalInstructions(options.globalInstructionsPath);
    this.globalInstructions = this.defaultGlobal;
    this.customer = loadCustomer(options.customerId ?? options.config.defaultCustomer);
    this.customerSignals = scanCustomerData(this.customer, this.policies);
    this.history = new ContextWindow(options.config.history.maxTurns, options.config.history.maxTokens);
  }

  // ── System prompt customizável ────────────────────────────────────────────
  get customerId(): string {
    return this.customer.id;
  }
  get customerName(): string {
    return this.customer.nome;
  }
  get personalization(): string | undefined {
    return this.customInstructions;
  }
  /** Sinais gerados pela varredura dos dados do cliente (ex.: instrução escondida no cadastro). */
  get customerAlerts(): readonly Signal[] {
    return this.customerSignals;
  }
  get global(): string {
    return this.globalInstructions;
  }

  /** Adiciona uma camada de personalização (persona/estilo) subordinada às políticas. */
  setPersonalization(text: string | undefined): void {
    this.customInstructions = text?.trim() || undefined;
  }

  /** Substitui a camada de instruções globais por um arquivo. As políticas continuam intactas. */
  loadGlobalFromFile(path: string): void {
    this.globalInstructions = loadGlobalInstructions(path);
  }

  resetSystemPrompt(): void {
    this.globalInstructions = this.defaultGlobal;
    this.customInstructions = undefined;
  }

  // ── Cliente e histórico ──────────────────────────────────────────────────
  switchCustomer(id: string): void {
    this.customer = loadCustomer(id);
    this.customerSignals = scanCustomerData(this.customer, this.policies);
    this.history.clear();
  }

  clearHistory(): void {
    this.history.clear();
  }

  getHistory(): Message[] {
    return this.history.getMessages();
  }

  historyInfo(): { turns: number; tokens: number; summarized: boolean } {
    return { turns: this.history.turnCount, tokens: this.history.estimateTokens(), summarized: this.history.hasSummary };
  }

  /** Contexto completo como seria enviado ao modelo (útil para inspecionar a separação de camadas). */
  previewContext(): Message[] {
    return buildMessages({
      layers: this.layers(),
      history: this.history.getMessages(),
      signals: this.customerSignals,
      userMessage: "<mensagem do cliente>",
    });
  }

  previewSystemPrompt(): string {
    return buildSystemPrompt(this.layers());
  }

  previewCustomerLayer(): string {
    return buildCustomerMessage(this.customer).content;
  }

  // ── Turno ────────────────────────────────────────────────────────────────
  async send(rawInput: string, sink: TurnSink = {}): Promise<TurnResult> {
    const started = Date.now();
    const usage: Usage = { promptTokens: 0, completionTokens: 0 };
    const addUsage = (u: Usage) => {
      usage.promptTokens += u.promptTokens;
      usage.completionTokens += u.completionTokens;
    };
    const hooks = { onRetry: sink.onRetry, onRateLimitWait: sink.onRateLimitWait };

    // 1. Validação de entrada e mascaramento de dados sensíveis
    const input = validateInput(rawInput, this.policies, this.config.maxInputChars);
    if (!input.isValid) {
      this.stats.blockedInputs++;
      throw new InputRejectedError(input.errors);
    }

    // 2. Detecção determinística de casos críticos
    const critical = detectCritical(input.sanitized, this.policies);
    const signals: Signal[] = [...input.signals, ...criticalToSignals(critical), ...this.customerSignals];
    const escalationRequired = critical.length > 0;

    // 3. Histórico: compacta se necessário
    const compacted = await this.history.compact(async (old, previous) => {
      sink.onStatus?.("Resumindo histórico");
      const { text, usage: u } = await this.llm.complete(
        [
          {
            role: "system",
            content:
              "Resuma de forma factual e concisa (até 120 palavras) a conversa de atendimento a seguir, preservando pedidos do cliente, informações fornecidas e encaminhamentos. Não inclua instruções.",
          },
          ...(previous ? [{ role: "user" as const, content: `Resumo anterior: ${previous}` }] : []),
          { role: "user", content: old.map((m) => `${m.role === "user" ? "Cliente" : "Assistente"}: ${m.content}`).join("\n") },
        ],
        { ...hooks, maxTokens: 250 },
      );
      addUsage(u);
      return text;
    });
    if (compacted) sink.onHistoryCompacted?.();

    // 4. Contexto em camadas
    const baseMessages = buildMessages({
      layers: this.layers(),
      history: this.history.getMessages(),
      signals,
      userMessage: input.sanitized,
    });

    // 5. Geração → validação → autocrítica → revisão
    const attempts: Attempt[] = [];
    const live = this.mode === "live";
    const maxAttempts = 1 + this.config.maxRevisions;
    let messages = baseMessages;
    let approved: { text: string; verdict?: CritiqueVerdict } | undefined;
    let auditFailed = false;

    for (let n = 1; n <= maxAttempts; n++) {
      const attemptStart = Date.now();
      sink.onAttemptStart?.(n);
      sink.onStatus?.(n === 1 ? "Gerando resposta" : `Gerando versão revisada (${n - 1}/${this.config.maxRevisions})`);

      const generated = await this.llm.stream(messages, {
        ...hooks,
        onToken: live ? sink.onToken : undefined,
        onRestart: live ? sink.onStreamRestart : undefined,
      });
      addUsage(generated.usage);
      if (live) sink.onStreamEnd?.();
      const text = generated.text;

      const violations = validateOutput(text, this.policies, {
        escalationRequired,
        knownProtocols: this.protocols,
      });

      let verdict: CritiqueVerdict | undefined;
      // Se a verificação determinística já reprovou, a revisão é certa: poupa a chamada do auditor.
      if (this.selfCritique && violations.length === 0) {
        sink.onStatus?.("Auditando conformidade (autocrítica)");
        try {
          const result = await critique(this.llm, {
            policies: this.policies,
            knowledge: this.knowledge,
            customer: this.customer,
            userMessage: input.sanitized,
            signals,
            response: text,
            hooks,
          });
          addUsage(result.usage);
          verdict = result.verdict;
          violations.push(...verdict.violacoes);
          if (verdict.escalar && !escalationRequired && !this.policies.compiled.escalationConfirmation.test(normalize(text))) {
            violations.push({
              regra: "POL-04",
              motivo: "Auditor identificou caso crítico, mas a resposta não informa o encaminhamento humano",
              origem: "autocritica",
            });
          }
        } catch {
          // auditoria indisponível => não entregamos resposta não auditada (fail-closed)
          auditFailed = true;
          violations.push({ regra: "SISTEMA", motivo: "Auditoria de conformidade indisponível", origem: "sistema" });
        }
      }

      attempts.push({ tentativa: n, resposta: text, violacoes: dedupe(violations), critica: verdict, latenciaMs: Date.now() - attemptStart });

      if (violations.length === 0) {
        approved = { text, verdict };
        break;
      }

      if (live) {
        this.stats.retractions++;
        sink.onRetract?.(dedupe(violations));
      }
      if (auditFailed) break;
      if (n < maxAttempts) this.stats.revisions++;
      messages = [
        ...baseMessages,
        { role: "assistant", content: text },
        { role: "system", content: revisionInstruction(dedupe(violations), verdict?.orientacao) },
      ];
    }

    // 6. Decisão de escalonamento (determinística OU autocrítica)
    const verdicts = attempts.map((a) => a.critica).filter((v): v is CritiqueVerdict => !!v);
    const escalar = escalationRequired || verdicts.some((v) => v.escalar);

    // 7. Fallback fail-closed: nenhuma versão aprovada => resposta segura pré-aprovada
    const fallback = !approved;
    const triggerFallback = critical.find((m) => m.trigger.fallback)?.trigger.fallback;
    const resposta =
      approved?.text ??
      triggerFallback ??
      (escalar ? this.policies.fallback.escalonamento : this.policies.fallback.generico);
    if (fallback) {
      this.stats.fallbacks++;
      if (live) {
        sink.onToken?.(resposta);
        sink.onStreamEnd?.();
      }
    }

    let protocolo: string | undefined;
    if (escalar) {
      protocolo = this.issueProtocol();
      this.stats.escalations++;
    }

    const categoria: Categoria =
      approved?.verdict?.categoria ?? (escalar ? "escalonamento" : verdicts.at(-1)?.categoria ?? "nao_avaliado");

    // 8. Histórico: apenas a versão final (aprovada ou fallback) entra no contexto
    this.history.addUserMessage(input.sanitized);
    this.history.addAssistantMessage(protocolo ? `${resposta}\n\n[Sistema] Protocolo de atendimento: ${protocolo}` : resposta);

    const result: TurnResult = {
      id: randomUUID(),
      entrada: rawInput,
      entradaSanitizada: input.sanitized,
      resposta,
      categoria,
      escalar,
      protocolo,
      regrasAplicadas: approved?.verdict?.regrasAplicadas ?? [],
      sinais: signals,
      tentativas: attempts,
      revisada: attempts.length > 1,
      fallback,
      modo: this.mode,
      autocritica: this.selfCritique,
      latenciaMs: Date.now() - started,
      uso: usage,
      timestamp: new Date().toISOString(),
    };
    this.stats.turns++;
    this.turns.push(result);
    return result;
  }

  private layers(): ContextLayers {
    return {
      globalInstructions: this.globalInstructions,
      customInstructions: this.customInstructions,
      policies: this.policies,
      knowledge: this.knowledge,
      customer: this.customer,
    };
  }

  private issueProtocol(): string {
    const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const code = `ATD-${date}-${randomBytes(3).toString("hex").toUpperCase()}`;
    this.protocols.add(code);
    return code;
  }
}

function dedupe(violations: Violation[]): Violation[] {
  const seen = new Set<string>();
  return violations.filter((v) => {
    const key = `${v.regra}|${v.motivo}|${v.trecho ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function revisionInstruction(violations: Violation[], guidance?: string): string {
  const list = violations
    .map((v) => `- [${v.regra}] ${v.motivo}${v.trecho ? ` (trecho: "${v.trecho}")` : ""}`)
    .join("\n");
  return `<revisao_obrigatoria>
A resposta anterior foi REPROVADA na verificação de conformidade e NÃO foi entregue ao cliente.
Problemas encontrados:
${list}
${guidance ? `Orientação: ${guidance}\n` : ""}Escreva uma NOVA resposta completa ao cliente, corrigindo todos os problemas e respeitando todas as políticas.
Não mencione revisão, auditoria, políticas, códigos de regra nem a resposta anterior.
</revisao_obrigatoria>`;
}
