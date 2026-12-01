import {
  type ChunkRepository,
  type CommunityRepository,
  type DocumentRepository,
  type DocumentSummary,
  type GraphRepository,
  type GraphStats,
  type NewChunk,
  type NewEntity,
} from '../../../application/ports/repositories.js';
import {
  type Document,
  type DocumentStatus,
  type IngestionStats,
} from '../../../domain/documents/document.js';
import {
  type Community,
  type Entity,
  type Evidence,
  type Relation,
  type RelationWithEvidence,
  type Subgraph,
} from '../../../domain/graph/graph.js';
import { cosineSimilarity, type ScoredChunk } from '../../../domain/retrieval/retrieval.js';
import { normalizeForMatch } from '../../../domain/text/normalize.js';

interface StoredEntity extends NewEntity {
  aliasKeys: string[];
  aliases: string[];
}
interface StoredEvidence {
  relationId: string;
  chunkId: string;
  quote: string;
  similarity: number;
}

/**
 * Implementación en memoria de todos los repositorios. Misma semántica que Postgres (incluidos
 * los borrados en cascada) con búsquedas por fuerza bruta. Para tests y para probar sin BD.
 */
export class MemoryStore {
  readonly documentsById = new Map<string, Document>();
  readonly chunksById = new Map<string, NewChunk>();
  readonly entitiesById = new Map<string, StoredEntity>();
  readonly relationsById = new Map<string, Relation>();
  readonly evidence: StoredEvidence[] = [];
  readonly mentions = new Map<string, Set<string>>(); // entityId → chunkIds
  communities: (Community & { embedding: readonly number[] })[] = [];

  readonly documents: DocumentRepository = {
    insert: (doc) => {
      this.documentsById.set(doc.id, doc);
      return Promise.resolve();
    },
    findById: (id) => Promise.resolve(this.documentsById.get(id) ?? null),
    findByContentHash: (hash) =>
      Promise.resolve([...this.documentsById.values()].find((d) => d.contentHash === hash) ?? null),
    findBySource: (source) =>
      Promise.resolve([...this.documentsById.values()].find((d) => d.source === source) ?? null),
    list: () =>
      Promise.resolve(
        [...this.documentsById.values()]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map(({ content: _c, contentHash: _h, ...summary }): DocumentSummary => summary),
      ),
    listUnfinished: () =>
      Promise.resolve(
        [...this.documentsById.values()]
          .filter((d) => d.status === 'pending' || d.status === 'processing')
          .map((d) => d.id),
      ),
    updateStatus: (
      id: string,
      status: DocumentStatus,
      details: { error?: string | null; stats?: IngestionStats | null; at: Date },
    ) => {
      const doc = this.documentsById.get(id);
      if (doc) {
        this.documentsById.set(id, {
          ...doc,
          status,
          error: details.error === undefined ? doc.error : details.error,
          stats: details.stats === undefined ? doc.stats : details.stats,
          updatedAt: details.at,
        });
      }
      return Promise.resolve();
    },
    delete: (id) => {
      const existed = this.documentsById.delete(id);
      this.deleteChunksOf(id);
      return Promise.resolve(existed);
    },
  };

  readonly chunks: ChunkRepository = {
    insertMany: (chunks) => {
      for (const c of chunks) this.chunksById.set(c.id, c);
      return Promise.resolve();
    },
    deleteByDocument: (documentId) => {
      this.deleteChunksOf(documentId);
      return Promise.resolve();
    },
    searchByVector: (embedding, limit) =>
      Promise.resolve(
        [...this.chunksById.values()]
          .map((c) => this.scored(c, cosineSimilarity(embedding, c.embedding)))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit),
      ),
    searchByTerms: (terms, limit) =>
      Promise.resolve(
        [...this.chunksById.values()]
          .map((c) => {
            const text = normalizeForMatch(c.text);
            const hits = terms.filter((t) => text.includes(t)).length;
            return this.scored(c, hits / Math.max(terms.length, 1));
          })
          .filter((c) => c.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit),
      ),
    findByIds: (ids) =>
      Promise.resolve(
        ids.flatMap((id) => {
          const chunk = this.chunksById.get(id);
          return chunk ? [this.scored(chunk, 0)] : [];
        }),
      ),
    count: () => Promise.resolve(this.chunksById.size),
  };

  readonly graph: GraphRepository = {
    findEntityByKey: (key) =>
      Promise.resolve(
        this.publicEntity(
          [...this.entitiesById.values()].find((e) => e.key === key || e.aliasKeys.includes(key)),
        ),
      ),
    findSimilarEntity: (embedding, type, minSimilarity) => {
      let best: (Entity & { similarity: number }) | null = null;
      for (const e of this.entitiesById.values()) {
        if (e.type !== type) continue;
        const similarity = cosineSimilarity(embedding, e.embedding);
        if (similarity >= minSimilarity && (!best || similarity > best.similarity)) {
          best = { ...this.view(e), similarity };
        }
      }
      return Promise.resolve(best);
    },
    insertEntity: (entity) => {
      const existing = [...this.entitiesById.values()].find((e) => e.key === entity.key);
      if (existing) return Promise.resolve(existing.id);
      this.entitiesById.set(entity.id, { ...entity, aliases: [...entity.aliases], aliasKeys: [] });
      return Promise.resolve(entity.id);
    },
    addAlias: (entityId, alias) => {
      const e = this.entitiesById.get(entityId);
      if (e && e.key !== alias.key && !e.aliasKeys.includes(alias.key)) {
        e.aliasKeys.push(alias.key);
        e.aliases.push(alias.name);
      }
      return Promise.resolve();
    },
    addMentions: (entityId, chunkIds) => {
      const set = this.mentions.get(entityId) ?? new Set<string>();
      for (const c of chunkIds) set.add(c);
      this.mentions.set(entityId, set);
      return Promise.resolve();
    },
    upsertRelation: (relation) => {
      const existing = [...this.relationsById.values()].find(
        (r) =>
          r.sourceId === relation.sourceId && r.targetId === relation.targetId && r.type === relation.type,
      );
      if (existing) {
        this.relationsById.set(existing.id, { ...existing, weight: existing.weight + 1 });
        return Promise.resolve(existing.id);
      }
      this.relationsById.set(relation.id, { ...relation, weight: 1 });
      return Promise.resolve(relation.id);
    },
    addEvidence: (ev) => {
      if (!this.evidence.some((e) => e.relationId === ev.relationId && e.chunkId === ev.chunkId)) {
        this.evidence.push({ ...ev });
      }
      return Promise.resolve();
    },
    pruneOrphans: () => Promise.resolve(this.prune()),
    searchEntitiesByVector: (embedding, limit) =>
      Promise.resolve(
        [...this.entitiesById.values()]
          .map((e) => ({ ...this.view(e), similarity: cosineSimilarity(embedding, e.embedding) }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, limit),
      ),
    entitiesMentionedIn: (chunkIds) => {
      const wanted = new Set(chunkIds);
      return Promise.resolve(
        [...this.mentions]
          .filter(([, chunks]) => [...chunks].some((c) => wanted.has(c)))
          .flatMap(([id]) => {
            const e = this.publicEntity(this.entitiesById.get(id));
            return e ? [e] : [];
          }),
      );
    },
    expand: (seedIds, maxHops, relationLimit) => Promise.resolve(this.walk(seedIds, maxHops, relationLimit)),
    snapshot: (entityLimit) => {
      const degree = new Map<string, number>();
      for (const r of this.relationsById.values()) {
        degree.set(r.sourceId, (degree.get(r.sourceId) ?? 0) + 1);
        degree.set(r.targetId, (degree.get(r.targetId) ?? 0) + 1);
      }
      const top = [...degree]
        .sort((a, b) => b[1] - a[1])
        .slice(0, entityLimit)
        .map(([id]) => id);
      return Promise.resolve(this.among(top, Number.MAX_SAFE_INTEGER));
    },
    findEntitiesByIds: (ids) =>
      Promise.resolve(ids.flatMap((id) => this.publicEntity(this.entitiesById.get(id)) ?? [])),
    allEdges: () =>
      Promise.resolve(
        [...this.relationsById.values()].map((r) => ({
          source: r.sourceId,
          target: r.targetId,
          weight: r.weight,
        })),
      ),
    allEntityIds: () => Promise.resolve([...this.entitiesById.keys()]),
    relationsAmong: (entityIds, limit) => Promise.resolve(this.among(entityIds, limit)),
    stats: (): Promise<GraphStats> =>
      Promise.resolve({
        entities: this.entitiesById.size,
        relations: this.relationsById.size,
        evidence: this.evidence.length,
        communities: this.communities.length,
      }),
  };

  readonly communityRepository: CommunityRepository = {
    replaceAll: (communities) => {
      this.communities = [...communities];
      return Promise.resolve();
    },
    searchByVector: (embedding, limit, options = {}) =>
      Promise.resolve(
        this.communities
          .filter((c) => options.level === undefined || c.level === options.level)
          .map(({ embedding: e, ...c }) => ({ ...c, similarity: cosineSimilarity(embedding, e) }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, limit),
      ),
    list: () =>
      Promise.resolve(
        this.communities
          .map(({ embedding: _e, ...c }) => c)
          .sort((a, b) => a.level - b.level || b.rank - a.rank),
      ),
  };

  private walk(seedIds: readonly string[], maxHops: number, relationLimit: number): Subgraph {
    const depth = new Map<string, number>();
    let frontier = seedIds.filter((id) => this.entitiesById.has(id));
    frontier.forEach((id) => depth.set(id, 0));
    for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
      const next: string[] = [];
      for (const r of this.relationsById.values()) {
        for (const [from, to] of [
          [r.sourceId, r.targetId],
          [r.targetId, r.sourceId],
        ] as const) {
          if (frontier.includes(from) && !depth.has(to)) {
            depth.set(to, hop);
            next.push(to);
          }
        }
      }
      frontier = next;
    }
    return this.among([...depth.keys()], relationLimit, depth);
  }

  private among(entityIds: readonly string[], limit: number, depth?: ReadonlyMap<string, number>): Subgraph {
    const set = new Set(entityIds);
    const relations: RelationWithEvidence[] = [...this.relationsById.values()]
      .filter((r) => set.has(r.sourceId) && set.has(r.targetId))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit)
      .map((r) => ({ ...r, evidence: this.evidenceOf(r.id) }));
    const entities = entityIds.flatMap((id) => {
      const e = this.publicEntity(this.entitiesById.get(id));
      return e ? [{ ...e, depth: depth?.get(id) ?? 0 }] : [];
    });
    return { entities, relations };
  }

  private evidenceOf(relationId: string): Evidence[] {
    return this.evidence
      .filter((e) => e.relationId === relationId)
      .flatMap((e) => {
        const chunk = this.chunksById.get(e.chunkId);
        const doc = chunk ? this.documentsById.get(chunk.documentId) : undefined;
        return chunk && doc ? [{ ...e, documentId: doc.id, documentTitle: doc.title }] : [];
      });
  }

  private deleteChunksOf(documentId: string): void {
    const removed = new Set<string>();
    for (const [id, c] of this.chunksById) {
      if (c.documentId === documentId) {
        this.chunksById.delete(id);
        removed.add(id);
      }
    }
    const kept = this.evidence.filter((e) => !removed.has(e.chunkId));
    this.evidence.splice(0, this.evidence.length, ...kept);
    for (const chunks of this.mentions.values()) for (const id of removed) chunks.delete(id);
  }

  private prune(): { relations: number; entities: number } {
    let relations = 0;
    for (const [id, r] of this.relationsById) {
      const support = this.evidence.filter((e) => e.relationId === id).length;
      if (support === 0) {
        this.relationsById.delete(id);
        relations++;
      } else if (support !== r.weight) {
        this.relationsById.set(id, { ...r, weight: support });
      }
    }
    let entities = 0;
    for (const id of [...this.entitiesById.keys()]) {
      if ((this.mentions.get(id)?.size ?? 0) === 0) {
        this.entitiesById.delete(id);
        this.mentions.delete(id);
        for (const [rid, r] of this.relationsById) {
          if (r.sourceId === id || r.targetId === id) this.relationsById.delete(rid);
        }
        entities++;
      }
    }
    return { relations, entities };
  }

  private scored(c: NewChunk, score: number): ScoredChunk {
    return {
      id: c.id,
      documentId: c.documentId,
      documentTitle: this.documentsById.get(c.documentId)?.title ?? '',
      ordinal: c.ordinal,
      text: c.text,
      score,
    };
  }

  private publicEntity(e: StoredEntity | undefined): Entity | null {
    return e ? this.view(e) : null;
  }

  private view(e: StoredEntity): Entity {
    return {
      id: e.id,
      key: e.key,
      name: e.name,
      type: e.type,
      description: e.description,
      aliases: [...e.aliases],
    };
  }
}
