import { normalizeForMatch } from '../text/normalize.js';

/**
 * Evaluación offline del sistema de preguntas. Un caso declara qué hechos debe contener la
 * respuesta y de qué documentos debe salir; los scorers son deterministas (sin LLM) para que el
 * resultado sea reproducible y barato. El juez LLM (fidelidad) es opcional y se suma aparte.
 */
export type EvalCategory = 'single-hop' | 'multi-hop' | 'thematic' | 'unanswerable';

export interface EvalCase {
  readonly id: string;
  readonly question: string;
  readonly category: EvalCategory;
  /** false ⇒ los documentos no contienen la respuesta: lo correcto es declarar contexto insuficiente. */
  readonly answerable: boolean;
  /**
   * Hechos que la respuesta debe mencionar. Cada hecho es una lista de alternativas válidas
   * (basta una): `[["Andrés Pons"], ["72 horas", "72 h"]]`.
   */
  readonly facts: readonly (readonly string[])[];
  /** Fragmentos de título de los documentos que deberían aparecer entre las citas. */
  readonly sources: readonly string[];
  readonly maxHops?: number;
}

/** Lo que el sistema respondió, reducido a lo que miden los scorers. */
export interface EvalObservation {
  readonly answer: string;
  readonly insufficientContext: boolean;
  /** Títulos de los documentos que respaldan las citas (evidencias de relaciones y fragmentos). */
  readonly citedDocuments: readonly string[];
  readonly citations: number;
  readonly invalidCitations: number;
  readonly latencyMs: number;
}

export interface Thresholds {
  /** Proporción mínima de hechos esperados presentes en la respuesta. */
  readonly minFactRecall: number;
  /** Proporción mínima de documentos esperados presentes entre las citas. */
  readonly minSourceRecall: number;
  /** Fidelidad mínima según el juez (solo si hubo juez). */
  readonly minFaithfulness: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  minFactRecall: 1,
  minSourceRecall: 0.5,
  minFaithfulness: 0.8,
};

export interface CaseScore {
  /** Los casos sin respuesta no cuentan en las medias de hechos y fuentes. */
  readonly answerable: boolean;
  readonly factRecall: number;
  readonly missingFacts: readonly string[];
  readonly sourceRecall: number;
  readonly missingSources: readonly string[];
  /** Citas válidas / citas emitidas por el modelo (las inventadas se eliminan pero penalizan). */
  readonly citationValidity: number;
  /** null si no hubo juez. */
  readonly faithfulness: number | null;
  readonly passed: boolean;
  /** Motivos de fallo legibles; vacío si pasó. */
  readonly failures: readonly string[];
}

const contains = (haystack: string, needle: string): boolean => haystack.includes(normalizeForMatch(needle));

export function scoreCase(
  evalCase: EvalCase,
  observation: EvalObservation,
  options: { faithfulness?: number | null; thresholds?: Thresholds } = {},
): CaseScore {
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  const faithfulness = options.faithfulness ?? null;
  const answer = normalizeForMatch(observation.answer);
  const cited = normalizeForMatch(observation.citedDocuments.join('\n'));

  const missingFacts = evalCase.facts
    .filter((alternatives) => !alternatives.some((a) => contains(answer, a)))
    .map((alternatives) => alternatives.join(' | '));
  const missingSources = evalCase.sources.filter((s) => !contains(cited, s));
  const factRecall = ratio(evalCase.facts.length - missingFacts.length, evalCase.facts.length);
  const sourceRecall = ratio(evalCase.sources.length - missingSources.length, evalCase.sources.length);
  const emitted = observation.citations + observation.invalidCitations;
  const citationValidity = ratio(observation.citations, emitted);

  const failures: string[] = [];
  if (!evalCase.answerable) {
    if (!observation.insufficientContext) failures.push('debía declarar contexto insuficiente');
  } else {
    if (observation.insufficientContext) failures.push('declaró contexto insuficiente');
    if (factRecall < thresholds.minFactRecall) failures.push(`faltan hechos: ${missingFacts.join('; ')}`);
    if (sourceRecall < thresholds.minSourceRecall) {
      failures.push(`faltan fuentes: ${missingSources.join('; ')}`);
    }
    if (faithfulness !== null && faithfulness < thresholds.minFaithfulness) {
      failures.push(`fidelidad ${faithfulness.toFixed(2)} < ${thresholds.minFaithfulness}`);
    }
  }

  return {
    answerable: evalCase.answerable,
    factRecall,
    missingFacts,
    sourceRecall,
    missingSources,
    citationValidity,
    faithfulness,
    passed: failures.length === 0,
    failures,
  };
}

/** x/total con total=0 ⇒ 1 (nada que exigir = cumplido). */
function ratio(x: number, total: number): number {
  return total === 0 ? 1 : x / total;
}

export interface ScoreSummary {
  readonly cases: number;
  readonly passed: number;
  readonly passRate: number;
  readonly factRecall: number;
  readonly sourceRecall: number;
  readonly citationValidity: number;
  /** Media sobre los casos juzgados; null si ninguno lo fue. */
  readonly faithfulness: number | null;
  readonly errors: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface ScoredRun {
  readonly score: CaseScore | null;
  /** Error al ejecutar el caso (p. ej. fallo del proveedor): cuenta como no superado. */
  readonly error: string | null;
  readonly latencyMs: number;
}

export function summarize(runs: readonly ScoredRun[]): ScoreSummary {
  const scored = runs.flatMap((r) => (r.score ? [r.score] : []));
  const mean = (values: readonly number[]): number =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const answerable = scored.filter((s) => s.answerable);
  const judged = scored.flatMap((s) => (s.faithfulness === null ? [] : [s.faithfulness]));
  const passed = scored.filter((s) => s.passed).length;
  const latencies = runs.map((r) => r.latencyMs).sort((a, b) => a - b);
  return {
    cases: runs.length,
    passed,
    passRate: ratio(passed, runs.length),
    factRecall: mean(answerable.map((s) => s.factRecall)),
    sourceRecall: mean(answerable.map((s) => s.sourceRecall)),
    citationValidity: mean(scored.map((s) => s.citationValidity)),
    faithfulness: judged.length ? mean(judged) : null,
    errors: runs.filter((r) => r.error !== null).length,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
  };
}

/** Percentil por el método del rango más cercano sobre una lista ya ordenada. */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export interface HeadToHead {
  readonly baseline: string;
  readonly candidate: string;
  /** El candidato pasa y la línea base no. */
  readonly wins: readonly string[];
  /** La línea base pasa y el candidato no. */
  readonly losses: readonly string[];
  readonly ties: number;
  readonly passRateDelta: number;
  readonly factRecallDelta: number;
}

/** Comparación caso a caso entre dos modos (mismo orden de casos en ambas listas). */
export function compareRuns(
  baseline: { mode: string; caseIds: readonly string[]; runs: readonly ScoredRun[] },
  candidate: { mode: string; runs: readonly ScoredRun[] },
): HeadToHead {
  const wins: string[] = [];
  const losses: string[] = [];
  let ties = 0;
  baseline.caseIds.forEach((id, i) => {
    const b = baseline.runs[i]?.score?.passed ?? false;
    const c = candidate.runs[i]?.score?.passed ?? false;
    if (c && !b) wins.push(id);
    else if (b && !c) losses.push(id);
    else ties++;
  });
  const sb = summarize(baseline.runs);
  const sc = summarize(candidate.runs);
  return {
    baseline: baseline.mode,
    candidate: candidate.mode,
    wins,
    losses,
    ties,
    passRateDelta: sc.passRate - sb.passRate,
    factRecallDelta: sc.factRecall - sb.factRecall,
  };
}
