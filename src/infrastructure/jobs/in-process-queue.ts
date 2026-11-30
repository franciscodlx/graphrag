import { type IngestionQueue } from '../../application/ports/jobs.js';
import { type Logger } from '../../application/ports/system.js';

/**
 * Cola FIFO en proceso con concurrencia acotada y sin duplicados. El estado durable vive en la
 * tabla `documents` (pending/processing), así que si el proceso muere, al arrancar se re-encolan
 * los pendientes (ver ADR-004). Para varias réplicas el reemplazo es una cola externa (SQS, pg-boss).
 */
export class InProcessQueue implements IngestionQueue {
  private readonly waiting: string[] = [];
  private readonly active = new Set<string>();
  private idleWaiters: (() => void)[] = [];

  constructor(
    private readonly handler: (documentId: string) => Promise<unknown>,
    private readonly concurrency: number,
    private readonly logger: Logger,
  ) {}

  enqueue(documentId: string): void {
    if (this.active.has(documentId) || this.waiting.includes(documentId)) return;
    this.waiting.push(documentId);
    this.pump();
  }

  drain(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.active.size < this.concurrency && this.waiting.length) {
      const id = this.waiting.shift();
      if (id === undefined) break;
      this.active.add(id);
      void this.handler(id)
        .catch((error: unknown) => {
          // El caso de uso ya marcó el documento como fallido; aquí solo evitamos el rechazo no gestionado.
          this.logger.warn('Trabajo de ingesta fallido', {
            documentId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.active.delete(id);
          this.pump();
          if (this.isIdle()) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }

  private isIdle(): boolean {
    return this.active.size === 0 && this.waiting.length === 0;
  }
}
