import pg from 'pg';
import { type HealthCheck, type Logger } from '../../../application/ports/system.js';
import { migrations } from './migrations.js';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
}

export async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Aplica migraciones pendientes bajo un advisory lock (varias réplicas no compiten) y verifica
 * que la dimensión de embeddings del esquema coincide con la configurada.
 */
export async function migrate(pool: Pool, embeddingDim: number, logger: Logger): Promise<string[]> {
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(470117)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));
    const pending = migrations(embeddingDim).filter((m) => !applied.has(m.version));
    for (const migration of pending) {
      logger.info('Aplicando migración', { version: migration.version });
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
    }

    const dim = await client.query<{ value: string }>(
      "SELECT value FROM schema_settings WHERE key = 'embedding_dim'",
    );
    const stored = Number(dim.rows[0]?.value);
    if (stored !== embeddingDim) {
      throw new Error(
        `El esquema usa embeddings de ${stored} dimensiones y la configuración ${embeddingDim}. ` +
          'Cambiar de modelo de embeddings exige reindexar (ver docs/adr/003).',
      );
    }
    return pending.map((m) => m.version);
  });
}

/** pgvector acepta el literal '[1,2,3]'. */
export function toVector(values: readonly number[]): string {
  return `[${values.join(',')}]`;
}

export class PostgresHealthCheck implements HealthCheck {
  readonly name = 'postgres';
  constructor(private readonly pool: Pool) {}
  async check(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
}
