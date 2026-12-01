/**
 * Cola de trabajos de ingesta (ADR-009). Dos implementaciones con la misma semántica: en proceso
 * (desarrollo, tests, sin Postgres) y pg-boss sobre Postgres (varias réplicas).
 */
export interface IngestionJob {
  readonly documentId: string;
  /** 1 en el primer intento. */
  readonly attempt: number;
  readonly maxAttempts: number;
}

/**
 * Qué hacer con el trabajo: `completed`; `retry`, volver a intentarlo tras la espera exponencial;
 * `dead`, no reintentar (error definitivo o intentos agotados) y dejarlo en la cola de muertos.
 */
export type JobOutcome = 'completed' | 'retry' | 'dead';

/** Procesa un trabajo. No lanza: decide el resultado (ver `IngestionWorker`). */
export type IngestionHandler = (job: IngestionJob) => Promise<JobOutcome>;

export interface QueueStats {
  readonly driver: 'in-process' | 'pg-boss';
  /** Esperando turno, incluidos los que esperan su reintento. */
  readonly queued: number;
  /** De ellos, los que esperan un reintento programado. */
  readonly retrying: number;
  readonly active: number;
  /** Trabajos descartados (error definitivo o intentos agotados), en la ventana de retención. */
  readonly dead: number;
  /** Este proceso consume trabajos (una réplica solo-API encola pero no procesa). */
  readonly consuming: boolean;
}

export interface IngestionQueue {
  /** Idempotente: si el documento ya tiene un trabajo vivo (en cola, en reintento o activo), no hace nada. */
  enqueue(documentId: string): Promise<void>;
  /** Espera a que no quede ningún trabajo pendiente, en reintento ni activo. */
  drain(): Promise<void>;
  stats(): Promise<QueueStats>;
  /** Deja de tomar trabajos y espera (acotado) a los que están en curso. */
  stop(): Promise<void>;
}
