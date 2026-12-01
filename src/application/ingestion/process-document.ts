import { chunkText, type ChunkingOptions } from '../../domain/documents/chunker.js';
import { type IngestionStats } from '../../domain/documents/document.js';
import { planIncrementalUpdate } from '../../domain/documents/incremental.js';
import { groundExtraction } from '../../domain/graph/extraction.js';
import { NotFoundError } from '../../domain/shared/errors.js';
import { type Embedder, type KnowledgeExtractor } from '../ports/ai.js';
import {
  type ChunkRepository,
  type DocumentRepository,
  type GraphRepository,
  type NewChunk,
} from '../ports/repositories.js';
import { type Clock, type ContentHasher, type IdGenerator, type Logger } from '../ports/system.js';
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
 * Pipeline de ingesta de un documento, incremental (ADR-011):
 *   fragmentar → comparar con los fragmentos guardados (hash del texto) → conservar los iguales,
 *   borrar los que desaparecen → embeddings de los nuevos → (solo nuevos o sin extraer) extracción
 *   con LLM → grounding de citas → resolución de entidades → aristas con evidencia.
 *
 * Un documento nuevo es el caso trivial (todo es nuevo). Al reemplazar un documento por otra versión
 * solo los fragmentos cambiados pasan por Claude; las entidades y relaciones del resto conservan
 * sus ids. Un reintento tras un fallo retoma donde quedó: cada fragmento se marca como extraído al
 * terminar, y los marcados no se repiten.
 */
export class ProcessDocument {
  constructor(
    private readonly deps: {
      documents: DocumentRepository;
      chunks: ChunkRepository;
      graph: GraphRepository;
      embedder: Embedder;
      extractor: KnowledgeExtractor;
      hasher: ContentHasher;
      ids: IdGenerator;
      clock: Clock;
      logger: Logger;
    },
    private readonly settings: ProcessDocumentSettings,
  ) {}

  async execute(documentId: string): Promise<IngestionStats> {
    const { documents, chunks, graph, embedder, extractor, hasher, ids, clock } = this.deps;
    const logger = this.deps.logger.child({ documentId });
    const document = await documents.findById(documentId);
    if (!document) throw new NotFoundError(`Documento ${documentId} no encontrado.`);

    const startedAt = clock.now();
    await documents.updateStatus(documentId, 'processing', { error: null, at: startedAt });

    try {
      const embeddingInput = (text: string): string => `${document.title}\n${text}`;
      const spans = chunkText(document.content, this.settings.chunking).map((span) => ({
        ...span,
        textHash: hasher.hash(span.text),
        embeddingHash: hasher.hash(embeddingInput(span.text)),
      }));
      const plan = planIncrementalUpdate(spans, await chunks.listStates(documentId), extractor.version);
      const reextract = plan.keep.filter((k) => k.reextract).map((k) => k.id);

      // 1. Quitar lo que ya no está y lo que hay que volver a extraer, y podar el grafo.
      await chunks.deleteMany(plan.remove);
      await graph.clearChunkFacts(reextract);
      await graph.pruneOrphans();

      // 2. Recolocar los conservados (cambian de posición) y recalcular embeddings si cambió el título.
      await chunks.updatePositions(
        plan.keep.map(({ id, ordinal, start, end }) => ({ id, ordinal, start, end })),
      );
      const spanAt = new Map(spans.map((s) => [s.ordinal, s]));
      const reembed = plan.keep.filter((k) => k.reembed);
      for (const batch of batches(reembed, this.settings.embeddingBatchSize)) {
        const texts = batch.map((k) => embeddingInput(spanAt.get(k.ordinal)?.text ?? ''));
        const vectors = await embedder.embed(texts, 'document');
        for (const [i, k] of batch.entries()) {
          await chunks.updateEmbedding(k.id, vectors[i] ?? [], spanAt.get(k.ordinal)?.embeddingHash ?? '');
        }
      }

      // 3. Fragmentos nuevos: embeddings e inserción.
      const fresh = plan.insert.flatMap((ordinal) => {
        const span = spanAt.get(ordinal);
        return span ? [span] : [];
      });
      const inserted: NewChunk[] = [];
      for (const batch of batches(fresh, this.settings.embeddingBatchSize)) {
        const vectors = await embedder.embed(
          batch.map((s) => embeddingInput(s.text)),
          'document',
        );
        batch.forEach((span, i) =>
          inserted.push({ ...span, id: ids.next(), documentId, embedding: vectors[i] ?? [] }),
        );
      }
      await chunks.insertMany(inserted);

      const toExtract = [
        ...inserted.map((c) => ({ id: c.id, ordinal: c.ordinal, text: c.text })),
        ...plan.keep
          .filter((k) => k.reextract)
          .map((k) => ({ id: k.id, ordinal: k.ordinal, text: spanAt.get(k.ordinal)?.text ?? '' })),
      ].sort((a, b) => a.ordinal - b.ordinal);
      logger.info('Fragmentos planificados', {
        chunks: spans.length,
        reused: spans.length - toExtract.length,
        toExtract: toExtract.length,
        removed: plan.remove.length,
        reembedded: reembed.length,
      });

      // 4. Extracción solo de lo necesario. El vocabulario de partida son las entidades que ya
      //    mencionan los fragmentos conservados, para que el modelo reutilice sus nombres.
      const resolver = new EntityResolver({ graph, ids, logger }, this.settings.entityMergeThreshold);
      const known = new Map<string, { name: string; type: string }>();
      const keptIds = plan.keep.filter((k) => !k.reextract).map((k) => k.id);
      for (const e of keptIds.length ? await graph.entitiesMentionedIn(keptIds) : []) {
        known.set(e.key, { name: e.name, type: e.type });
      }
      let ungrounded = 0;
      let fuzzy = 0;

      for (const chunk of toExtract) {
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
          if (relation.similarity < 1) fuzzy++;
        }
        // Marca de progreso: un reintento no vuelve a pagar este fragmento.
        await chunks.markExtracted(chunk.id, extractor.version, clock.now());
        logger.debug('Fragmento procesado', {
          chunk: chunk.ordinal,
          entities: grounded.entities.length,
          relations: grounded.relations.length,
        });
      }

      const totals = await graph.documentGraphStats(documentId);
      const stats: IngestionStats = {
        chunks: spans.length,
        entities: totals.entities,
        relations: totals.relations,
        ungroundedRelations: ungrounded,
        fuzzyGroundedRelations: fuzzy,
        extractedChunks: toExtract.length,
        reusedChunks: spans.length - toExtract.length,
        durationMs: clock.now().getTime() - startedAt.getTime(),
      };
      await documents.updateStatus(documentId, 'ready', { stats, error: null, at: clock.now() });
      logger.info('Documento ingerido', { ...stats });
      return stats;
    } catch (error) {
      // El estado final (pending para reintentar o failed) lo decide IngestionWorker.
      logger.warn('Falló el intento de ingesta', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}
