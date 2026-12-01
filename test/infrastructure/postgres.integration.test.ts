/**
 * Mismo escenario que los tests de aplicación, pero contra Postgres + pgvector reales.
 * Se activa con TEST_DATABASE_URL (BD desechable: se recrea el esquema). Ej.:
 *   TEST_DATABASE_URL=postgres://graphrag:graphrag-local-only@localhost:7632/graphrag_test pnpm test
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { createPool, migrate, type Pool } from '../../src/infrastructure/persistence/postgres/database.js';
import {
  PostgresChunkRepository,
  PostgresCommunityRepository,
  PostgresDocumentRepository,
  PostgresGraphRepository,
} from '../../src/infrastructure/persistence/postgres/postgres-repositories.js';
import { DOCS } from '../support/corpus.js';
import { buildHarness, ingest } from '../support/harness.js';
import { FakeExtractor } from '../support/fakes.js';
import { type KnowledgeExtractor } from '../../src/application/ports/ai.js';

const url = process.env['TEST_DATABASE_URL'];

describe.skipIf(!url)('Postgres + pgvector (integración)', () => {
  let pool: Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url?.replace(/\/[^/]+$/, '/postgres') });
    await admin.connect();
    const db = new URL(url ?? '').pathname.slice(1);
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${db}`);
    await admin.end();
    pool = createPool(url ?? '');
    await migrate(pool, 384, silentLogger);
  });

  afterAll(async () => {
    await pool.end();
  });

  const harness = (extractor?: KnowledgeExtractor) =>
    buildHarness({
      ...(extractor ? { extractor } : {}),
      ids: { next: () => randomUUID() },
      repos: {
        documents: new PostgresDocumentRepository(pool),
        chunks: new PostgresChunkRepository(pool),
        graph: new PostgresGraphRepository(pool),
        communities: new PostgresCommunityRepository(pool),
      },
    });

  it('las migraciones son idempotentes y verifican la dimensión', async () => {
    expect(await migrate(pool, 384, silentLogger)).toEqual([]);
    await expect(migrate(pool, 1024, silentLogger)).rejects.toThrow(/384 dimensiones/);
  });

  it('ingesta, búsqueda híbrida, recorrido multi-salto, comunidades y poda', async () => {
    const h = harness();
    await ingest(h, [DOCS.org, DOCS.contract, DOCS.incident]);
    expect(await h.explore.stats()).toMatchObject({ entities: 5, relations: 4, evidence: 4, chunks: 3 });

    const lexical = await h.repos.chunks.searchByTerms(['monterrey', 'alarmas'], 5);
    expect(lexical[0]?.documentTitle).toBe(DOCS.incident.title);

    const result = await h.answer.execute({
      question: '¿Quién dirige el proyecto afectado por el incidente INC-2291?',
    });
    const statements = result.citations.flatMap((c) =>
      c.kind === 'relation' ? [`${c.source.name} ${c.relation.type} ${c.target.name}`] : [],
    );
    expect(statements).toEqual(
      expect.arrayContaining(['INC-2291 CAUSED_BY sensores TX-40', 'Marta Solís LEADS Proyecto Aurora']),
    );

    expect(await h.communities.execute()).toMatchObject({ communities: 2, levels: [2] });
    // level y parent_id (migración 003) se guardan y se filtran en la búsqueda por nivel.
    expect((await h.explore.communities()).every((c) => c.level === 0 && c.parentId === null)).toBe(true);
    const global = await h.answer.execute({ question: 'resumen general', mode: 'global', communityLevel: 0 });
    expect(global.mode).toBe('global');
    expect(global.note).toBeNull();

    const incident = (await h.manage.list()).find((d) => d.title === DOCS.incident.title);
    expect(await h.manage.delete(incident?.id ?? '')).toEqual({ prunedRelations: 1, prunedEntities: 1 });
    expect(await h.explore.stats()).toMatchObject({ entities: 4, relations: 3, chunks: 2 });
  });

  it('ingesta incremental: reemplazar reextrae solo lo cambiado y recoloca los fragmentos conservados', async () => {
    const doc = (prefix: string | null) =>
      [
        ...(prefix ? [prefix] : []),
        ...Array.from(
          { length: 10 },
          (_, i) =>
            `Párrafo ${i}. Delta${i} colabora con la empresa Epsilon${i}. ` +
            'Relleno de prueba. '.repeat(12),
        ),
      ].join('\n\n');
    const extractor = new FakeExtractor(({ chunkText }) => {
      const found = [...chunkText.matchAll(/(Delta\d+|Omega) colabora con la empresa (Epsilon\d+)/g)];
      return {
        entities: found.flatMap((m) => [
          { name: m[1] ?? '', type: 'ORGANIZATION', description: '' },
          { name: m[2] ?? '', type: 'ORGANIZATION', description: '' },
        ]),
        relations: found.map((m) => ({
          source: m[1] ?? '',
          target: m[2] ?? '',
          type: 'COLLABORATES_WITH',
          description: '',
          quote: m[0],
        })),
      };
    });
    const h = harness(extractor);
    const source = 'file://pg-incremental.md';
    const { document } = await h.submit.execute({ title: 'Incremental', content: doc(null), source });
    await h.queue.drain();
    const chunkIds = async () =>
      (
        await pool.query<{ id: string; ordinal: number }>(
          'SELECT id, ordinal FROM chunks WHERE document_id = $1 ORDER BY ordinal',
          [document.id],
        )
      ).rows;
    const before = await chunkIds();
    const firstCalls = extractor.requests.length;

    // Un párrafo nuevo al principio desplaza todos los ordinales (prueba la recolocación en dos fases).
    await h.submit.execute({
      title: 'Incremental',
      content: doc('Prólogo. Omega colabora con la empresa Epsilon0 desde el inicio.'),
      source,
    });
    await h.queue.drain();
    const after = await chunkIds();
    const extracted = extractor.requests.length - firstCalls;
    expect(extracted).toBeLessThanOrEqual(2);
    expect(after.map((c) => c.ordinal)).toEqual(after.map((_, i) => i));
    const kept = after.filter((c) => before.some((b) => b.id === c.id));
    expect(kept.length).toBe(after.length - extracted);

    const v2 = await h.manage.get(document.id);
    expect(v2).toMatchObject({ status: 'ready', stats: { relations: 11, extractedChunks: extracted } });
    // Los hashes de la app coinciden con el SHA-256 de Postgres (base del relleno de la migración 004).
    const { rows } = await pool.query<{ mismatches: number }>(
      `SELECT count(*)::int AS mismatches FROM chunks
        WHERE text_hash <> encode(sha256(convert_to(content, 'UTF8')), 'hex')`,
    );
    expect(rows[0]?.mismatches).toBe(0);
  });
});
