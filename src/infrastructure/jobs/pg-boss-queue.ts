import { PgBoss } from 'pg-boss';
import { type IngestionHandler, type IngestionQueue, type QueueStats } from '../../application/ports/jobs.js';
import { type Logger } from '../../application/ports/system.js';

export const INGEST_QUEUE = 'ingest-document';
export const DEAD_LETTER_QUEUE = 'ingest-document-dead';

export interface PgBossQueueSettings {
  readonly connectionString: string;
  /** Esquema propio para las tablas de pg-boss (no se mezclan con las del dominio). */
  readonly schema: string;
  /** Si false, esta réplica solo encola (API); otras réplicas (`pnpm worker`) procesan. */
  readonly consume: boolean;
  /** Trabajos simultáneos en esta réplica. */
  readonly concurrency: number;
  readonly maxAttempts: number;
  readonly retryDelaySeconds: number;
  readonly retryDelayMaxSeconds: number;
  /** Un trabajo activo más tiempo que esto se da por perdido (réplica caída) y se reintenta. */
  readonly expireInSeconds: number;
  readonly pollingIntervalSeconds: number;
}

interface JobData {
  documentId: string;
}

/**
 * Cola durable sobre Postgres con pg-boss (ADR-009):
 * - Cada réplica toma trabajos con `FOR UPDATE SKIP LOCKED`: un trabajo lo procesa una sola réplica.
 * - Política `exclusive` + `singletonKey = documentId`: como mucho un trabajo vivo (en cola, en
 *   reintento o activo) por documento, aunque varias réplicas re-encolen lo mismo al arrancar.
 * - Reintentos con espera exponencial y jitter de pg-boss; agotados (o ante un error definitivo),
 *   el trabajo pasa a la cola de muertos `ingest-document-dead` para inspección o redrive.
 * - Si una réplica muere con un trabajo activo, pg-boss lo expira y otra lo reintenta.
 */
export class PgBossQueue implements IngestionQueue {
  private constructor(
    private readonly boss: PgBoss,
    private readonly settings: PgBossQueueSettings,
    private readonly logger: Logger,
  ) {}

  static async start(
    settings: PgBossQueueSettings,
    handler: IngestionHandler,
    logger: Logger,
  ): Promise<PgBossQueue> {
    const boss = new PgBoss({
      connectionString: settings.connectionString,
      schema: settings.schema,
      application_name: 'graphrag-queue',
      max: settings.concurrency + 2,
    });
    boss.on('error', (error: Error) => {
      logger.error('Error de pg-boss', { error: error.message });
    });
    await boss.start();

    // La cola de muertos debe existir antes que la que la referencia. createQueue no toca una cola
    // existente, así que updateQueue aplica cambios de configuración (reintentos, expiración).
    await boss.createQueue(DEAD_LETTER_QUEUE, { retryLimit: 0, deleteAfterSeconds: 30 * 24 * 3600 });
    const options = {
      retryLimit: settings.maxAttempts - 1,
      retryDelay: settings.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: settings.retryDelayMaxSeconds,
      expireInSeconds: settings.expireInSeconds,
      deadLetter: DEAD_LETTER_QUEUE,
    };
    await boss.createQueue(INGEST_QUEUE, { policy: 'exclusive', ...options });
    await boss.updateQueue(INGEST_QUEUE, options);

    const queue = new PgBossQueue(boss, settings, logger);
    if (settings.consume) {
      await boss.work<JobData>(
        INGEST_QUEUE,
        {
          localConcurrency: settings.concurrency,
          batchSize: 1,
          perJobResults: true,
          pollingIntervalSeconds: settings.pollingIntervalSeconds,
        },
        async (jobs) =>
          Promise.all(
            jobs.map(async (job) => {
              const outcome = await handler({
                documentId: job.data.documentId,
                attempt: job.retryCount + 1,
                maxAttempts: settings.maxAttempts,
              });
              return {
                id: job.id,
                // 'failed' con intentos restantes ⇒ pg-boss lo reprograma con backoff.
                status:
                  outcome === 'completed'
                    ? ('completed' as const)
                    : outcome === 'retry'
                      ? ('failed' as const)
                      : ('deadletter' as const),
              };
            }),
          ),
      );
    }
    logger.info('Cola pg-boss lista', {
      schema: settings.schema,
      consume: settings.consume,
      concurrency: settings.concurrency,
      maxAttempts: settings.maxAttempts,
    });
    return queue;
  }

  async enqueue(documentId: string): Promise<void> {
    const id = await this.boss.send(INGEST_QUEUE, { documentId } satisfies JobData, {
      singletonKey: documentId,
    });
    if (id === null) this.logger.debug('El documento ya tenía un trabajo vivo', { documentId });
  }

  async drain(): Promise<void> {
    for (;;) {
      const s = await this.stats();
      if (s.queued === 0 && s.active === 0) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * Recuento exacto por estado. getQueue() de pg-boss lee una caché que se refresca cada minuto,
   * demasiado lenta para `drain`; por eso se consulta la tabla de trabajos (cubierto por el test
   * de integración, que fallaría si pg-boss cambiara su esquema).
   */
  async stats(): Promise<QueueStats> {
    const { rows } = await this.boss.getDb().executeSql(
      `SELECT name, state::text AS state, count(*)::int AS n
         FROM ${quoteIdent(this.settings.schema)}.job
        WHERE (name = $1 AND state IN ('created', 'retry', 'active')) OR (name = $2 AND state <> 'completed')
        GROUP BY name, state`,
      [INGEST_QUEUE, DEAD_LETTER_QUEUE],
    );
    const count = (name: string, state?: string): number =>
      (rows as { name: string; state: string; n: number }[])
        .filter((r) => r.name === name && (state === undefined || r.state === state))
        .reduce((sum, r) => sum + r.n, 0);
    return {
      driver: 'pg-boss',
      queued: count(INGEST_QUEUE, 'created') + count(INGEST_QUEUE, 'retry'),
      retrying: count(INGEST_QUEUE, 'retry'),
      active: count(INGEST_QUEUE, 'active'),
      dead: count(DEAD_LETTER_QUEUE),
      consuming: this.settings.consume,
    };
  }

  async stop(): Promise<void> {
    // graceful: deja de tomar trabajos y espera a los activos; lo que no termine lo expira y
    // reintenta otra réplica (o esta al volver).
    await this.boss.stop({ graceful: true, timeout: 10_000 });
  }
}

function quoteIdent(identifier: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error(`Esquema inválido: ${identifier}`);
  return `"${identifier}"`;
}
