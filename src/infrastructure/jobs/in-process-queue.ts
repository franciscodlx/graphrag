import { type IngestionHandler, type IngestionQueue, type QueueStats } from '../../application/ports/jobs.js';
import { type Logger } from '../../application/ports/system.js';
import { backoffDelayMs } from '../../application/shared/backoff.js';

export interface InProcessQueueSettings {
  readonly concurrency: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

/**
 * Cola FIFO en proceso con concurrencia acotada, un trabajo vivo por documento y reintentos con
 * espera exponencial. Misma semántica que la de pg-boss pero sin durabilidad propia: si el proceso
 * muere, los documentos siguen en `pending/processing` y se re-encolan al arrancar (ADR-004/009).
 */
export class InProcessQueue implements IngestionQueue {
  private readonly waiting: { documentId: string; attempt: number }[] = [];
  private readonly active = new Set<string>();
  private readonly retrying = new Map<string, NodeJS.Timeout>();
  private dead = 0;
  private stopped = false;
  private idleWaiters: (() => void)[] = [];

  constructor(
    private readonly handler: IngestionHandler,
    private readonly settings: InProcessQueueSettings,
    private readonly logger: Logger,
  ) {}

  enqueue(documentId: string): Promise<void> {
    if (!this.isLive(documentId) && !this.stopped) {
      this.waiting.push({ documentId, attempt: 1 });
      this.pump();
    }
    return Promise.resolve();
  }

  drain(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  stats(): Promise<QueueStats> {
    return Promise.resolve({
      driver: 'in-process',
      queued: this.waiting.length + this.retrying.size,
      retrying: this.retrying.size,
      active: this.active.size,
      dead: this.dead,
      consuming: !this.stopped,
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    // Los reintentos programados se abandonan: el documento sigue en `pending` y se recupera al arrancar.
    for (const timer of this.retrying.values()) clearTimeout(timer);
    this.retrying.clear();
    this.waiting.length = 0;
    await Promise.race([this.drain(), new Promise((r) => setTimeout(r, 10_000))]);
  }

  private isLive(documentId: string): boolean {
    return (
      this.active.has(documentId) ||
      this.retrying.has(documentId) ||
      this.waiting.some((j) => j.documentId === documentId)
    );
  }

  private pump(): void {
    while (!this.stopped && this.active.size < this.settings.concurrency && this.waiting.length) {
      const job = this.waiting.shift();
      if (!job) break;
      this.active.add(job.documentId);
      void this.run(job.documentId, job.attempt);
    }
    this.notifyIfIdle();
  }

  private async run(documentId: string, attempt: number): Promise<void> {
    const { maxAttempts } = this.settings;
    let outcome;
    try {
      outcome = await this.handler({ documentId, attempt, maxAttempts });
    } catch (error) {
      // El manejador no debería lanzar; si lo hace, se trata como definitivo para no entrar en bucle.
      this.logger.error('El manejador de ingesta lanzó', {
        documentId,
        error: error instanceof Error ? error.message : String(error),
      });
      outcome = 'dead' as const;
    }
    this.active.delete(documentId);
    if (outcome === 'retry' && !this.stopped) {
      const delay = backoffDelayMs(attempt, {
        baseMs: this.settings.retryBaseMs,
        maxMs: this.settings.retryMaxMs,
      });
      this.logger.info('Reintento programado', { documentId, attempt: attempt + 1, delayMs: delay });
      const timer = setTimeout(() => {
        this.retrying.delete(documentId);
        this.waiting.push({ documentId, attempt: attempt + 1 });
        this.pump();
      }, delay);
      timer.unref();
      this.retrying.set(documentId, timer);
    } else if (outcome === 'dead') {
      this.dead++;
    }
    this.pump();
  }

  private isIdle(): boolean {
    return this.active.size === 0 && this.waiting.length === 0 && this.retrying.size === 0;
  }

  private notifyIfIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
