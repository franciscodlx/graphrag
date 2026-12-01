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

  const harness = () =>
    buildHarness({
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
});
