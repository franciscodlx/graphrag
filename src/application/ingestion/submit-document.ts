import { assertValidDocumentInput, type Document } from '../../domain/documents/document.js';
import { ConflictError } from '../../domain/shared/errors.js';
import { type IngestionQueue } from '../ports/jobs.js';
import { type DocumentRepository } from '../ports/repositories.js';
import { type Clock, type ContentHasher, type IdGenerator, type Logger } from '../ports/system.js';

export interface SubmitDocumentInput {
  readonly title: string;
  readonly content: string;
  /** Identificador de origen (ruta, URL…). Reenviar el mismo origen con otro contenido lo reemplaza. */
  readonly source?: string | null;
}

export interface SubmitDocumentResult {
  readonly document: Document;
  /** Mismo contenido ya ingerido: no se reprocesa (idempotencia por hash), salvo si había fallado. */
  readonly duplicate: boolean;
  /** Había una versión anterior del mismo origen: se reprocesa de forma incremental (mismo id). */
  readonly replaced: boolean;
}

/** Registra un documento y lo encola para ingesta. Responde sin esperar al procesamiento. */
export class SubmitDocument {
  constructor(
    private readonly deps: {
      documents: DocumentRepository;
      queue: IngestionQueue;
      hasher: ContentHasher;
      ids: IdGenerator;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  async execute(input: SubmitDocumentInput): Promise<SubmitDocumentResult> {
    const { documents, queue, hasher, ids, clock, logger } = this.deps;
    const title = input.title.trim();
    const content = input.content.replace(/\r\n/g, '\n');
    const source = input.source?.trim() ?? null;
    assertValidDocumentInput(title, content);

    const contentHash = hasher.hash(content);
    const existing = await documents.findByContentHash(contentHash);
    if (existing?.status === 'failed') {
      // Reenviar un documento que falló (p. ej. faltaba la clave de Anthropic) lo reintenta.
      const at = clock.now();
      await documents.updateStatus(existing.id, 'pending', { error: null, at });
      await queue.enqueue(existing.id);
      logger.info('Documento fallido reenviado: se reintenta', { documentId: existing.id });
      return {
        document: { ...existing, status: 'pending', error: null, updatedAt: at },
        duplicate: false,
        replaced: false,
      };
    }
    if (existing) return { document: existing, duplicate: true, replaced: false };

    if (source) {
      const previous = await documents.findBySource(source);
      if (previous) {
        // Nueva versión del mismo origen: se conserva el documento (mismo id) y el worker solo
        // reextrae los fragmentos que cambiaron (ADR-011).
        const at = clock.now();
        const swapped = await documents.replaceContent(previous.id, { title, content, contentHash, at });
        if (!swapped) {
          throw new ConflictError('El documento se está procesando; vuelve a enviarlo cuando termine.');
        }
        await queue.enqueue(previous.id);
        logger.info('Nueva versión del documento: se reprocesará de forma incremental', {
          source,
          documentId: previous.id,
        });
        return {
          document: {
            ...previous,
            title,
            content,
            contentHash,
            status: 'pending',
            error: null,
            updatedAt: at,
          },
          duplicate: false,
          replaced: true,
        };
      }
    }

    const now = clock.now();
    const document: Document = {
      id: ids.next(),
      title,
      source,
      content,
      contentHash,
      status: 'pending',
      error: null,
      stats: null,
      createdAt: now,
      updatedAt: now,
    };
    await documents.insert(document);
    await queue.enqueue(document.id);
    logger.info('Documento encolado', { documentId: document.id, title, chars: content.length });
    return { document, duplicate: false, replaced: false };
  }
}
