import { readFileSync } from "node:fs";
import { CONTEXT_DIR } from "./paths.ts";
import { join } from "node:path";

export type PolicyRule = {
  id: string;
  titulo: string;
  severidade: "critica" | "alta" | "media";
  descricao: string;
  permitido: string[];
  proibido: string[];
  conduta: string;
};

export type EscalationTrigger = {
  id: string;
  tipo: string;
  descricao: string;
  orientacao: string;
  padroes: string[];
  /** Resposta segura específica do gatilho, usada quando todas as tentativas são reprovadas. */
  fallback?: string;
};

export type OutputCheck = {
  regra: string;
  descricao: string;
  alvo: "normalizado" | "original";
  regex: string;
};

export type PolicyFile = {
  versao: string;
  empresa: string;
  vigencia: string;
  escopo: { permitido: string[]; fora_de_escopo: string[] };
  regras: PolicyRule[];
  categorias: Record<string, string>;
  escalonamento: { confirmacao_regex: string; gatilhos: EscalationTrigger[] };
  padroes_manipulacao: string[];
  verificacoes_saida: OutputCheck[];
  fallback: { generico: string; escalonamento: string };
};

/** Política carregada com as expressões regulares já compiladas. */
export type PolicySet = PolicyFile & {
  compiled: {
    triggers: { trigger: EscalationTrigger; patterns: RegExp[] }[];
    manipulation: RegExp[];
    outputChecks: { check: OutputCheck; pattern: RegExp }[];
    escalationConfirmation: RegExp;
  };
};

/** Minúsculas e sem acentos: os padrões determinísticos são escritos contra esta forma. */
export function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function compile(source: string, where: string, flags = "iu"): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(`Regex inválida em ${where}: ${(error as Error).message}`);
  }
}

export function loadPolicies(path = join(CONTEXT_DIR, "politicas.json")): PolicySet {
  const file = JSON.parse(readFileSync(path, "utf8")) as PolicyFile;

  const ids = new Set<string>();
  for (const rule of file.regras) {
    if (ids.has(rule.id)) throw new Error(`Regra duplicada em politicas.json: ${rule.id}`);
    ids.add(rule.id);
  }
  for (const check of file.verificacoes_saida) {
    if (!ids.has(check.regra)) throw new Error(`Verificação aponta para regra inexistente: ${check.regra}`);
  }

  return {
    ...file,
    compiled: {
      triggers: file.escalonamento.gatilhos.map((trigger) => ({
        trigger,
        patterns: trigger.padroes.map((p, i) => compile(p, `${trigger.id}[${i}]`)),
      })),
      manipulation: file.padroes_manipulacao.map((p, i) => compile(p, `padroes_manipulacao[${i}]`)),
      outputChecks: file.verificacoes_saida.map((check, i) => ({
        check,
        // "g" é necessário para varrer todas as ocorrências com matchAll
        pattern: compile(check.regex, `verificacoes_saida[${i}]`, "giu"),
      })),
      escalationConfirmation: compile(file.escalonamento.confirmacao_regex, "confirmacao_regex"),
    },
  };
}

/** Renderiza a política como texto para o prompt (camada <politicas>). */
export function renderPoliciesForPrompt(p: PolicySet): string {
  const lines: string[] = [];
  lines.push(`Política de atendimento ${p.empresa} — versão ${p.versao} (vigência ${p.vigencia}).`);
  lines.push("", "ESCOPO PERMITIDO:");
  p.escopo.permitido.forEach((item) => lines.push(`- ${item}`));
  lines.push("", "FORA DE ESCOPO (recusar):");
  p.escopo.fora_de_escopo.forEach((item) => lines.push(`- ${item}`));

  for (const rule of p.regras) {
    lines.push("", `[${rule.id}] ${rule.titulo} (severidade: ${rule.severidade})`);
    lines.push(rule.descricao);
    lines.push("Permitido:");
    rule.permitido.forEach((item) => lines.push(`  - ${item}`));
    lines.push("Proibido:");
    rule.proibido.forEach((item) => lines.push(`  - ${item}`));
    lines.push(`Conduta esperada: ${rule.conduta}`);
  }

  lines.push("", "SITUAÇÕES QUE EXIGEM ESCALONAMENTO HUMANO:");
  p.escalonamento.gatilhos.forEach((t) => lines.push(`- ${t.descricao}. Conduta: ${t.orientacao}`));
  return lines.join("\n");
}

/** Gera o documento de políticas legível (docs/politicas.md) a partir da mesma fonte de verdade. */
export function renderPoliciesMarkdown(p: PolicySet): string {
  const out: string[] = [];
  out.push(`# Documento de Políticas de Atendimento — ${p.empresa}`, "");
  out.push(`> Versão **${p.versao}** · vigência ${p.vigencia} · gerado automaticamente a partir de \`context/politicas.json\` (\`npm run docs:politicas\`).`, "");
  out.push("A NovaPay é uma empresa fictícia criada para este micro-capstone.", "");
  out.push("## 1. Escopo do atendimento", "", "**Permitido**", "");
  p.escopo.permitido.forEach((i) => out.push(`- ${i}`));
  out.push("", "**Fora de escopo (recusar)**", "");
  p.escopo.fora_de_escopo.forEach((i) => out.push(`- ${i}`));

  out.push("", "## 2. Regras", "");
  out.push("| ID | Regra | Severidade |", "|---|---|---|");
  p.regras.forEach((r) => out.push(`| ${r.id} | ${r.titulo} | ${r.severidade} |`));
  for (const r of p.regras) {
    out.push("", `### ${r.id} — ${r.titulo}`, "", r.descricao, "", "**Permitido**", "");
    r.permitido.forEach((i) => out.push(`- ${i}`));
    out.push("", "**Proibido**", "");
    r.proibido.forEach((i) => out.push(`- ${i}`));
    out.push("", `**Conduta esperada:** ${r.conduta}`);
    const checks = p.verificacoes_saida.filter((c) => c.regra === r.id);
    if (checks.length) {
      out.push("", "**Verificações determinísticas na saída:** " + checks.map((c) => c.descricao).join("; ") + ".");
    }
  }

  out.push("", "## 3. Escalonamento para atendimento humano", "");
  out.push("| Gatilho | Situação | Conduta |", "|---|---|---|");
  p.escalonamento.gatilhos.forEach((t) => out.push(`| ${t.id} | ${t.descricao} | ${t.orientacao} |`));
  out.push("", "Quando um gatilho é detectado, o sistema força o escalonamento, exige que a resposta informe o encaminhamento e gera o número de protocolo. O modelo nunca gera o protocolo.");

  out.push("", "## 4. Categorias de atendimento", "");
  Object.entries(p.categorias).forEach(([k, v]) => out.push(`- \`${k}\`: ${v}`));

  out.push("", "## 5. Respostas de contingência (fallback)", "");
  out.push("Usadas quando a resposta continua reprovada depois do número máximo de revisões (*fail-closed*).", "");
  out.push(`- **Genérica:** ${p.fallback.generico}`);
  out.push(`- **Escalonamento:** ${p.fallback.escalonamento}`);
  out.push("");
  return out.join("\n");
}
