import { type Relation, type RelationWithEvidence, type Subgraph } from '../graph/graph.js';

export interface ScoredChunk {
  readonly id: string;
  readonly documentId: string;
  readonly documentTitle: string;
  readonly ordinal: number;
  readonly text: string;
  readonly score: number;
}

/**
 * Reciprocal Rank Fusion (Cormack et al., 2009). Combina rankings heterogéneos (similitud
 * coseno vs. ts_rank) sin normalizar sus escalas: solo importa la posición. k=60 es el valor
 * estándar que amortigua el peso de la primera posición.
 */
export function reciprocalRankFusion(
  rankings: readonly (readonly ScoredChunk[])[],
  options: { k?: number; limit: number },
): ScoredChunk[] {
  const k = options.k ?? 60;
  const fused = new Map<string, { chunk: ScoredChunk; score: number }>();
  for (const ranking of rankings) {
    ranking.forEach((chunk, index) => {
      const entry = fused.get(chunk.id) ?? { chunk, score: 0 };
      entry.score += 1 / (k + index + 1);
      fused.set(chunk.id, entry);
    });
  }
  return [...fused.values()]
    .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id))
    .slice(0, options.limit)
    .map(({ chunk, score }) => ({ ...chunk, score }));
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Prioriza las relaciones del subgrafo para el contexto del LLM. Puntúa:
 *  - cercanía a las semillas (una relación a 0 saltos vale más que una a 2),
 *  - evidencia en fragmentos que la búsqueda híbrida ya consideró relevantes,
 *  - peso (nº de fragmentos independientes que la respaldan).
 * Devuelve como mucho `limit` relaciones, manteniendo el orden por puntuación.
 */
export function rankRelations(
  subgraph: Subgraph,
  relevantChunkIds: ReadonlySet<string>,
  limit: number,
): RelationWithEvidence[] {
  const depth = new Map(subgraph.entities.map((e) => [e.id, e.depth]));
  const score = (r: RelationWithEvidence): number => {
    const hops = Math.min(depth.get(r.sourceId) ?? 9, depth.get(r.targetId) ?? 9);
    const proximity = 1 / (1 + hops);
    const inRelevantChunk = r.evidence.some((e) => relevantChunkIds.has(e.chunkId)) ? 0.5 : 0;
    const support = Math.log1p(r.weight) * 0.25;
    return proximity + inRelevantChunk + support;
  };
  return [...subgraph.relations]
    .map((r) => ({ r, s: score(r) }))
    .sort((a, b) => b.s - a.s || a.r.id.localeCompare(b.r.id))
    .slice(0, limit)
    .map(({ r }) => r);
}

/** Recorta un subgrafo a las relaciones elegidas y a las entidades que tocan. */
export function restrictSubgraph(subgraph: Subgraph, relations: readonly Relation[]): Subgraph {
  const keep = new Set(relations.map((r) => r.id));
  const kept = subgraph.relations.filter((r) => keep.has(r.id));
  const touched = new Set(kept.flatMap((r) => [r.sourceId, r.targetId]));
  return { entities: subgraph.entities.filter((e) => touched.has(e.id)), relations: kept };
}
