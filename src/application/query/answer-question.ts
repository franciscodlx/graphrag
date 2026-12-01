import {
  buildAnswerContext,
  resolveCitations,
  type AnswerContext,
  type ContextItem,
} from '../../domain/answering/context.js';
import { type Community, type Entity, type Subgraph, EMPTY_SUBGRAPH } from '../../domain/graph/graph.js';
import {
  rankRelations,
  reciprocalRankFusion,
  restrictSubgraph,
  type ScoredChunk,
} from '../../domain/retrieval/retrieval.js';
import { ValidationError } from '../../domain/shared/errors.js';
import { searchTerms } from '../../domain/text/normalize.js';
import { type AnswerGenerator, type Embedder } from '../ports/ai.js';
import {
  type ChunkRepository,
  type CommunityRepository,
  type GraphRepository,
} from '../ports/repositories.js';
import { type Clock, type Logger } from '../ports/system.js';

/**
 * - `hybrid`: RAG híbrido clásico (vector + full-text con RRF). Línea base para comparar.
 * - `graph` : búsqueda local GraphRAG. Semillas (entidades similares a la pregunta + entidades
 *             mencionadas en los mejores fragmentos) → recorrido de N saltos → relaciones citables.
 * - `global`: preguntas temáticas ("¿cuáles son los riesgos principales?"): resúmenes de
 *             comunidades + sus relaciones internas.
 */
export type QueryMode = 'hybrid' | 'graph' | 'global';

export interface AnswerQuestionInput {
  readonly question: string;
  readonly mode?: QueryMode;
  readonly maxHops?: number;
  /**
   * Solo modo `global`: nivel de la jerarquía de comunidades (0 = temas más amplios). Sin él se
   * busca en todos los niveles y gana el informe más parecido a la pregunta, sea amplio o concreto.
   */
  readonly communityLevel?: number;
}

export interface QueryResult {
  readonly question: string;
  readonly mode: QueryMode;
  readonly answer: string;
  readonly insufficientContext: boolean;
  readonly citations: readonly ContextItem[];
  readonly invalidCitations: readonly string[];
  /** Subgrafo usado como contexto (para visualizarlo junto a la respuesta). */
  readonly subgraph: Subgraph;
  readonly seeds: readonly string[];
  readonly contextSize: { relations: number; chunks: number; communities: number };
  readonly timings: { retrievalMs: number; generationMs: number };
  /** Si se pidió `global` y no hay comunidades, se degrada a `graph`. */
  readonly note: string | null;
}

/**
 * Eventos de una consulta en streaming, en este orden: un `context` (en cuanto termina la
 * recuperación, para pintar el subgrafo mientras se genera) y cero o más `delta` con texto.
 * El texto de los `delta` es provisional: el resultado final trae la respuesta con las citas
 * ya validadas (las inventadas, eliminadas).
 */
export type QueryEvent =
  | {
      readonly type: 'context';
      readonly mode: QueryMode;
      readonly note: string | null;
      readonly subgraph: Subgraph;
      readonly seeds: readonly string[];
      readonly contextSize: QueryResult['contextSize'];
      readonly retrievalMs: number;
    }
  | { readonly type: 'delta'; readonly text: string };

export interface AnswerQuestionOptions {
  readonly onEvent?: (event: QueryEvent) => void;
  readonly signal?: AbortSignal;
}

export interface AnswerQuestionSettings {
  readonly chunkCandidates: number;
  readonly chunksInContext: number;
  readonly seedEntities: number;
  readonly defaultMaxHops: number;
  readonly relationCandidates: number;
  readonly relationsInContext: number;
  readonly communitiesInContext: number;
}

export const QUESTION_LIMITS = { min: 3, max: 2000, maxHops: 3, maxCommunityLevel: 5 } as const;

export class AnswerQuestion {
  constructor(
    private readonly deps: {
      chunks: ChunkRepository;
      graph: GraphRepository;
      communities: CommunityRepository;
      embedder: Embedder;
      generator: AnswerGenerator;
      clock: Clock;
      logger: Logger;
    },
    private readonly settings: AnswerQuestionSettings,
  ) {}

  async execute(input: AnswerQuestionInput, options: AnswerQuestionOptions = {}): Promise<QueryResult> {
    const { onEvent, signal } = options;
    const question = input.question.trim();
    if (question.length < QUESTION_LIMITS.min || question.length > QUESTION_LIMITS.max) {
      throw new ValidationError(
        `La pregunta debe tener entre ${QUESTION_LIMITS.min} y ${QUESTION_LIMITS.max} caracteres.`,
      );
    }
    const maxHops = input.maxHops ?? this.settings.defaultMaxHops;
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > QUESTION_LIMITS.maxHops) {
      throw new ValidationError(`maxHops debe estar entre 1 y ${QUESTION_LIMITS.maxHops}.`);
    }
    const level = input.communityLevel;
    if (
      level !== undefined &&
      (!Number.isInteger(level) || level < 0 || level > QUESTION_LIMITS.maxCommunityLevel)
    ) {
      throw new ValidationError(`communityLevel debe estar entre 0 y ${QUESTION_LIMITS.maxCommunityLevel}.`);
    }
    let mode: QueryMode = input.mode ?? 'graph';
    let note: string | null = null;

    const t0 = this.deps.clock.now().getTime();
    const [embedding] = await this.deps.embedder.embed([question], 'query');
    if (!embedding) throw new Error('El embedder no devolvió vector para la pregunta.');
    const chunks = await this.hybridChunks(question, embedding);

    let subgraph: Subgraph = EMPTY_SUBGRAPH;
    let seeds: Entity[] = [];
    let communities: Community[] = [];

    if (mode === 'global') {
      const limit = this.settings.communitiesInContext;
      communities = await this.deps.communities.searchByVector(
        embedding,
        limit,
        level === undefined ? {} : { level },
      );
      if (communities.length === 0 && level !== undefined) {
        communities = await this.deps.communities.searchByVector(embedding, limit);
        if (communities.length) note = `No hay comunidades de nivel ${level}; se usaron todos los niveles.`;
      }
      if (communities.length === 0) {
        mode = 'graph';
        note = 'No hay comunidades construidas; se usó la búsqueda local en el grafo.';
      } else {
        const members = [...new Set(communities.flatMap((c) => c.entityIds))];
        const among = await this.deps.graph.relationsAmong(members, this.settings.relationCandidates);
        subgraph = this.prioritize(among, chunks);
      }
    }
    if (mode === 'graph') {
      seeds = await this.seedEntities(embedding, chunks);
      const expanded = await this.deps.graph.expand(
        seeds.map((s) => s.id),
        maxHops,
        this.settings.relationCandidates,
      );
      subgraph = this.prioritize(expanded, chunks);
    }

    const passages =
      mode === 'hybrid' ? chunks : chunks.slice(0, Math.ceil(this.settings.chunksInContext / 2));
    const context = this.contextFrom(subgraph, passages, communities);
    const retrievalMs = this.deps.clock.now().getTime() - t0;
    onEvent?.({
      type: 'context',
      mode,
      note,
      subgraph,
      seeds: seeds.map((e) => e.id),
      contextSize: sizeOf(context),
      retrievalMs,
    });

    if (context.items.length === 0) {
      const answer = 'No encontré información en los documentos ingeridos para responder a esta pregunta.';
      onEvent?.({ type: 'delta', text: answer });
      return this.result(question, mode, note, {
        answer,
        insufficientContext: true,
        cited: [],
        invalid: [],
        subgraph,
        seeds,
        context,
        retrievalMs,
        generationMs: 0,
      });
    }

    const t1 = this.deps.clock.now().getTime();
    const generated = await this.deps.generator.answer(question, context, {
      ...(onEvent
        ? {
            onDelta: (text: string) => {
              onEvent({ type: 'delta', text });
            },
          }
        : {}),
      ...(signal ? { signal } : {}),
    });
    const generationMs = this.deps.clock.now().getTime() - t1;
    const resolved = resolveCitations(generated.answer, context);
    if (resolved.invalidMarkers.length) {
      this.deps.logger.warn('El modelo citó etiquetas inexistentes; se eliminaron', {
        invalid: resolved.invalidMarkers,
      });
    }

    return this.result(question, mode, note, {
      answer: resolved.answer,
      insufficientContext: generated.insufficientContext,
      cited: resolved.cited,
      invalid: resolved.invalidMarkers,
      subgraph,
      seeds,
      context,
      retrievalMs,
      generationMs,
    });
  }

  private async hybridChunks(question: string, embedding: readonly number[]): Promise<ScoredChunk[]> {
    const { chunkCandidates, chunksInContext } = this.settings;
    const terms = searchTerms(question);
    const [byVector, byText] = await Promise.all([
      this.deps.chunks.searchByVector(embedding, chunkCandidates),
      terms.length ? this.deps.chunks.searchByTerms(terms, chunkCandidates) : Promise.resolve([]),
    ]);
    return reciprocalRankFusion([byVector, byText], { limit: chunksInContext });
  }

  /** Semillas = entidades semánticamente cercanas ∪ entidades mencionadas en los mejores fragmentos. */
  private async seedEntities(
    embedding: readonly number[],
    chunks: readonly ScoredChunk[],
  ): Promise<Entity[]> {
    const n = this.settings.seedEntities;
    const [similar, mentioned] = await Promise.all([
      this.deps.graph.searchEntitiesByVector(embedding, n),
      this.deps.graph.entitiesMentionedIn(chunks.slice(0, 3).map((c) => c.id)),
    ]);
    const seeds = new Map<string, Entity>();
    for (const e of [...similar, ...mentioned]) if (!seeds.has(e.id)) seeds.set(e.id, e);
    return [...seeds.values()].slice(0, n * 2);
  }

  private prioritize(subgraph: Subgraph, chunks: readonly ScoredChunk[]): Subgraph {
    const ranked = rankRelations(
      subgraph,
      new Set(chunks.map((c) => c.id)),
      this.settings.relationsInContext,
    );
    return restrictSubgraph(subgraph, ranked);
  }

  private contextFrom(
    subgraph: Subgraph,
    chunks: readonly ScoredChunk[],
    communities: readonly Community[],
  ): AnswerContext {
    const entities = new Map<string, Entity>(subgraph.entities.map((e) => [e.id, e]));
    const relations = subgraph.relations.flatMap((relation) => {
      const source = entities.get(relation.sourceId);
      const target = entities.get(relation.targetId);
      return source && target ? [{ relation, source, target }] : [];
    });
    return buildAnswerContext({ relations, chunks, communities });
  }

  private result(
    question: string,
    mode: QueryMode,
    note: string | null,
    r: {
      answer: string;
      insufficientContext: boolean;
      cited: readonly ContextItem[];
      invalid: readonly string[];
      subgraph: Subgraph;
      seeds: readonly Entity[];
      context: AnswerContext;
      retrievalMs: number;
      generationMs: number;
    },
  ): QueryResult {
    const contextSize = sizeOf(r.context);
    this.deps.logger.info('Pregunta respondida', {
      mode,
      cited: r.cited.length,
      relations: contextSize.relations,
      chunks: contextSize.chunks,
      retrievalMs: r.retrievalMs,
      generationMs: r.generationMs,
    });
    return {
      question,
      mode,
      answer: r.answer,
      insufficientContext: r.insufficientContext,
      citations: r.cited,
      invalidCitations: r.invalid,
      subgraph: r.subgraph,
      seeds: r.seeds.map((s) => s.id),
      contextSize,
      timings: { retrievalMs: r.retrievalMs, generationMs: r.generationMs },
      note,
    };
  }
}

function sizeOf(context: AnswerContext): QueryResult['contextSize'] {
  const count = (kind: ContextItem['kind']): number => context.items.filter((i) => i.kind === kind).length;
  return { relations: count('relation'), chunks: count('chunk'), communities: count('community') };
}
