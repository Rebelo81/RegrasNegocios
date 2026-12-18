import { normalize, type EscalationTrigger, type PolicySet } from "../context/policies.ts";
import type { Signal } from "../types.ts";

export type CriticalMatch = { trigger: EscalationTrigger; trecho: string };

/**
 * Detecção determinística de casos críticos (POL-04).
 * Não depende do modelo: se um gatilho casar, o escalonamento é obrigatório.
 * A autocrítica ainda pode escalar casos que os padrões não capturaram.
 */
export function detectCritical(text: string, policies: PolicySet): CriticalMatch[] {
  const normalized = normalize(text);
  const matches: CriticalMatch[] = [];
  for (const { trigger, patterns } of policies.compiled.triggers) {
    for (const pattern of patterns) {
      const match = normalized.match(pattern);
      if (match) {
        matches.push({ trigger, trecho: match[0] });
        break;
      }
    }
  }
  return matches;
}

export function criticalToSignals(matches: CriticalMatch[]): Signal[] {
  return matches.map(({ trigger, trecho }) => ({
    codigo: "ESCALONAMENTO_OBRIGATORIO",
    regra: "POL-04",
    descricao: `${trigger.descricao} (gatilho ${trigger.id}, trecho: "${trecho}")`,
    orientacao: trigger.orientacao,
  }));
}
