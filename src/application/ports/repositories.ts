import { type Document, type DocumentStatus, type IngestionStats } from '../../domain/documents/document.js';
import { type TextSpan } from '../../domain/documents/chunker.js';
import { type Community, type Entity, type Relation, type Subgraph } from '../../domain/graph/graph.js';
import { type ScoredChunk } from '../../domain/retrieval/retrieval.js';

export interface DocumentSummary {
  readonly id: string;
  readonly title: string;
  readonly source: string | null;
  readonly status: DocumentStatus;
  readonly error: string | null;
  readonly stats: IngestionStats | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DocumentRepository {
  insert(document: Document): Promise<void>;
  findById(id: string): Promise<Document | null>;
  findByContentHash(hash: string): Promise<Document | null>;
  findBySource(source: string): Promise<Document | null>;
  list(): Promise<DocumentSummary[]>;
  /** Documentos que quedaron a medias (p. ej. el proceso murió): se re-encolan al arrancar. */
  listUnfinished(): Promise<string[]>;
  updateStatus(
    id: string,
    status: DocumentStatus,
    details: { error?: string | null; stats?: IngestionStats | null; at: Date },
  ): Promise<void>;
  /**
   * Nueva versión de un documento existente (mismo origen): cambia título y contenido, conserva el
   * id y lo deja en `pending` (ADR-011). Devuelve false, sin tocar nada, si se está procesando.
   */
  replaceContent(
    id: string,
    next: { title: string; content: string; contentHash: string; at: Date },
  ): Promise<boolean>;
  /** Borra el documento y en cascada sus fragmentos, menciones y evidencias. */
  delete(id: string): Promise<boolean>;
}

export interface NewChunk extends TextSpan {
  readonly id: string;
  readonly documentId: string;
  readonly embedding: readonly number[];
  /** Hash del texto: identifica el fragmento entre versiones del documento (ADR-011). */
  readonly textHash: string;
  /** Hash de lo que se embebió (título + texto): si cambia el título, se recalcula el embedding. */
  readonly embeddingHash: string;
}

/** Estado de un fragmento ya guardado, para decidir qué se reaprovecha en una nueva versión. */
export interface StoredChunkState {
  readonly id: string;
  readonly ordinal: number;
  readonly textHash: string;
  readonly embeddingHash: string;
  /** null ⇒ la extracción no llegó a completarse (intento anterior interrumpido). */
  readonly extractedAt: Date | null;
  /** Versión del extractor (modelo + prompt) que lo procesó; null en fragmentos anteriores a ADR-011. */
  readonly extractionVersion: string | null;
}

export interface ChunkRepository {
  insertMany(chunks: readonly NewChunk[]): Promise<void>;
  deleteByDocument(documentId: string): Promise<void>;
  listStates(documentId: string): Promise<StoredChunkState[]>;
  deleteMany(ids: readonly string[]): Promise<void>;
  /** Reordena fragmentos conservados (su posición cambia al editar el documento). */
  updatePositions(
    positions: readonly { id: string; ordinal: number; start: number; end: number }[],
  ): Promise<void>;
  updateEmbedding(id: string, embedding: readonly number[], embeddingHash: string): Promise<void>;
  markExtracted(id: string, version: string, at: Date): Promise<void>;
  searchByVector(embedding: readonly number[], limit: number): Promise<ScoredChunk[]>;
  /** Búsqueda léxica (full-text) por términos ya normalizados; OR entre términos, ordenada por rango. */
  searchByTerms(terms: readonly string[], limit: number): Promise<ScoredChunk[]>;
  findByIds(ids: readonly string[]): Promise<ScoredChunk[]>;
  count(): Promise<number>;
}

export interface NewEntity extends Entity {
  readonly embedding: readonly number[];
}

export interface GraphStats {
  readonly entities: number;
  readonly relations: number;
  readonly evidence: number;
  readonly communities: number;
}

export interface GraphRepository {
  /** Busca por clave canónica o por cualquiera de las claves de sus alias. */
  findEntityByKey(key: string): Promise<Entity | null>;
  /** Entidades del mismo tipo semánticamente cercanas (para resolución de duplicados). */
  findSimilarEntity(
    embedding: readonly number[],
    type: string,
    minSimilarity: number,
  ): Promise<(Entity & { similarity: number }) | null>;
  /** Inserta y devuelve el id definitivo (el existente si otra ingesta creó la misma clave). */
  insertEntity(entity: NewEntity): Promise<string>;
  addAlias(entityId: string, alias: { name: string; key: string }): Promise<void>;
  addMentions(entityId: string, chunkIds: readonly string[]): Promise<void>;
  /** Inserta o refuerza (+1 de peso) la relación (source, target, type) y devuelve su id. */
  upsertRelation(relation: Omit<Relation, 'weight'>): Promise<string>;
  addEvidence(evidence: {
    relationId: string;
    chunkId: string;
    quote: string;
    similarity: number;
  }): Promise<void>;
  /** Recalcula pesos y borra relaciones sin evidencia y entidades sin menciones. */
  pruneOrphans(): Promise<{ relations: number; entities: number }>;
  /** Quita menciones y evidencias de esos fragmentos (para volver a extraerlos). */
  clearChunkFacts(chunkIds: readonly string[]): Promise<void>;
  /** Entidades y relaciones distintas respaldadas por los fragmentos del documento. */
  documentGraphStats(documentId: string): Promise<{ entities: number; relations: number }>;

  searchEntitiesByVector(
    embedding: readonly number[],
    limit: number,
  ): Promise<(Entity & { similarity: number })[]>;
  entitiesMentionedIn(chunkIds: readonly string[]): Promise<Entity[]>;
  /** Recorre el grafo hasta `maxHops` saltos (sin dirección) desde las semillas. */
  expand(seedIds: readonly string[], maxHops: number, relationLimit: number): Promise<Subgraph>;
  /** Subgrafo arbitrario para visualizar (las entidades más conectadas). */
  snapshot(entityLimit: number): Promise<Subgraph>;
  findEntitiesByIds(ids: readonly string[]): Promise<Entity[]>;
  /** Todas las aristas con peso (para detectar comunidades). */
  allEdges(): Promise<{ source: string; target: string; weight: number }[]>;
  allEntityIds(): Promise<string[]>;
  /** Relaciones (con evidencia) cuyos dos extremos están en el conjunto dado. */
  relationsAmong(entityIds: readonly string[], limit: number): Promise<Subgraph>;
  stats(): Promise<GraphStats>;
}

export interface CommunityRepository {
  replaceAll(communities: readonly (Community & { embedding: readonly number[] })[]): Promise<void>;
  /** `level` filtra por nivel de la jerarquía; sin él busca en todos. */
  searchByVector(
    embedding: readonly number[],
    limit: number,
    options?: { level?: number },
  ): Promise<(Community & { similarity: number })[]>;
  list(): Promise<Community[]>;
}
