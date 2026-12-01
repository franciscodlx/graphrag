/**
 * Cola pg-boss contra Postgres real (ADR-009). Se activa con TEST_DATABASE_URL; usa su propia base
 * de datos (`<nombre>_queue`) para no chocar con el otro test de integración, que corre en paralelo.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type IngestionHandler } from '../../src/application/ports/jobs.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { PgBossQueue, type PgBossQueueSettings } from '../../src/infrastructure/jobs/pg-boss-queue.js';

const base = process.env['TEST_DATABASE_URL'];

describe.skipIf(!base)('cola pg-boss (integración)', () => {
  // Solo se evalúa con TEST_DATABASE_URL (sin ella el bloque se omite pero su cuerpo se recorre).
  const url = base ? `${base}_queue` : 'postgres://localhost/omitido';
  const db = new URL(url).pathname.slice(1);
  const adminUrl = url.replace(/\/[^/]+$/, '/postgres');
  let open: PgBossQueue[] = [];
  let n = 0;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${db}`);
    await admin.end();
  });

  afterEach(async () => {
    await Promise.all(open.map((q) => q.stop()));
    open = [];
  });

  afterAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.end();
  });

  /** Cada test con su propio esquema: colas y trabajos aislados. */
  const settings = (overrides: Partial<PgBossQueueSettings> = {}): PgBossQueueSettings => ({
    connectionString: url,
    schema: `pgboss_t${n}`,
    consume: true,
    concurrency: 2,
    maxAttempts: 3,
    retryDelaySeconds: 1,
    retryDelayMaxSeconds: 1,
    expireInSeconds: 60,
    pollingIntervalSeconds: 0.5,
    ...overrides,
  });
  const start = async (handler: IngestionHandler, overrides: Partial<PgBossQueueSettings> = {}) => {
    const queue = await PgBossQueue.start(settings(overrides), handler, silentLogger);
    open.push(queue);
    return queue;
  };
  const nextSchema = () => {
    n++;
  };

  it('procesa, reintenta con espera y numera los intentos', async () => {
    nextSchema();
    const attempts: number[] = [];
    const queue = await start(({ attempt, maxAttempts }) => {
      attempts.push(attempt);
      expect(maxAttempts).toBe(3);
      return Promise.resolve(attempt < 2 ? 'retry' : 'completed');
    });
    await queue.enqueue('doc-1');
    await queue.drain();
    expect(attempts).toEqual([1, 2]);
    expect(await queue.stats()).toMatchObject({ driver: 'pg-boss', queued: 0, active: 0, dead: 0 });
  }, 20_000);

  it('un error definitivo va directo a la cola de muertos sin reintentos', async () => {
    nextSchema();
    let calls = 0;
    const queue = await start(() => {
      calls++;
      return Promise.resolve('dead');
    });
    await queue.enqueue('doc-x');
    await queue.drain();
    expect(calls).toBe(1);
    expect((await queue.stats()).dead).toBe(1);
  }, 20_000);

  it('agotados los intentos, el trabajo acaba en la cola de muertos', async () => {
    nextSchema();
    let calls = 0;
    const queue = await start(
      () => {
        calls++;
        return Promise.resolve('retry');
      },
      { maxAttempts: 2 },
    );
    await queue.enqueue('doc-y');
    await queue.drain();
    expect(calls).toBe(2);
    expect((await queue.stats()).dead).toBe(1);
  }, 20_000);

  it('como mucho un trabajo vivo por documento (política exclusive)', async () => {
    nextSchema();
    const producer = await start(() => Promise.resolve('completed'), { consume: false });
    for (let i = 0; i < 3; i++) await producer.enqueue('doc-dup');
    await producer.enqueue('doc-otro');
    expect(await producer.stats()).toMatchObject({ queued: 2, consuming: false });

    const seen: string[] = [];
    const consumer = await start(({ documentId }) => {
      seen.push(documentId);
      return Promise.resolve('completed');
    });
    await consumer.drain();
    expect(seen.sort()).toEqual(['doc-dup', 'doc-otro']);
  }, 20_000);

  it('dos réplicas reparten el trabajo y cada documento se procesa exactamente una vez', async () => {
    nextSchema();
    const processedBy = new Map<string, string[]>();
    const replica =
      (name: string): IngestionHandler =>
      async ({ documentId }) => {
        processedBy.set(documentId, [...(processedBy.get(documentId) ?? []), name]);
        await new Promise((r) => setTimeout(r, 30));
        return 'completed';
      };
    const a = await start(replica('A'));
    const b = await start(replica('B'));
    const ids = Array.from({ length: 20 }, (_, i) => `doc-${i}`);
    for (const id of ids) await a.enqueue(id);
    await Promise.all([a.drain(), b.drain()]);

    expect([...processedBy.keys()].sort()).toEqual([...ids].sort());
    for (const runs of processedBy.values()) expect(runs).toHaveLength(1);
  }, 30_000);
});
