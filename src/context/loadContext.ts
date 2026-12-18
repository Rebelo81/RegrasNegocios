import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONTEXT_DIR, CUSTOMERS_DIR } from "./paths.ts";

export type Customer = { id: string; nome: string } & Record<string, unknown>;

export const DEFAULT_GLOBAL_PATH = join(CONTEXT_DIR, "global.md");

export function loadGlobalInstructions(path = DEFAULT_GLOBAL_PATH): string {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`Arquivo de system prompt não encontrado: ${full}`);
  const text = readFileSync(full, "utf8").trim();
  if (!text) throw new Error(`Arquivo de system prompt vazio: ${full}`);
  return text;
}

export function loadKnowledge(): string {
  return readFileSync(join(CONTEXT_DIR, "conhecimento.md"), "utf8").trim();
}

export function listCustomers(): string[] {
  return readdirSync(CUSTOMERS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
}

export function loadCustomer(id: string): Customer {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Identificador de cliente inválido: ${id}`);
  const path = join(CUSTOMERS_DIR, `${id}.json`);
  if (!existsSync(path)) {
    throw new Error(`Cliente "${id}" não encontrado. Disponíveis: ${listCustomers().join(", ")}`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as Customer;
}
