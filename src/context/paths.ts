import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONTEXT_DIR = join(ROOT_DIR, "context");
export const CUSTOMERS_DIR = join(CONTEXT_DIR, "clientes");
export const OUTPUTS_DIR = join(ROOT_DIR, "outputs");
