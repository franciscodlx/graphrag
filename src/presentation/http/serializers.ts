import { type QueryEvent, type QueryResult } from '../../application/query/answer-question.js';
import { type ContextItem } from '../../domain/answering/context.js';
import { type Subgraph } from '../../domain/graph/graph.js';

/** Contratos JSON públicos. Desacoplan la API de la forma interna del dominio. */

export interface SubgraphResponse {
  nodes: { id: string; name: string; type: string; description: string; depth: number }[];
  edges: {
    id: string;
    source: string;
    target: string;
    type: string;
    description: string;
    weight: number;
    evidence: {
      quote: string;
      similarity: number;
      documentId: string;
      documentTitle: string;
      chunkId: string;
    }[];
  }[];
}

export function toSubgraphResponse(subgraph: Subgraph): SubgraphResponse {
  return {
    nodes: subgraph.entities.map((e) => ({
      id: e.id,
      name: e.name,
      type: e.type,
      description: e.description,
      depth: e.depth,
    })),
    edges: subgraph.relations.map((r) => ({
      id: r.id,
      source: r.sourceId,
      target: r.targetId,
      type: r.type,
      description: r.description,
      weight: r.weight,
      evidence: r.evidence.map((e) => ({
        quote: e.quote,
        similarity: e.similarity,
        documentId: e.documentId,
        documentTitle: e.documentTitle,
        chunkId: e.chunkId,
      })),
    })),
  };
}

function toCitation(item: ContextItem): Record<string, unknown> {
  switch (item.kind) {
    case 'relation':
      return {
        label: item.label,
        kind: item.kind,
        relationId: item.relation.id,
        statement: `${item.source.name} -[${item.relation.type}]-> ${item.target.name}`,
        description: item.relation.description,
        evidence: item.relation.evidence.map((e) => ({
          quote: e.quote,
          similarity: e.similarity,
          documentId: e.documentId,
          documentTitle: e.documentTitle,
        })),
      };
    case 'chunk':
      return {
        label: item.label,
        kind: item.kind,
        chunkId: item.chunk.id,
        documentId: item.chunk.documentId,
        documentTitle: item.chunk.documentTitle,
        text: item.chunk.text,
      };
    case 'community':
      return {
        label: item.label,
        kind: item.kind,
        communityId: item.community.id,
        title: item.community.title,
        summary: item.community.summary,
      };
  }
}

export function toQueryResponse(result: QueryResult): Record<string, unknown> {
  return {
    question: result.question,
    mode: result.mode,
    answer: result.answer,
    insufficientContext: result.insufficientContext,
    citations: result.citations.map(toCitation),
    invalidCitations: result.invalidCitations,
    subgraph: toSubgraphResponse(result.subgraph),
    seeds: result.seeds,
    contextSize: result.contextSize,
    timings: result.timings,
    note: result.note,
  };
}

/** Evento `context` del streaming: lo necesario para pintar el subgrafo antes de la respuesta. */
export function toContextEvent(event: Extract<QueryEvent, { type: 'context' }>): Record<string, unknown> {
  return {
    mode: event.mode,
    note: event.note,
    subgraph: toSubgraphResponse(event.subgraph),
    seeds: event.seeds,
    contextSize: event.contextSize,
    retrievalMs: event.retrievalMs,
  };
}
