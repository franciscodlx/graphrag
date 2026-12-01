import { chunkText, type ChunkingOptions } from '../../domain/documents/chunker.js';
import { type IngestionStats } from '../../domain/documents/document.js';
import { groundExtraction } from '../../domain/graph/extraction.js';
import { NotFoundError } from '../../domain/shared/errors.js';
import { type Embedder, type KnowledgeExtractor } from '../ports/ai.js';
import {
  type ChunkRepository,
  type DocumentRepository,
  type GraphRepository,
  type NewChunk,
} from '../ports/repositories.js';
import { type Clock, type IdGenerator, type Logger } from '../ports/system.js';
import { batches } from '../shared/concurrency.js';
import { EntityResolver, entityEmbeddingText } from './entity-resolver.js';

export interface ProcessDocumentSettings {
  readonly chunking: ChunkingOptions;
  readonly embeddingBatchSize: number;
  readonly entityMergeThreshold: number;
  /** Cuántas entidades conocidas del documento se pasan al extractor como vocabulario. */
  readonly knownEntitiesHint: number;
  /** Similitud mínima de una cita no literal (ADR-007); 1 = solo literales. */
  readonly groundingMinSimilarity: number;
}

/**
 * Pipeline de ingesta de un documento:
 *   fragmentar → embeddings → (por fragmento) extracción con LLM → grounding de citas →
 *   resolución de entidades → aristas con evidencia.
 * Es re-ejecutable: limpia lo que hubiera de un intento previo antes de empezar.
 */
export class ProcessDocument {
  constructor(
    private readonly deps: {
      documents: DocumentRepository;
      chunks: ChunkRepository;
      graph: GraphRepository;
      embedder: Embedder;
      extractor: KnowledgeExtractor;
      ids: IdGenerator;
      clock: Clock;
      logger: Logger;
    },
    private readonly settings: ProcessDocumentSettings,
  ) {}

  async execute(documentId: string): Promise<IngestionStats> {
    const { documents, chunks, graph, embedder, extractor, ids, clock } = this.deps;
    const logger = this.deps.logger.child({ documentId });
    const document = await documents.findById(documentId);
    if (!document) throw new NotFoundError(`Documento ${documentId} no encontrado.`);

    const startedAt = clock.now();
    await documents.updateStatus(documentId, 'processing', { error: null, at: startedAt });

    try {
      await chunks.deleteByDocument(documentId);
      await graph.pruneOrphans();

      const spans = chunkText(document.content, this.settings.chunking);
      const stored: NewChunk[] = [];
      for (const batch of batches(spans, this.settings.embeddingBatchSize)) {
        const vectors = await embedder.embed(
          batch.map((s) => `${document.title}\n${s.text}`),
          'document',
        );
        batch.forEach((span, i) =>
          stored.push({ ...span, id: ids.next(), documentId, embedding: vectors[i] ?? [] }),
        );
      }
      await chunks.insertMany(stored);
      logger.info('Fragmentos indexados', { chunks: stored.length });

      const resolver = new EntityResolver({ graph, ids, logger }, this.settings.entityMergeThreshold);
      const known = new Map<string, { name: string; type: string }>();
      const entityIds = new Set<string>();
      let relations = 0;
      let ungrounded = 0;
      let fuzzy = 0;

      for (const chunk of stored) {
        const raw = await extractor.extract({
          documentTitle: document.title,
          chunkText: chunk.text,
          knownEntities: [...known.values()].slice(-this.settings.knownEntitiesHint),
        });
        const grounded = groundExtraction(raw, chunk.text, {
          minSimilarity: this.settings.groundingMinSimilarity,
        });
        ungrounded += grounded.rejected.length;
        if (grounded.rejected.length) {
          logger.debug('Relaciones descartadas en grounding', {
            chunk: chunk.ordinal,
            rejected: grounded.rejected,
          });
        }

        const vectors = grounded.entities.length
          ? await embedder.embed(grounded.entities.map(entityEmbeddingText), 'document')
          : [];
        const idByKey = new Map<string, string>();
        for (const [i, entity] of grounded.entities.entries()) {
          const id = await resolver.resolve(entity, vectors[i] ?? []);
          idByKey.set(entity.key, id);
          entityIds.add(id);
          known.set(entity.key, { name: entity.name, type: entity.type });
          await graph.addMentions(id, [chunk.id]);
        }

        for (const relation of grounded.relations) {
          const sourceId = idByKey.get(relation.sourceKey);
          const targetId = idByKey.get(relation.targetKey);
          if (!sourceId || !targetId || sourceId === targetId) continue;
          const relationId = await graph.upsertRelation({
            id: ids.next(),
            sourceId,
            targetId,
            type: relation.type,
            description: relation.description,
          });
          await graph.addEvidence({
            relationId,
            chunkId: chunk.id,
            quote: relation.quote,
            similarity: relation.similarity,
          });
          relations++;
          if (relation.similarity < 1) fuzzy++;
        }
        logger.debug('Fragmento procesado', {
          chunk: chunk.ordinal,
          entities: grounded.entities.length,
          relations: grounded.relations.length,
        });
      }

      const stats: IngestionStats = {
        chunks: stored.length,
        entities: entityIds.size,
        relations,
        ungroundedRelations: ungrounded,
        fuzzyGroundedRelations: fuzzy,
        durationMs: clock.now().getTime() - startedAt.getTime(),
      };
      await documents.updateStatus(documentId, 'ready', { stats, error: null, at: clock.now() });
      logger.info('Documento ingerido', { ...stats });
      return stats;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await documents.updateStatus(documentId, 'failed', { error: message, at: clock.now() });
      logger.error('Falló la ingesta', { error: message });
      throw error;
    }
  }
}
