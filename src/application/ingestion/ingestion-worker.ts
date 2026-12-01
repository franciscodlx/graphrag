import { DomainError, NotFoundError, ProviderError } from '../../domain/shared/errors.js';
import { type IngestionJob, type JobOutcome } from '../ports/jobs.js';
import { type DocumentRepository } from '../ports/repositories.js';
import { type Clock, type Logger } from '../ports/system.js';

/**
 * ¿Merece la pena repetir? Sí ante fallos transitorios del proveedor (límite de uso, 5xx, red) y
 * ante errores no tipados (conexión a la BD, carreras entre réplicas al crear la misma entidad).
 * No ante errores de dominio: credenciales, petición inválida, negativa del modelo, validación.
 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof ProviderError) return error.retryable;
  return !(error instanceof DomainError);
}

/**
 * Ejecuta un trabajo de ingesta y decide su destino. Es el dueño del estado final del documento:
 * mientras quedan reintentos lo deja en `pending` con el motivo, y solo lo marca `failed` cuando
 * no se va a reintentar más. Así la UI nunca muestra "fallido" algo que aún se va a reintentar.
 */
export class IngestionWorker {
  constructor(
    private readonly deps: {
      process: { execute(documentId: string): Promise<unknown> };
      documents: DocumentRepository;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  async handle(job: IngestionJob): Promise<JobOutcome> {
    const { documentId, attempt, maxAttempts } = job;
    const logger = this.deps.logger.child({ documentId, attempt, maxAttempts });
    try {
      await this.deps.process.execute(documentId);
      return 'completed';
    } catch (error) {
      // Borrado mientras esperaba: no hay nada que reintentar.
      if (error instanceof NotFoundError) return 'dead';
      const message = error instanceof Error ? error.message : String(error);
      const retry = isRetryable(error) && attempt < maxAttempts;
      const detail = retry
        ? `Intento ${attempt}/${maxAttempts} fallido: ${message} Se reintentará.`
        : attempt > 1
          ? `${message} (tras ${attempt} intentos)`
          : message;
      try {
        await this.deps.documents.updateStatus(documentId, retry ? 'pending' : 'failed', {
          error: detail,
          at: this.deps.clock.now(),
        });
      } catch (statusError) {
        logger.warn('No se pudo registrar el fallo en el documento', {
          error: statusError instanceof Error ? statusError.message : String(statusError),
        });
      }
      if (retry) logger.warn('Ingesta fallida: se reintentará', { error: message });
      else logger.error('Ingesta fallida definitivamente', { error: message });
      return retry ? 'retry' : 'dead';
    }
  }
}
