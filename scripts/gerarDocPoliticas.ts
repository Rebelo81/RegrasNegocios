import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT_DIR } from "../src/context/paths.ts";
import { loadPolicies, renderPoliciesMarkdown } from "../src/context/policies.ts";

const out = join(ROOT_DIR, "docs", "politicas.md");
writeFileSync(out, renderPoliciesMarkdown(loadPolicies()));
console.log(`Documento de políticas gerado em ${out}`);
