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
import { type CommunitySummarizer, type KnowledgeExtractor } from '../../src/application/ports/ai.js';
import { type DocumentRepository, type GraphRepository } from '../../src/application/ports/repositories.js';
import { type Entity } from '../../src/domain/graph/graph.js';
import { HashingEmbedder } from '../../src/infrastructure/embeddings/embedders.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory/memory-store.js';
import { backoffDelayMs } from '../../src/application/shared/backoff.js';
import { DOCS, TRIPLES } from '../support/corpus.js';
import {
  EchoAnswerGenerator,
  FakeExtractor,
  fakeSummarizer,
  fixedClock,
  sequentialIds,
  tripleExtractor,
} from '../support/fakes.js';
import { BuildCommunities } from '../../src/application/communities/build-communities.js';
import { buildHarness, ingest, type Harness } from '../support/harness.js';

const ALL = [DOCS.org, DOCS.contract, DOCS.incident];

const HIERARCHY_SETTINGS = {
  minSize: 2,
  maxCommunities: 50,
  relationsPerCommunity: 50,
  entitiesPerCommunity: 20,
  concurrency: 2,
  resolution: 0.5,
  maxClusterSize: 10,
  maxLevels: 3,
};
const embedder = new HashingEmbedder(64);

/**
 * Grafo sintético con dos niveles naturales: 4 grupos débilmente unidos, cada uno de 3 cliques de 5
 * entidades. El corpus de los demás tests es demasiado pequeño para producir una jerarquía.
 */
function syntheticGraph() {
  const entities: Entity[] = [];
  const edges: { source: string; target: string; weight: number }[] = [];
  const id = (g: number, c: number, i: number) => `e-${g}-${c}-${i}`;
  for (let g = 0; g < 4; g++) {
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 5; i++) {
        const entityId = id(g, c, i);
        entities.push({
          id: entityId,
          key: entityId,
          name: `Entidad ${g}.${c}.${i}`,
          type: 'THING',
          description: '',
          aliases: [],
        });
        for (let j = i + 1; j < 5; j++) edges.push({ source: entityId, target: id(g, c, j), weight: 1 });
      }
      edges.push({ source: id(g, c, 0), target: id(g, (c + 1) % 3, 1), weight: 1 });
      edges.push({ source: id(g, c, 2), target: id(g, (c + 1) % 3, 3), weight: 1 });
    }
    edges.push({ source: id(g, 0, 4), target: id((g + 1) % 4, 0, 4), weight: 0.2 });
  }
  const store = new MemoryStore();
  const graph = {
    allEntityIds: () => Promise.resolve(entities.map((e) => e.id)),
    allEdges: () => Promise.resolve(edges),
    findEntitiesByIds: (ids: readonly string[]) =>
      Promise.resolve(entities.filter((e) => ids.includes(e.id))),
    relationsAmong: () => Promise.resolve({ entities: [], relations: [] }),
  } as unknown as GraphRepository;
  return { graph, communities: store.communityRepository, explore: () => store.communityRepository.list() };
}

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

  it('construye la jerarquía de abajo arriba: cada padre recibe los informes de sus hijos', async () => {
    const calls: { level: number | undefined; entities: number; subCommunities: number }[] = [];
    const summarizer: CommunitySummarizer = {
      summarize: (input) => {
        calls.push({
          level: input.level,
          entities: input.entities.length,
          subCommunities: input.subCommunities?.length ?? 0,
        });
        return fakeSummarizer.summarize(input);
      },
    };
    const { graph, communities, explore } = syntheticGraph();
    const built = await new BuildCommunities(
      { graph, communities, summarizer, embedder, ids: sequentialIds('c'), logger: silentLogger },
      HIERARCHY_SETTINGS,
    ).execute();

    expect(built.levels.length).toBeGreaterThanOrEqual(2);
    const stored = await explore();
    const byId = new Map(stored.map((c) => [c.id, c]));
    for (const child of stored.filter((c) => c.level > 0)) {
      const parent = byId.get(child.parentId ?? '');
      expect(parent?.level).toBe(child.level - 1);
      for (const id of child.entityIds) expect(parent?.entityIds).toContain(id);
    }
    // Primero se resumen los niveles profundos y los padres reciben los informes de sus hijos.
    const levels = calls.map((c) => c.level ?? 0);
    expect(levels).toEqual([...levels].sort((a, b) => b - a));
    expect(calls.some((c) => c.level === 0 && c.subCommunities > 0)).toBe(true);
  });

  it('con tope de informes prioriza los niveles altos (todo hijo guardado tiene su padre)', async () => {
    const { graph, communities, explore } = syntheticGraph();
    const deps = { graph, communities, summarizer: fakeSummarizer, embedder, logger: silentLogger };
    const all = await new BuildCommunities(
      { ...deps, ids: sequentialIds('a') },
      HIERARCHY_SETTINGS,
    ).execute();
    const levelZero = all.levels[0] ?? 0;
    const built = await new BuildCommunities(
      { ...deps, ids: sequentialIds('c') },
      { ...HIERARCHY_SETTINGS, maxCommunities: levelZero + 1 },
    ).execute();
    expect(built.communities).toBe(levelZero + 1);
    expect(built.levels).toEqual([levelZero, 1]);
    const stored = await explore();
    const ids = new Set(stored.map((c) => c.id));
    for (const c of stored) if (c.parentId) expect(ids.has(c.parentId)).toBe(true);
    expect(stored.some((c) => c.level === 0)).toBe(true);
  });

  it('modo global por nivel: filtra por nivel y, si no hay de ese nivel, usa todos con una nota', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    await h.communities.execute();
    const levels = new Set((await h.explore.communities()).map((c) => c.level));
    expect(levels.has(0)).toBe(true);

    const top = await h.answer.execute({ question: '¿Qué riesgos hay?', mode: 'global', communityLevel: 0 });
    expect(top.mode).toBe('global');
    expect(top.note).toBeNull();
    for (const c of top.citations) if (c.kind === 'community') expect(c.community.level).toBe(0);

    const missing = await h.answer.execute({
      question: '¿Qué riesgos hay?',
      mode: 'global',
      communityLevel: 4,
    });
    expect(missing.note).toMatch(/nivel 4/);
    await expect(
      h.answer.execute({ question: '¿Qué riesgos hay?', mode: 'global', communityLevel: 9 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('modo global: usa comunidades y, si no hay, degrada a graph con una nota', async () => {
    const h = buildHarness();
    await ingest(h, ALL);
    const before = await h.answer.execute({ question: 'riesgos principales', mode: 'global' });
    expect(before.mode).toBe('graph');
    expect(before.note).toMatch(/comunidades/);

    const built = await h.communities.execute();
    expect(built.communities).toBeGreaterThan(0);
    const after = await h.answer.execute({ question: 'riesgos principales', mode: 'global' });
    expect(after.mode).toBe('global');
    expect(after.contextSize.communities).toBe(Math.min(built.communities, 2));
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
      version: real.version,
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

describe('ingesta incremental (ADR-011)', () => {
  /** Documento de `n` párrafos; cada uno dice que AlfaN colabora con BetaN. */
  const paragraphs = (n: number, edit: (i: number) => string | null = () => null) =>
    Array.from({ length: n }, (_, i) => {
      const custom = edit(i);
      if (custom !== null) return custom;
      return (
        `Párrafo ${i}. La empresa Alfa${i} colabora con la empresa Beta${i} en el proyecto ${i}. ` +
        'Texto de relleno. '.repeat(10)
      );
    }).join('\n\n');

  /** Extractor por reglas: cada «AlfaN colabora con la empresa BetaN» es una relación con su cita. */
  const ruleExtractor = (version = 'fake-1') =>
    new FakeExtractor(({ chunkText }) => {
      const matches = [...chunkText.matchAll(/(Alfa\d+|Gamma\d+) colabora con la empresa (Beta\d+)/g)];
      return {
        entities: matches.flatMap((m) => [
          { name: m[1] ?? '', type: 'ORGANIZATION', description: '' },
          { name: m[2] ?? '', type: 'ORGANIZATION', description: '' },
        ]),
        relations: matches.map((m) => ({
          source: m[1] ?? '',
          target: m[2] ?? '',
          type: 'COLLABORATES_WITH',
          description: '',
          quote: m[0],
        })),
      };
    }, version);

  const entityIdByName = async (h: Harness, name: string) =>
    (await h.repos.graph.findEntityByKey(name.toLowerCase()))?.id;

  it('al reemplazar un documento solo reextrae los fragmentos cambiados y conserva el resto del grafo', async () => {
    const extractor = ruleExtractor();
    const h = buildHarness({ extractor });
    const source = 'file://colaboraciones.md';
    const first = await h.submit.execute({ title: 'Colaboraciones', content: paragraphs(12), source });
    await h.queue.drain();
    const initialCalls = extractor.requests.length;
    const v1 = await h.manage.get(first.document.id);
    expect(v1.stats).toMatchObject({ extractedChunks: initialCalls, reusedChunks: 0, relations: 12 });
    const alfa0 = await entityIdByName(h, 'Alfa0');

    // Versión 2: el párrafo 6 cambia de socio (Alfa6 → Gamma6).
    const edited = paragraphs(12, (i) =>
      i === 6
        ? 'Párrafo 6. La empresa Gamma6 colabora con la empresa Beta6 en el proyecto 6. ' +
          'Texto de relleno. '.repeat(10)
        : null,
    );
    const second = await h.submit.execute({ title: 'Colaboraciones', content: edited, source });
    expect(second).toMatchObject({ replaced: true, document: { id: first.document.id } });
    await h.queue.drain();

    const reextracted = extractor.requests.length - initialCalls;
    expect(reextracted).toBeGreaterThan(0);
    expect(reextracted).toBeLessThanOrEqual(2);
    const v2 = await h.manage.get(first.document.id);
    expect(v2.status).toBe('ready');
    expect(v2.stats).toMatchObject({ extractedChunks: reextracted, relations: 12 });
    expect(v2.stats?.reusedChunks).toBe((v2.stats?.chunks ?? 0) - reextracted);
    // Lo que no cambió conserva su id; lo eliminado se poda y lo nuevo aparece.
    expect(await entityIdByName(h, 'Alfa0')).toBe(alfa0);
    expect(await entityIdByName(h, 'Alfa6')).toBeUndefined();
    expect(await entityIdByName(h, 'Gamma6')).toBeDefined();
    expect((await h.manage.list()).length).toBe(1);
  });

  it('un reintento tras un fallo retoma donde quedó: no vuelve a pagar los fragmentos ya extraídos', async () => {
    const base = ruleExtractor();
    let calls = 0;
    const extractor: KnowledgeExtractor = {
      version: base.version,
      extract: (request) => {
        calls++;
        return calls === 3 ? Promise.reject(new ProviderError('529 sobrecargado')) : base.extract(request);
      },
    };
    const h = buildHarness({ extractor });
    await h.submit.execute({ title: 'Colaboraciones', content: paragraphs(12) });
    await h.queue.drain();
    const [doc] = await h.manage.list();
    expect(doc?.status).toBe('ready');
    const chunks = doc?.stats?.chunks ?? 0;
    // Una llamada fallida y cada fragmento extraído exactamente una vez.
    expect(calls).toBe(chunks + 1);
    expect(doc?.stats).toMatchObject({ relations: 12, reusedChunks: 2, extractedChunks: chunks - 2 });
  });

  it('si cambia la versión del extractor (modelo o prompt) se reextrae todo; si no, nada', async () => {
    const h1 = buildHarness({ extractor: ruleExtractor('fake-1') });
    const { document } = await h1.submit.execute({ title: 'Colaboraciones', content: paragraphs(6) });
    await h1.queue.drain();

    const same = ruleExtractor('fake-1');
    expect(
      await buildHarness({ repos: h1.repos, extractor: same }).processDocument.execute(document.id),
    ).toMatchObject({
      extractedChunks: 0,
      relations: 6,
    });
    expect(same.requests).toHaveLength(0);

    const upgraded = ruleExtractor('fake-2');
    const stats = await buildHarness({ repos: h1.repos, extractor: upgraded }).processDocument.execute(
      document.id,
    );
    expect(stats).toMatchObject({ reusedChunks: 0, relations: 6 });
    expect(upgraded.requests).toHaveLength(stats.chunks);
  });

  it('no acepta una nueva versión mientras la anterior se está procesando', async () => {
    const h = buildHarness();
    const source = 'file://org.md';
    const { document } = await h.submit.execute({ ...DOCS.org, source });
    await h.queue.drain();
    await h.repos.documents.updateStatus(document.id, 'processing', { at: new Date() });
    await expect(
      h.submit.execute({ ...DOCS.org, content: `${DOCS.org.content}\n\nNuevo párrafo añadido.`, source }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
