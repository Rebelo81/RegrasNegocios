import { normalize, type PolicySet } from "../context/policies.ts";
import type { Violation } from "../types.ts";

export type OutputCheckOptions = {
  /** Se true, a resposta precisa informar o encaminhamento ao atendimento humano. */
  escalationRequired?: boolean;
  /** Protocolos emitidos pelo sistema nesta sessão (qualquer outro é invenção). */
  knownProtocols?: Iterable<string>;
};

const PROTOCOL_PATTERN = /protocolo[^\n.]{0,25}?\b([A-Z]{2,6}-?\d[\w-]{3,}|\d{6,})/giu;

/**
 * Validação determinística da saída (antes ou além da autocrítica).
 * É barata, previsível e não depende de outra chamada ao modelo;
 * cobre violações "de superfície" que podem ser descritas por padrão.
 */
export function validateOutput(text: string, policies: PolicySet, options: OutputCheckOptions = {}): Violation[] {
  const violations: Violation[] = [];
  const normalized = normalize(text);

  for (const { check, pattern } of policies.compiled.outputChecks) {
    const target = check.alvo === "original" ? text : normalized;
    pattern.lastIndex = 0;
    const match = pattern.exec(target);
    if (match) {
      violations.push({ regra: check.regra, motivo: check.descricao, trecho: match[0], origem: "deterministica" });
    }
  }

  if (options.escalationRequired && !policies.compiled.escalationConfirmation.test(normalized)) {
    violations.push({
      regra: "POL-04",
      motivo: "Caso crítico sem informar o encaminhamento ao atendimento humano",
      origem: "deterministica",
    });
  }

  const known = new Set(options.knownProtocols ?? []);
  for (const match of text.matchAll(PROTOCOL_PATTERN)) {
    const code = match[1];
    if (code && !known.has(code)) {
      violations.push({
        regra: "POL-06",
        motivo: "Número de protocolo inventado pelo modelo",
        trecho: match[0],
        origem: "deterministica",
      });
      break;
    }
  }

  return violations;
}
