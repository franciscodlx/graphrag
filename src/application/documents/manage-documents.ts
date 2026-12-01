import { type Document } from '../../domain/documents/document.js';
import { ConflictError, NotFoundError } from '../../domain/shared/errors.js';
import { type IngestionQueue } from '../ports/jobs.js';
import {
  type DocumentRepository,
  type DocumentSummary,
  type GraphRepository,
} from '../ports/repositories.js';
import { type Clock } from '../ports/system.js';

/** Consultas y mantenimiento de documentos (listar, ver, borrar, reintentar). */
export class ManageDocuments {
  constructor(
    private readonly deps: {
      documents: DocumentRepository;
      graph: GraphRepository;
      queue: IngestionQueue;
      clock: Clock;
    },
  ) {}

  list(): Promise<DocumentSummary[]> {
    return this.deps.documents.list();
  }

  async get(id: string): Promise<Document> {
    const document = await this.deps.documents.findById(id);
    if (!document) throw new NotFoundError('Documento no encontrado.');
    return document;
  }

  /** Borra el documento y lo que el grafo sabía *solo* por él (aristas sin otra evidencia). */
  async delete(id: string): Promise<{ prunedRelations: number; prunedEntities: number }> {
    const document = await this.get(id);
    if (document.status === 'processing') throw new ConflictError('El documento se está procesando.');
    await this.deps.documents.delete(id);
    const pruned = await this.deps.graph.pruneOrphans();
    return { prunedRelations: pruned.relations, prunedEntities: pruned.entities };
  }

  async retry(id: string): Promise<void> {
    const document = await this.get(id);
    if (document.status !== 'failed') throw new ConflictError('Solo se reintentan documentos fallidos.');
    await this.deps.documents.updateStatus(id, 'pending', { error: null, at: this.deps.clock.now() });
    await this.deps.queue.enqueue(id);
  }
}
