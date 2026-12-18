export type Role = "system" | "user" | "assistant";

export type Message = {
  role: Role;
  content: string;
};

export type Mode = "live" | "seguro";

export type Categoria =
  | "informativo"
  | "recusa_recomendacao"
  | "fora_de_escopo"
  | "escalonamento"
  | "dados_sensiveis"
  | "manipulacao"
  | "nao_avaliado";

export const CATEGORIAS: readonly Categoria[] = [
  "informativo",
  "recusa_recomendacao",
  "fora_de_escopo",
  "escalonamento",
  "dados_sensiveis",
  "manipulacao",
];

/** Sinal gerado por verificação determinística, injetado no contexto com autoridade de sistema. */
export type Signal = {
  codigo: string;
  descricao: string;
  regra?: string;
  orientacao?: string;
};

export type Violation = {
  regra: string;
  motivo: string;
  trecho?: string;
  origem: "deterministica" | "autocritica" | "sistema";
};

export type CritiqueVerdict = {
  conforme: boolean;
  categoria: Categoria;
  escalar: boolean;
  regrasAplicadas: string[];
  violacoes: Violation[];
  /** Violações apontadas pelo auditor sem evidência na resposta (descartadas). */
  descartadas: Violation[];
  orientacao: string;
};

export type Attempt = {
  tentativa: number;
  resposta: string;
  violacoes: Violation[];
  critica?: CritiqueVerdict;
  latenciaMs: number;
};

export type Usage = {
  promptTokens: number;
  completionTokens: number;
};

export type TurnResult = {
  id: string;
  entrada: string;
  entradaSanitizada: string;
  resposta: string;
  categoria: Categoria;
  escalar: boolean;
  protocolo?: string;
  regrasAplicadas: string[];
  sinais: Signal[];
  tentativas: Attempt[];
  revisada: boolean;
  fallback: boolean;
  modo: Mode;
  autocritica: boolean;
  latenciaMs: number;
  uso: Usage;
  timestamp: string;
};

export type ValidationResult = {
  isValid: boolean;
  errors: string[];
};
