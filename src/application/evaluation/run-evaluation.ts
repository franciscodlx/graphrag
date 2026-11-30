import { type ContextItem } from '../../domain/answering/context.js';
import {
  compareRuns,
  DEFAULT_THRESHOLDS,
  scoreCase,
  summarize,
  type CaseScore,
  type EvalCase,
  type EvalObservation,
  type HeadToHead,
  type ScoredRun,
  type ScoreSummary,
  type Thresholds,
} from '../../domain/evaluation/evaluation.js';
import { ValidationError } from '../../domain/shared/errors.js';
import { type AnswerJudge } from '../ports/ai.js';
import { type Clock, type Logger } from '../ports/system.js';
import { type AnswerQuestionInput, type QueryMode, type QueryResult } from '../query/answer-question.js';
import { mapWithConcurrency } from '../shared/concurrency.js';

/** Lo único que la evaluación necesita del sistema: responder preguntas. */
export interface QuestionAnswerer {
  execute(input: AnswerQuestionInput): Promise<QueryResult>;
}

export interface CaseRun extends ScoredRun {
  readonly caseId: string;
  readonly mode: QueryMode;
  /** Modo realmente usado (global degrada a graph si no hay comunidades). */
  readonly effectiveMode: QueryMode | null;
  readonly answer: string | null;
  readonly unsupportedClaims: readonly string[];
}

export interface EvaluationReport {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly thresholds: Thresholds;
  readonly judged: boolean;
  readonly cases: readonly EvalCase[];
  readonly modes: readonly QueryMode[];
  readonly runs: Readonly<Record<string, readonly CaseRun[]>>;
  readonly summary: Readonly<Record<string, ScoreSummary>>;
  /** Por categoría y modo: qué tipo de pregunta mejora con el grafo. */
  readonly byCategory: Readonly<Record<string, Readonly<Record<string, ScoreSummary>>>>;
  /** El primer modo es la línea base; se compara con cada uno de los demás. */
  readonly comparisons: readonly HeadToHead[];
}

export interface RunEvaluationInput {
  readonly cases: readonly EvalCase[];
  readonly modes: readonly QueryMode[];
  readonly judge?: boolean;
  readonly thresholds?: Thresholds;
}

/**
 * Ejecuta un dataset contra varios modos de consulta y produce un informe comparable. Los casos
 * se ejecutan con concurrencia acotada; un fallo de un caso no aborta la evaluación (cuenta como
 * no superado y queda registrado).
 */
export class RunEvaluation {
  constructor(
    private readonly deps: {
      answerer: QuestionAnswerer;
      judge: AnswerJudge | null;
      clock: Clock;
      logger: Logger;
    },
    private readonly settings: { concurrency: number },
  ) {}

  async execute(input: RunEvaluationInput): Promise<EvaluationReport> {
    const { cases, modes } = input;
    if (!cases.length) throw new ValidationError('El dataset no tiene casos.');
    if (!modes.length) throw new ValidationError('Indica al menos un modo.');
    const ids = cases.map((c) => c.id);
    const duplicated = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (duplicated.length) throw new ValidationError(`Ids de caso duplicados: ${duplicated.join(', ')}`);
    const judge = input.judge ? this.deps.judge : null;
    if (input.judge && !judge) throw new ValidationError('No hay juez configurado.');
    const thresholds = input.thresholds ?? DEFAULT_THRESHOLDS;

    const startedAt = this.deps.clock.now();
    const runs: Record<string, CaseRun[]> = {};
    for (const mode of modes) {
      runs[mode] = await mapWithConcurrency(cases, this.settings.concurrency, (c) =>
        this.runCase(c, mode, judge, thresholds),
      );
      const s = summarize(runs[mode]);
      this.deps.logger.info('Modo evaluado', { mode, passRate: s.passRate, errors: s.errors });
    }

    const summary: Record<string, ScoreSummary> = {};
    for (const mode of modes) summary[mode] = summarize(runs[mode] ?? []);

    const byCategory: Record<string, Record<string, ScoreSummary>> = {};
    for (const category of [...new Set(cases.map((c) => c.category))]) {
      const perMode: Record<string, ScoreSummary> = {};
      for (const mode of modes) {
        perMode[mode] = summarize((runs[mode] ?? []).filter((_, i) => cases[i]?.category === category));
      }
      byCategory[category] = perMode;
    }

    const [baseline, ...candidates] = modes;
    const comparisons =
      baseline === undefined
        ? []
        : candidates.map((mode) =>
            compareRuns(
              { mode: baseline, caseIds: ids, runs: runs[baseline] ?? [] },
              { mode, runs: runs[mode] ?? [] },
            ),
          );

    return {
      startedAt: startedAt.toISOString(),
      finishedAt: this.deps.clock.now().toISOString(),
      thresholds,
      judged: judge !== null,
      cases,
      modes,
      runs,
      summary,
      byCategory,
      comparisons,
    };
  }

  private async runCase(
    evalCase: EvalCase,
    mode: QueryMode,
    judge: AnswerJudge | null,
    thresholds: Thresholds,
  ): Promise<CaseRun> {
    const started = this.deps.clock.now().getTime();
    try {
      const result = await this.deps.answerer.execute({
        question: evalCase.question,
        mode,
        ...(evalCase.maxHops ? { maxHops: evalCase.maxHops } : {}),
      });
      const latencyMs = this.deps.clock.now().getTime() - started;
      const verdict =
        judge && evalCase.answerable && !result.insufficientContext && result.citations.length
          ? await judge.judge({
              question: evalCase.question,
              answer: result.answer,
              citedContext: { items: result.citations },
            })
          : null;
      const score: CaseScore = scoreCase(evalCase, observe(result, latencyMs), {
        faithfulness: verdict?.faithfulness ?? null,
        thresholds,
      });
      return {
        caseId: evalCase.id,
        mode,
        effectiveMode: result.mode,
        answer: result.answer,
        score,
        error: null,
        latencyMs,
        unsupportedClaims: verdict?.unsupportedClaims ?? [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger.warn('Caso de evaluación fallido', { caseId: evalCase.id, mode, error: message });
      return {
        caseId: evalCase.id,
        mode,
        effectiveMode: null,
        answer: null,
        score: null,
        error: message,
        latencyMs: this.deps.clock.now().getTime() - started,
        unsupportedClaims: [],
      };
    }
  }
}

function observe(result: QueryResult, latencyMs: number): EvalObservation {
  return {
    answer: result.answer,
    insufficientContext: result.insufficientContext,
    citedDocuments: [...new Set(result.citations.flatMap(documentsOf))],
    citations: result.citations.length,
    invalidCitations: result.invalidCitations.length,
    latencyMs,
  };
}

function documentsOf(item: ContextItem): string[] {
  switch (item.kind) {
    case 'relation':
      return item.relation.evidence.map((e) => e.documentTitle);
    case 'chunk':
      return [item.chunk.documentTitle];
    case 'community':
      return [];
  }
}
