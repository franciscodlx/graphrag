import { type Community, type Entity, type RelationWithEvidence } from '../graph/graph.js';
import { type ScoredChunk } from '../retrieval/retrieval.js';

/**
 * Contexto citable que se entrega al LLM. Cada pieza lleva una etiqueta estable:
 *   R# → relación del grafo (con sus citas literales),
 *   C# → fragmento de texto recuperado por la búsqueda híbrida,
 *   K# → resumen de comunidad (búsqueda global).
 */
export type CitationKind = 'relation' | 'chunk' | 'community';

export interface RelationContextItem {
  readonly label: string;
  readonly kind: 'relation';
  readonly relation: RelationWithEvidence;
  readonly source: Entity;
  readonly target: Entity;
}

export interface ChunkContextItem {
  readonly label: string;
  readonly kind: 'chunk';
  readonly chunk: ScoredChunk;
}

export interface CommunityContextItem {
  readonly label: string;
  readonly kind: 'community';
  readonly community: Community;
}

export type ContextItem = RelationContextItem | ChunkContextItem | CommunityContextItem;

export interface AnswerContext {
  readonly items: readonly ContextItem[];
}

const PREFIX: Record<CitationKind, string> = { relation: 'R', chunk: 'C', community: 'K' };

export function buildAnswerContext(input: {
  relations: readonly { relation: RelationWithEvidence; source: Entity; target: Entity }[];
  chunks: readonly ScoredChunk[];
  communities?: readonly Community[];
}): AnswerContext {
  const items: ContextItem[] = [
    ...input.relations.map((r, i): RelationContextItem => ({
      label: `${PREFIX.relation}${i + 1}`,
      kind: 'relation',
      ...r,
    })),
    ...(input.communities ?? []).map((community, i): CommunityContextItem => ({
      label: `${PREFIX.community}${i + 1}`,
      kind: 'community',
      community,
    })),
    ...input.chunks.map((chunk, i): ChunkContextItem => ({
      label: `${PREFIX.chunk}${i + 1}`,
      kind: 'chunk',
      chunk,
    })),
  ];
  return { items };
}

/** Serialización determinista del contexto para el prompt (mismo contexto ⇒ mismos bytes). */
export function renderContext(context: AnswerContext): string {
  const sections: string[] = [];
  const relations = context.items.filter((i) => i.kind === 'relation');
  const communities = context.items.filter((i) => i.kind === 'community');
  const chunks = context.items.filter((i) => i.kind === 'chunk');

  if (relations.length) {
    sections.push(
      '<graph_relations>\n' +
        relations
          .map((r) => {
            const quotes = r.relation.evidence
              .slice(0, 3)
              .map((e) => `    - "${e.quote}" (documento: ${e.documentTitle})`)
              .join('\n');
            return (
              `[${r.label}] ${r.source.name} (${r.source.type}) -[${r.relation.type}]-> ` +
              `${r.target.name} (${r.target.type})\n    ${r.relation.description}\n${quotes}`
            );
          })
          .join('\n') +
        '\n</graph_relations>',
    );
  }
  if (communities.length) {
    sections.push(
      '<community_reports>\n' +
        communities
          .map(
            (c) => `[${c.label}] ${c.community.title} (nivel ${c.community.level})\n${c.community.summary}`,
          )
          .join('\n\n') +
        '\n</community_reports>',
    );
  }
  if (chunks.length) {
    sections.push(
      '<text_passages>\n' +
        chunks
          .map((c) => `[${c.label}] (documento: ${c.chunk.documentTitle})\n${c.chunk.text}`)
          .join('\n\n') +
        '\n</text_passages>',
    );
  }
  return sections.join('\n\n');
}

const MARKER = /\[((?:[RCK]\d+)(?:\s*,\s*[RCK]\d+)*)\]/g;

export interface ResolvedAnswer {
  /** Respuesta sin marcadores inválidos. */
  readonly answer: string;
  /** Piezas de contexto citadas, en orden de primera aparición. */
  readonly cited: readonly ContextItem[];
  /** Marcadores que el modelo inventó (no existen en el contexto): se eliminan y se reportan. */
  readonly invalidMarkers: readonly string[];
}

/**
 * Valida las citas de la respuesta contra el contexto entregado. Acepta `[R1]` y `[R1, C2]`.
 * Una cita a una etiqueta inexistente nunca llega al usuario.
 */
export function resolveCitations(answer: string, context: AnswerContext): ResolvedAnswer {
  const byLabel = new Map(context.items.map((i) => [i.label, i]));
  const cited = new Map<string, ContextItem>();
  const invalid = new Set<string>();

  const cleaned = answer.replace(MARKER, (_match, group: string) => {
    const labels = group.split(',').map((l) => l.trim());
    const valid = labels.filter((l) => {
      const item = byLabel.get(l);
      if (!item) invalid.add(l);
      else if (!cited.has(l)) cited.set(l, item);
      return item !== undefined;
    });
    return valid.length ? `[${valid.join(', ')}]` : '';
  });

  return {
    answer: cleaned.replace(/[ \t]+([.,;:])/g, '$1').replace(/[ \t]{2,}/g, ' '),
    cited: [...cited.values()],
    invalidMarkers: [...invalid],
  };
}
