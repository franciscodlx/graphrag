import { type AnswerContext } from '../../domain/answering/context.js';
import { type Entity, type Relation } from '../../domain/graph/graph.js';
import { type RawExtraction } from '../../domain/graph/extraction.js';

export type EmbeddingPurpose = 'document' | 'query';

/** Modelo de embeddings. Implementaciones: local (transformers.js), Voyage, hashing (tests/offline). */
export interface Embedder {
  readonly dimension: number;
  readonly modelId: string;
  embed(texts: readonly string[], purpose: EmbeddingPurpose): Promise<number[][]>;
}

export interface ExtractionRequest {
  readonly documentTitle: string;
  readonly chunkText: string;
  /** Entidades ya vistas en el mismo documento: el modelo reutiliza sus nombres exactos. */
  readonly knownEntities: readonly { name: string; type: string }[];
}

/** Extrae entidades y relaciones (con cita literal) de un fragmento. */
export interface KnowledgeExtractor {
  /**
   * Identifica modelo + prompt de extracción. Un fragmento extraído con otra versión se vuelve a
   * extraer al reprocesar su documento (ADR-011).
   */
  readonly version: string;
  extract(request: ExtractionRequest): Promise<RawExtraction>;
}

export interface GeneratedAnswer {
  /** Markdown con marcadores de cita [R1], [C2], [K1]. */
  readonly answer: string;
  /** El modelo declara que el contexto no basta para responder. */
  readonly insufficientContext: boolean;
}

export interface AnswerOptions {
  /** Si se indica, la respuesta se genera en streaming y cada trozo de texto nuevo llega aquí. */
  readonly onDelta?: (text: string) => void;
  /** Cancela la generación (p. ej. el cliente HTTP se desconectó). */
  readonly signal?: AbortSignal;
}

export interface AnswerGenerator {
  /** Devuelve siempre la respuesta completa y validada, haya o no streaming. */
  answer(question: string, context: AnswerContext, options?: AnswerOptions): Promise<GeneratedAnswer>;
}

export interface CommunityReport {
  readonly title: string;
  readonly summary: string;
}

export interface CommunitySummarizer {
  summarize(input: {
    entities: readonly Entity[];
    relations: readonly (Relation & { sourceName: string; targetName: string })[];
    /** Informes de sus subcomunidades (nivel siguiente), ya resumidos: se resume de abajo arriba. */
    subCommunities?: readonly CommunityReport[];
    level?: number;
  }): Promise<CommunityReport>;
}

export interface JudgeVerdict {
  /** Afirmaciones de la respuesta respaldadas por las citas / afirmaciones totales (0..1). */
  readonly faithfulness: number;
  /** Afirmaciones sin respaldo detectadas por el juez. */
  readonly unsupportedClaims: readonly string[];
}

/** LLM-as-judge: ¿lo que dice la respuesta está respaldado por el contexto que cita? */
export interface AnswerJudge {
  judge(input: { question: string; answer: string; citedContext: AnswerContext }): Promise<JudgeVerdict>;
}
