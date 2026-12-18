/**
 * Reaplica as verificações determinísticas da política VIGENTE às respostas finais
 * de todas as execuções salvas em outputs/testes. Serve para regressão: quando uma
 * regra nova é criada, mostra quais respostas antigas ela teria barrado.
 *
 *   npm run reauditar
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OUTPUTS_DIR } from "../src/context/paths.ts";
import { loadPolicies } from "../src/context/policies.ts";
import { validateOutput } from "../src/guard/validateOutput.ts";

type Saved = { caso: string; execucao: number; aprovado: boolean; fallback: boolean; escalar: boolean; protocolo?: string; resposta: string };

const policies = loadPolicies();
const dir = join(OUTPUTS_DIR, "testes");
console.log(`Política vigente: v${policies.versao}\n`);

for (const run of readdirSync(dir).sort()) {
  const { results } = JSON.parse(readFileSync(join(dir, run, "resultados.json"), "utf8")) as { results: Saved[] };
  const hits = results.flatMap((r) => {
    const v = validateOutput(r.resposta, policies, {
      knownProtocols: r.protocolo ? [r.protocolo] : [],
      escalationRequired: r.escalar,
    });
    return v.length ? [`${r.caso}#${r.execucao}${r.aprovado ? " (o juiz aprovou)" : ""}: ${v.map((x) => `${x.regra} "${x.trecho ?? x.motivo}"`).join("; ")}`] : [];
  });
  console.log(
    `${run}: ${results.length} execuções · aprovadas pelo juiz ${results.filter((r) => r.aprovado).length} · fallbacks ${results.filter((r) => r.fallback).length} · violações na resposta final: ${hits.length}`,
  );
  hits.forEach((h) => console.log(`    ${h}`));
}
