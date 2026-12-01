import { describe, expect, it } from 'vitest';
import { InProcessQueue } from '../../src/infrastructure/jobs/in-process-queue.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { type QueryEvent } from '../../src/application/query/answer-question.js';
import { ConflictError, NotFoundError, ValidationError } from '../../src/domain/shared/errors.js';
import { DOCS } from '../support/corpus.js';
import { EchoAnswerGenerator, FakeExtractor } from '../support/fakes.js';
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

  it('marca el documento como fallido si el extractor falla y permite reintentar', async () => {
    let fail = true;
    const extractor = new FakeExtractor(() => {
      if (fail) throw new Error('API caída');
      return { entities: [], relations: [] };
    });
    const h = buildHarness({ extractor });
    await ingest(h, [DOCS.org]);
    const [failed] = await h.manage.list();
    expect(failed).toMatchObject({ status: 'failed', error: 'API caída' });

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
  it('respeta la concurrencia, no duplica trabajos y drena', async () => {
    let running = 0;
    let peak = 0;
    const seen: string[] = [];
    const queue = new InProcessQueue(
      async (id) => {
        running++;
        peak = Math.max(peak, running);
        seen.push(id);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (id === 'boom') throw new Error('fallo');
      },
      2,
      silentLogger,
    );
    for (const id of ['a', 'b', 'c', 'a', 'boom']) queue.enqueue(id);
    await queue.drain();
    expect(peak).toBe(2);
    expect(seen.sort()).toEqual(['a', 'b', 'boom', 'c']);
    await expect(queue.drain()).resolves.toBeUndefined();
  });
});
