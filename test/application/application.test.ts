import { describe, expect, it } from 'vitest';
import { InProcessQueue } from '../../src/infrastructure/jobs/in-process-queue.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { type QueryEvent } from '../../src/application/query/answer-question.js';
import {
  ConflictError,
  ModelRefusalError,
  NotFoundError,
  ProviderError,
  ValidationError,
} from '../../src/domain/shared/errors.js';
import { IngestionWorker, isRetryable } from '../../src/application/ingestion/ingestion-worker.js';
import { type KnowledgeExtractor } from '../../src/application/ports/ai.js';
import { type DocumentRepository } from '../../src/application/ports/repositories.js';
import { backoffDelayMs } from '../../src/application/shared/backoff.js';
import { DOCS, TRIPLES } from '../support/corpus.js';
import { EchoAnswerGenerator, FakeExtractor, fixedClock, tripleExtractor } from '../support/fakes.js';
import { buildHarness, ingest } from '../support/harness.js';

const ALL = [DOCS.org, DOCS.contract, DOCS.incident];

describe('ingesta', () => {
  it('construye un grafo con evidencia trazable a cada documento', async () => {
    const h = buildHarness();
    await ingest(h, ALL);

    const docs = await h.manage.list();
    expect(docs.every((d) => d.status === 'ready')).toBe(true);
    const stats = await h.explore.stats();
    expect(stats).toMatchObject({ entities: 5, relations: 4, evidence: 4, chunks: 3 });

    // "Proyecto Aurora" y "sensores TX-40" aparecen en varios documentos pero son UNA entidad.
    const snapshot = await h.explore.snapshot(50);
    expect(snapshot.entities.filter((e) => e.name === 'Proyecto Aurora')).toHaveLength(1);
    const titles = new Set(snapshot.relations.flatMap((r) => r.evidence.map((e) => e.documentTitle)));
    expect(titles).toEqual(new Set(ALL.map((d) => d.title)));
  });

  it('pasa al extractor las entidades ya vistas en el documento', async () => {
    const extractor = new FakeExtractor(() => ({
      entities: [{ name: 'Nébula Biotech', type: 'ORGANIZATION', description: 'Empresa' }],
      relations: [],
    }));
    const h = buildHarness({ extractor });
    const long = 'Nébula Biotech opera almacenes. '.repeat(40);
    await ingest(h, [{ title: 'Largo', content: long }]);
    expect(extractor.requests.length).toBeGreaterThan(1);
    expect(extractor.requests[0]?.knownEntities).toEqual([]);
    expect(extractor.requests[1]?.knownEntities).toEqual([{ name: 'Nébula Biotech', type: 'ORGANIZATION' }]);
  });

  it('descarta relaciones sin cita literal y lo refleja en las estadísticas', async () => {
    const extractor = new FakeExtractor(({ chunkText }) => ({
      entities: [
        { name: 'A Corp', type: 'ORGANIZATION', description: '' },
        { name: 'B Corp', type: 'ORGANIZATION', description: '' },
      ],
      relations: [
        {
          source: 'A Corp',
          target: 'B Corp',
          type: 'OWNS',
          description: '',
          quote: 'A Corp compró B Corp en 1999',
        },
        {
          source: 'A Corp',
          target: 'B Corp',
          type: 'PARTNERS',
          description: '',
          quote: chunkText.slice(0, 30),
        },
      ],
    }));
    const h = buildHarness({ extractor });
    await ingest(h, [
      { title: 'Socios', content: 'A Corp y B Corp firmaron una alianza estratégica en 2024.' },
    ]);
    const [doc] = await h.manage.list();
    expect(doc?.stats).toMatchObject({ relations: 1, ungroundedRelations: 1, fuzzyGroundedRelations: 0 });
  });

  it('acepta citas casi literales guardando el texto real del documento (ADR-007)', async () => {
    const content = 'El contrato con Sensoria fue firmado por Andrés Pons el 3 de marzo de 2025.';
    const extractor = new FakeExtractor(() => ({
      entities: [
        { name: 'Andrés Pons', type: 'PERSON', description: '' },
        { name: 'Sensoria', type: 'ORGANIZATION', description: '' },
      ],
      relations: [
        {
          source: 'Andrés Pons',
          target: 'Sensoria',
          type: 'SIGNED_CONTRACT_WITH',
          description: '',
          quote: 'contrato con Sensoria firmado por Andrés Pons el 3 de marzo',
        },
      ],
    }));
    const h = buildHarness({ extractor });
    await ingest(h, [{ title: 'Contrato', content }]);
    const [doc] = await h.manage.list();
    expect(doc?.stats).toMatchObject({ relations: 1, ungroundedRelations: 0, fuzzyGroundedRelations: 1 });
    const { relations } = await h.explore.snapshot(10);
    const evidence = relations[0]?.evidence[0];
    expect(evidence?.quote).toBe('contrato con Sensoria fue firmado por Andrés Pons el 3 de marzo');
    expect(evidence?.similarity).toBeGreaterThanOrEqual(0.85);
    expect(evidence?.similarity).toBeLessThan(1);
  });

  it('es idempotente por contenido y reemplaza versiones del mismo origen', async () => {
    const h = buildHarness();
    const first = await h.submit.execute({ ...DOCS.org, source: 'file://org.md' });
    const again = await h.submit.execute({ ...DOCS.org, source: 'file://org.md' });
    expect(again).toMatchObject({ duplicate: true, document: { id: first.document.id } });
    await h.queue.drain();

    const v2 = await h.submit.execute({
      title: 'Organigrama v2',
      content: 'Marta Solís dirige el Proyecto Aurora y ahora también el área de calidad.',
      source: 'file://org.md',
    });
    expect(v2.replaced).toBe(true);
    await h.queue.drain();
    expect((await h.manage.list()).map((d) => d.title)).toEqual(['Organigrama v2']);
  });

  it('tras agotar los reintentos marca el documento como fallido y permite reintentarlo a mano', async () => {
    let fail = true;
    const extractor = new FakeExtractor(() => {
      if (fail) throw new Error('API caída');
      return { entities: [], relations: [] };
    });
    const h = buildHarness({ extractor });
    await ingest(h, [DOCS.org]);
    const [failed] = await h.manage.list();
    expect(failed).toMatchObject({ status: 'failed', error: 'API caída (tras 3 intentos)' });

    fail = false;
    await h.manage.retry(failed!.id);
    await h.queue.drain();
    expect((await h.manage.get(failed!.id)).status).toBe('ready');
    await expect(h.manage.retry(failed!.id)).rejects.toBeInstanceOf(ConflictError);
  });

  it('reenviar el mismo contenido que había fallado lo reintenta', async () => {
    let fail = true;
    const extractor = new FakeExtractor(() => {
      if (fail) throw new Error('sin credenciales');
      return { entities: [], relations: [] };
    });
    const h = buildHarness({ extractor });
    await ingest(h, [DOCS.org]);
    expect((await h.manage.list())[0]?.status).toBe('failed');

    fail = false;
    const again = await h.submit.execute(DOCS.org);
    expect(again).toMatchObject({ duplicate: false, document: { status: 'pending' } });
    await h.queue.drain();
    expect((await h.manage.list()).map((d) => d.status)).toEqual(['ready']);
    expect((await h.submit.execute(DOCS.org)).duplicate).toBe(true);
  });

  it('al borrar un documento poda lo que solo él respaldaba', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    const incident = (await h.manage.list()).find((d) => d.title === DOCS.incident.title)!;
    const pruned = await h.manage.delete(incident.id);
    expect(pruned).toEqual({ prunedRelations: 1, prunedEntities: 1 });
    expect(await h.explore.stats()).toMatchObject({ entities: 4, relations: 3 });
    await expect(h.manage.get(incident.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('unifica variantes de nombre por similitud y las guarda como alias', async () => {
    const extractor = new FakeExtractor(({ chunkText }) => {
      const name = chunkText.includes('Ltda') ? 'Sensoria Ltda' : 'Sensoria Ltda S.A.';
      return {
        entities: [{ name, type: 'ORGANIZATION', description: 'Fabricante de sensores' }],
        relations: [],
      };
    });
    const h = buildHarness({ extractor, mergeThreshold: 0.6 });
    await ingest(h, [
      { title: 'Uno', content: 'Sensoria Ltda fabrica sensores en Querétaro.' },
      { title: 'Dos', content: 'El fabricante Sensoria opera una planta nueva.' },
    ]);
    const { entities } = await h.explore.snapshot(10).then(async () => ({
      entities: await h.repos.graph.searchEntitiesByVector(
        (await h.embedder.embed(['Sensoria'], 'query'))[0]!,
        5,
      ),
    }));
    expect(entities).toHaveLength(1);
    expect(entities[0]?.aliases).toEqual(['Sensoria Ltda S.A.']);
  });
});

describe('preguntas', () => {
  it('modo graph: recorre varios saltos y cruza documentos', async () => {
    const generator = new EchoAnswerGenerator();
    const h = buildHarness({ generator });
    await ingest(h, ALL);

    const result = await h.answer.execute({
      question: '¿Quién dirige el proyecto afectado por el incidente INC-2291?',
    });
    expect(result.mode).toBe('graph');
    const statements = result.citations.flatMap((c) =>
      c.kind === 'relation' ? [`${c.source.name} ${c.relation.type} ${c.target.name}`] : [],
    );
    // Cadena: INC-2291 → TX-40 → Proyecto Aurora ← Marta Solís (tres documentos distintos)
    expect(statements).toEqual(
      expect.arrayContaining([
        'INC-2291 CAUSED_BY sensores TX-40',
        'sensores TX-40 USED_BY Proyecto Aurora',
        'Marta Solís LEADS Proyecto Aurora',
      ]),
    );
    expect(result.subgraph.relations.length).toBeGreaterThanOrEqual(3);
    expect(result.contextSize.relations).toBeGreaterThan(0);
  });

  it('el recorrido respeta el número de saltos', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    const incident = await h.repos.graph.findEntityByKey('inc-2291');
    const reach = async (hops: number) =>
      (await h.repos.graph.expand([incident!.id], hops, 100)).entities
        .map((e) => `${e.name}@${e.depth}`)
        .sort();
    expect(await reach(1)).toEqual(['INC-2291@0', 'sensores TX-40@1']);
    expect(await reach(2)).toEqual([
      'INC-2291@0',
      'Proyecto Aurora@2',
      'Sensoria Ltda.@2',
      'sensores TX-40@1',
    ]);
    expect(await reach(3)).toContain('Marta Solís@3');
  });

  it('modo hybrid: solo fragmentos, sin grafo', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    const result = await h.answer.execute({ question: 'falsas alarmas en Monterrey', mode: 'hybrid' });
    expect(result.contextSize.relations).toBe(0);
    expect(result.citations.every((c) => c.kind === 'chunk')).toBe(true);
    expect(result.citations[0]?.kind === 'chunk' && result.citations[0].chunk.documentTitle).toBe(
      DOCS.incident.title,
    );
  });

  it('modo global: usa comunidades y, si no hay, degrada a graph con una nota', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    const before = await h.answer.execute({ question: 'riesgos principales', mode: 'global' });
    expect(before.mode).toBe('graph');
    expect(before.note).toMatch(/comunidades/);

    expect(await h.communities.execute()).toMatchObject({ communities: 1 });
    const after = await h.answer.execute({ question: 'riesgos principales', mode: 'global' });
    expect(after.mode).toBe('global');
    expect(after.contextSize.communities).toBe(1);
    expect(after.citations.some((c) => c.kind === 'community')).toBe(true);
  });

  it('en streaming emite el contexto y después el texto, y devuelve la respuesta validada', async () => {
    const h = buildHarness({ generator: new EchoAnswerGenerator('R999') });
    await ingest(h, ALL);
    const events: QueryEvent[] = [];
    const result = await h.answer.execute({ question: 'sensores TX-40' }, { onEvent: (e) => events.push(e) });
    expect(events[0]).toMatchObject({ type: 'context', mode: 'graph' });
    const deltas = events.slice(1);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((e) => e.type === 'delta')).toBe(true);
    const streamed = deltas.map((e) => (e.type === 'delta' ? e.text : '')).join('');
    // El borrador trae la cita inventada; el resultado final ya no.
    expect(streamed).toContain('R999');
    expect(result.answer).not.toContain('R999');
    expect(events[0]?.type === 'context' && events[0].contextSize).toEqual(result.contextSize);
  });

  it('en streaming sin contexto emite el aviso como texto', async () => {
    const h = buildHarness();
    const events: QueryEvent[] = [];
    await h.answer.execute({ question: '¿Quién es Marta?' }, { onEvent: (e) => events.push(e) });
    expect(events.map((e) => e.type)).toEqual(['context', 'delta']);
  });

  it('elimina citas inventadas por el modelo', async () => {
    const h = buildHarness({ generator: new EchoAnswerGenerator('R999') });
    await ingest(h, ALL);
    const result = await h.answer.execute({ question: 'sensores TX-40' });
    expect(result.invalidCitations).toEqual(['R999']);
    expect(result.answer).not.toContain('R999');
  });

  it('sin documentos no llama al LLM y declara contexto insuficiente', async () => {
    const generator = new EchoAnswerGenerator();
    const h = buildHarness({ generator });
    const result = await h.answer.execute({ question: '¿Quién es Marta?' });
    expect(result.insufficientContext).toBe(true);
    expect(generator.contexts).toHaveLength(0);
  });

  it('valida la pregunta y los saltos', async () => {
    const h = buildHarness();
    await expect(h.answer.execute({ question: 'x' })).rejects.toBeInstanceOf(ValidationError);
    await expect(h.answer.execute({ question: 'válida', maxHops: 9 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe('cola en proceso', () => {
  const settings = { concurrency: 2, maxAttempts: 3, retryBaseMs: 1, retryMaxMs: 4 };

  it('respeta la concurrencia, no duplica trabajos vivos y drena', async () => {
    let running = 0;
    let peak = 0;
    const seen: string[] = [];
    const queue = new InProcessQueue(
      async ({ documentId }) => {
        running++;
        peak = Math.max(peak, running);
        seen.push(documentId);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return 'completed';
      },
      settings,
      silentLogger,
    );
    for (const id of ['a', 'b', 'c', 'a']) await queue.enqueue(id);
    await queue.drain();
    expect(peak).toBe(2);
    expect(seen.sort()).toEqual(['a', 'b', 'c']);
    await expect(queue.drain()).resolves.toBeUndefined();
  });

  it('reintenta con espera hasta el máximo de intentos y luego lo da por muerto', async () => {
    const attempts: number[] = [];
    const queue = new InProcessQueue(
      ({ attempt, maxAttempts }) => {
        attempts.push(attempt);
        expect(maxAttempts).toBe(3);
        return Promise.resolve(attempt < 3 ? 'retry' : 'dead');
      },
      settings,
      silentLogger,
    );
    await queue.enqueue('x');
    expect((await queue.stats()).active + (await queue.stats()).queued).toBe(1);
    await queue.drain();
    expect(attempts).toEqual([1, 2, 3]);
    expect(await queue.stats()).toMatchObject({ queued: 0, active: 0, dead: 1, driver: 'in-process' });
  });

  it('un documento en espera de reintento no se duplica al re-encolarlo; stop cancela los reintentos', async () => {
    let calls = 0;
    const queue = new InProcessQueue(
      () => {
        calls++;
        return Promise.resolve('retry');
      },
      { ...settings, retryBaseMs: 60_000, retryMaxMs: 60_000 },
      silentLogger,
    );
    await queue.enqueue('x');
    await new Promise((r) => setTimeout(r, 5));
    expect(await queue.stats()).toMatchObject({ retrying: 1, queued: 1 });
    await queue.enqueue('x');
    await queue.stop();
    expect(calls).toBe(1);
    expect(await queue.stats()).toMatchObject({ queued: 0, consuming: false });
  });
});

describe('reintentos de ingesta', () => {
  /** Falla las primeras `failures` llamadas y después extrae como siempre. */
  const flaky = (failures: number, error: () => Error): KnowledgeExtractor => {
    const real = tripleExtractor(TRIPLES);
    let calls = 0;
    return {
      extract: (request) => (++calls <= failures ? Promise.reject(error()) : real.extract(request)),
    };
  };

  it('backoff exponencial con jitter acotado', () => {
    const s = { baseMs: 1000, maxMs: 10_000 };
    expect(backoffDelayMs(1, s, () => 0)).toBe(500);
    expect(backoffDelayMs(1, s, () => 1)).toBe(1000);
    expect(backoffDelayMs(3, s, () => 1)).toBe(4000);
    expect(backoffDelayMs(10, s, () => 1)).toBe(10_000);
  });

  it('clasifica errores: transitorio sí, definitivo no', () => {
    expect(isRetryable(new ProviderError('429'))).toBe(true);
    expect(isRetryable(new ProviderError('sin clave', { retryable: false }))).toBe(false);
    expect(isRetryable(new ModelRefusalError('no', null))).toBe(false);
    expect(isRetryable(new ValidationError('x'))).toBe(false);
    expect(isRetryable(new Error('ECONNRESET'))).toBe(true);
  });

  it('un fallo transitorio se reintenta y el documento acaba ready', async () => {
    const h = buildHarness({ extractor: flaky(2, () => new ProviderError('Límite de uso alcanzado')) });
    await ingest(h, [DOCS.org]);
    const [doc] = await h.manage.list();
    expect(doc).toMatchObject({ status: 'ready', error: null });
    expect(doc?.stats?.relations).toBeGreaterThan(0);
  });

  it('agotados los intentos queda failed con el motivo y el número de intentos', async () => {
    const h = buildHarness({
      extractor: flaky(99, () => new ProviderError('Anthropic 529')),
      maxAttempts: 3,
    });
    await ingest(h, [DOCS.org]);
    const [doc] = await h.manage.list();
    expect(doc?.status).toBe('failed');
    expect(doc?.error).toBe('Anthropic 529 (tras 3 intentos)');
    expect(await h.queue.stats()).toMatchObject({ dead: 1, queued: 0 });
  });

  it('un error definitivo no se reintenta', async () => {
    let calls = 0;
    const extractor = new FakeExtractor(() => {
      calls++;
      throw new ProviderError('Credenciales inválidas', { retryable: false });
    });
    const h = buildHarness({ extractor });
    await ingest(h, [DOCS.org]);
    expect(calls).toBe(1);
    const [doc] = await h.manage.list();
    expect(doc).toMatchObject({ status: 'failed', error: 'Credenciales inválidas' });
  });

  it('mientras espera un reintento el documento sigue pending con el motivo', async () => {
    const documents = { updates: [] as { status: string; error: string | null | undefined }[] };
    const worker = new IngestionWorker({
      process: { execute: () => Promise.reject(new ProviderError('timeout')) },
      documents: {
        updateStatus: (_id: string, status: string, details: { error?: string | null }) => {
          documents.updates.push({ status, error: details.error });
          return Promise.resolve();
        },
      } as unknown as DocumentRepository,
      clock: fixedClock(),
      logger: silentLogger,
    });
    expect(await worker.handle({ documentId: 'd', attempt: 1, maxAttempts: 2 })).toBe('retry');
    expect(await worker.handle({ documentId: 'd', attempt: 2, maxAttempts: 2 })).toBe('dead');
    expect(documents.updates).toEqual([
      { status: 'pending', error: 'Intento 1/2 fallido: timeout Se reintentará.' },
      { status: 'failed', error: 'timeout (tras 2 intentos)' },
    ]);
  });
});
