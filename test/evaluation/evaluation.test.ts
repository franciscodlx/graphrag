import { describe, expect, it } from 'vitest';
import { RunEvaluation, type QuestionAnswerer } from '../../src/application/evaluation/run-evaluation.js';
import { type AnswerGenerator, type AnswerJudge } from '../../src/application/ports/ai.js';
import { type QueryResult } from '../../src/application/query/answer-question.js';
import { type AnswerContext } from '../../src/domain/answering/context.js';
import {
  compareRuns,
  percentile,
  scoreCase,
  summarize,
  type EvalCase,
  type EvalObservation,
} from '../../src/domain/evaluation/evaluation.js';
import { EMPTY_SUBGRAPH } from '../../src/domain/graph/graph.js';
import { ValidationError } from '../../src/domain/shared/errors.js';
import { parseJsonlDataset } from '../../src/infrastructure/evaluation/jsonl-dataset.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { renderEvaluationMarkdown } from '../../src/presentation/reports/evaluation-report.js';
import { DOCS } from '../support/corpus.js';
import { fixedClock } from '../support/fakes.js';
import { buildHarness, ingest } from '../support/harness.js';

const multiHop: EvalCase = {
  id: 'mh',
  question: '¿Quién dirige el proyecto afectado por el INC-2291?',
  category: 'multi-hop',
  answerable: true,
  facts: [['Marta Solís'], ['TX-40', 'sensores']],
  sources: ['Organigrama', 'Post-mortem'],
};

const observation = (over: Partial<EvalObservation> = {}): EvalObservation => ({
  answer: 'Lo dirige Marta Solís; el fallo vino de los sensores TX-40.',
  insufficientContext: false,
  citedDocuments: ['Organigrama', 'Post-mortem INC-2291'],
  citations: 2,
  invalidCitations: 0,
  latencyMs: 10,
  ...over,
});

describe('scoring (dominio)', () => {
  it('pasa cuando están todos los hechos y las fuentes, ignorando acentos y mayúsculas', () => {
    const score = scoreCase(multiHop, observation({ answer: 'MARTA SOLIS, por los sensores.' }));
    expect(score).toMatchObject({ factRecall: 1, sourceRecall: 1, citationValidity: 1, passed: true });
  });

  it('explica qué falta y penaliza citas inventadas', () => {
    const score = scoreCase(
      multiHop,
      observation({ answer: 'No lo sé con certeza.', citedDocuments: ['Organigrama'], invalidCitations: 2 }),
    );
    expect(score.passed).toBe(false);
    expect(score.missingFacts).toEqual(['Marta Solís', 'TX-40 | sensores']);
    expect(score.missingSources).toEqual(['Post-mortem']);
    expect(score.citationValidity).toBe(0.5);
    expect(score.failures).toHaveLength(1); // fuentes al 50% siguen cumpliendo el umbral por defecto
  });

  it('una pregunta sin respuesta solo pasa si el sistema se abstiene', () => {
    const unanswerable: EvalCase = { ...multiHop, answerable: false, facts: [], sources: [] };
    expect(scoreCase(unanswerable, observation({ insufficientContext: true })).passed).toBe(true);
    expect(scoreCase(unanswerable, observation()).failures).toEqual(['debía declarar contexto insuficiente']);
  });

  it('aplica el umbral de fidelidad solo cuando hay juez', () => {
    expect(scoreCase(multiHop, observation(), { faithfulness: 0.5 }).passed).toBe(false);
    expect(scoreCase(multiHop, observation(), { faithfulness: 0.9 }).passed).toBe(true);
  });

  it('resume, calcula percentiles y compara modos caso a caso', () => {
    const ok = { score: scoreCase(multiHop, observation()), error: null, latencyMs: 100 };
    const ko = { score: scoreCase(multiHop, observation({ answer: '' })), error: null, latencyMs: 300 };
    const boom = { score: null, error: 'timeout', latencyMs: 200 };
    const s = summarize([ok, ko, boom]);
    expect(s).toMatchObject({ cases: 3, passed: 1, errors: 1, p50LatencyMs: 200, p95LatencyMs: 300 });
    expect(percentile([], 0.5)).toBe(0);

    const h2h = compareRuns(
      { mode: 'hybrid', caseIds: ['a', 'b', 'c'], runs: [ko, ok, ko] },
      { mode: 'graph', runs: [ok, ok, boom] },
    );
    expect(h2h).toMatchObject({ wins: ['a'], losses: [], ties: 2 });
    expect(h2h.passRateDelta).toBeCloseTo(1 / 3);
  });
});

describe('dataset JSONL', () => {
  it('admite comentarios y valores por defecto', () => {
    const cases = parseJsonlDataset(
      [
        '// comentario',
        '',
        '{"id":"a","category":"single-hop","question":"¿Quién?","facts":[["X"]]}',
        '{"id":"b","category":"unanswerable","answerable":false,"question":"¿Qué?"}',
      ].join('\n'),
    );
    expect(cases.map((c) => [c.id, c.answerable, c.sources])).toEqual([
      ['a', true, []],
      ['b', false, []],
    ]);
  });

  it('reporta errores con número de línea', () => {
    const run = () =>
      parseJsonlDataset(
        [
          '{"id":"a","category":"single-hop","question":"¿Quién?"}',
          '{roto',
          '{"id":"c","category":"x"}',
        ].join('\n'),
        'd.jsonl',
      );
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(/d\.jsonl:1: .*hecho[\s\S]*d\.jsonl:2: JSON inválido[\s\S]*d\.jsonl:3:/);
  });
});

/** Generador que "responde" copiando el texto de su contexto: hace medibles los hechos recuperados. */
const quotingGenerator: AnswerGenerator = {
  answer: (_q: string, context: AnswerContext) =>
    Promise.resolve({
      answer: context.items
        .map((i) =>
          i.kind === 'relation'
            ? `${i.source.name} ${i.relation.type} ${i.target.name} [${i.label}]`
            : i.kind === 'chunk'
              ? `${i.chunk.text} [${i.label}]`
              : `${i.community.summary} [${i.label}]`,
        )
        .join('\n'),
      insufficientContext: false,
    }),
};

describe('RunEvaluation (aplicación)', () => {
  it('evalúa varios modos sobre el sistema real y compara contra la línea base', async () => {
    const h = buildHarness({ generator: quotingGenerator });
    await ingest(h, [DOCS.org, DOCS.contract, DOCS.incident]);
    const run = new RunEvaluation(
      { answerer: h.answer, judge: null, clock: fixedClock(), logger: silentLogger },
      { concurrency: 2 },
    );
    const report = await run.execute({
      cases: [multiHop, { ...multiHop, id: 'single', facts: [['312']], sources: ['Post-mortem'] }],
      modes: ['hybrid', 'graph'],
    });

    expect(report.modes).toEqual(['hybrid', 'graph']);
    expect(report.runs['graph']?.map((r) => r.caseId)).toEqual(['mh', 'single']);
    expect(report.summary['graph']?.passed).toBe(2);
    expect(report.comparisons[0]).toMatchObject({ baseline: 'hybrid', candidate: 'graph' });
    expect(Object.keys(report.byCategory)).toEqual(['multi-hop']);

    const md = renderEvaluationMarkdown(report);
    expect(md).toContain('## Resumen');
    expect(md).toContain('| mh | multi-hop |');
  });

  it('un caso que falla no aborta la evaluación y el juez solo puntúa respuestas con citas', async () => {
    const judged: string[] = [];
    const judge: AnswerJudge = {
      judge: ({ question }) => {
        judged.push(question);
        return Promise.resolve({ faithfulness: 0.5, unsupportedClaims: ['inventado'] });
      },
    };
    const answerer: QuestionAnswerer = {
      execute: ({ question }) => {
        if (question.includes('falla')) return Promise.reject(new Error('API caída'));
        return Promise.resolve(fakeResult(question));
      },
    };
    const run = new RunEvaluation(
      { answerer, judge, clock: fixedClock(), logger: silentLogger },
      { concurrency: 1 },
    );
    const report = await run.execute({
      cases: [multiHop, { ...multiHop, id: 'boom', question: 'esto falla' }],
      modes: ['graph'],
      judge: true,
    });
    const [ok, boom] = report.runs['graph'] ?? [];
    expect(ok?.score?.faithfulness).toBe(0.5);
    expect(ok?.score?.passed).toBe(false);
    expect(ok?.unsupportedClaims).toEqual(['inventado']);
    expect(boom).toMatchObject({ error: 'API caída', score: null });
    expect(judged).toEqual([multiHop.question]);
    expect(renderEvaluationMarkdown(report)).toContain('💥 API caída');
  });

  it('valida la entrada', async () => {
    const run = new RunEvaluation(
      {
        answerer: { execute: () => Promise.resolve(fakeResult('x')) },
        judge: null,
        clock: fixedClock(),
        logger: silentLogger,
      },
      { concurrency: 1 },
    );
    await expect(run.execute({ cases: [], modes: ['graph'] })).rejects.toBeInstanceOf(ValidationError);
    await expect(run.execute({ cases: [multiHop], modes: [] })).rejects.toBeInstanceOf(ValidationError);
    await expect(run.execute({ cases: [multiHop, multiHop], modes: ['graph'] })).rejects.toThrow(
      /duplicados/,
    );
    await expect(run.execute({ cases: [multiHop], modes: ['graph'], judge: true })).rejects.toThrow(/juez/);
  });
});

function fakeResult(question: string): QueryResult {
  return {
    question,
    mode: 'graph',
    answer: 'Marta Solís, por los sensores TX-40 [C1].',
    insufficientContext: false,
    citations: [
      {
        label: 'C1',
        kind: 'chunk',
        chunk: {
          id: 'c',
          documentId: 'd',
          documentTitle: 'Organigrama y Post-mortem',
          ordinal: 0,
          text: '',
          score: 1,
        },
      },
    ],
    invalidCitations: [],
    subgraph: EMPTY_SUBGRAPH,
    seeds: [],
    contextSize: { relations: 0, chunks: 1, communities: 0 },
    timings: { retrievalMs: 0, generationMs: 0 },
    note: null,
  };
}
