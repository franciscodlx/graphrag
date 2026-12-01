import {
  type ChunkRepository,
  type CommunityRepository,
  type DocumentRepository,
  type DocumentSummary,
  type GraphRepository,
  type GraphStats,
  type NewChunk,
  type StoredChunkState,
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
import { type ScoredChunk } from '../../../domain/retrieval/retrieval.js';
import { normalizeForMatch } from '../../../domain/text/normalize.js';
import { type Pool, toVector, withTransaction } from './database.js';

/** Para INSERT … RETURNING id: si no vuelve fila es un error de programación, no un caso de negocio. */
function firstId(rows: readonly { id: string }[]): string {
  const id = rows[0]?.id;
  if (!id) throw new Error('La consulta no devolvió id.');
  return id;
}

// --- Documentos -------------------------------------------------------------------

interface DocumentRow {
  id: string;
  title: string;
  source: string | null;
  content: string;
  content_hash: string;
  status: DocumentStatus;
  error: string | null;
  stats: IngestionStats | null;
  created_at: Date;
  updated_at: Date;
}

const toDocument = (r: DocumentRow): Document => ({
  id: r.id,
  title: r.title,
  source: r.source,
  content: r.content,
  contentHash: r.content_hash,
  status: r.status,
  error: r.error,
  stats: r.stats,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class PostgresDocumentRepository implements DocumentRepository {
  constructor(private readonly pool: Pool) {}

  async insert(d: Document): Promise<void> {
    await this.pool.query(
      `INSERT INTO documents (id, title, source, content, content_hash, status, error, stats, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        d.id,
        d.title,
        d.source,
        d.content,
        d.contentHash,
        d.status,
        d.error,
        d.stats,
        d.createdAt,
        d.updatedAt,
      ],
    );
  }

  async findById(id: string): Promise<Document | null> {
    const { rows } = await this.pool.query<DocumentRow>('SELECT * FROM documents WHERE id = $1', [id]);
    return rows[0] ? toDocument(rows[0]) : null;
  }

  async findByContentHash(hash: string): Promise<Document | null> {
    const { rows } = await this.pool.query<DocumentRow>('SELECT * FROM documents WHERE content_hash = $1', [
      hash,
    ]);
    return rows[0] ? toDocument(rows[0]) : null;
  }

  async findBySource(source: string): Promise<Document | null> {
    const { rows } = await this.pool.query<DocumentRow>('SELECT * FROM documents WHERE source = $1', [
      source,
    ]);
    return rows[0] ? toDocument(rows[0]) : null;
  }

  async list(): Promise<DocumentSummary[]> {
    const { rows } = await this.pool.query<Omit<DocumentRow, 'content' | 'content_hash'>>(
      `SELECT id, title, source, status, error, stats, created_at, updated_at
         FROM documents ORDER BY created_at DESC`,
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      source: r.source,
      status: r.status,
      error: r.error,
      stats: r.stats,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async listUnfinished(): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM documents WHERE status IN ('pending', 'processing') ORDER BY created_at",
    );
    return rows.map((r) => r.id);
  }

  async updateStatus(
    id: string,
    status: DocumentStatus,
    details: { error?: string | null; stats?: IngestionStats | null; at: Date },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE documents SET status = $2, updated_at = $3,
              error = CASE WHEN $4 THEN $5 ELSE error END,
              stats = CASE WHEN $6 THEN $7::jsonb ELSE stats END
        WHERE id = $1`,
      [
        id,
        status,
        details.at,
        details.error !== undefined,
        details.error ?? null,
        details.stats !== undefined,
        details.stats ? JSON.stringify(details.stats) : null,
      ],
    );
  }

  async replaceContent(
    id: string,
    next: { title: string; content: string; contentHash: string; at: Date },
  ): Promise<boolean> {
    // Condicional en la misma sentencia: no hay carrera con un worker que acaba de empezar.
    const { rowCount } = await this.pool.query(
      `UPDATE documents SET title = $2, content = $3, content_hash = $4, status = 'pending', error = NULL,
              updated_at = $5
        WHERE id = $1 AND status <> 'processing'`,
      [id, next.title, next.content, next.contentHash, next.at],
    );
    return (rowCount ?? 0) > 0;
  }

  async delete(id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('DELETE FROM documents WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }
}

// --- Fragmentos -------------------------------------------------------------------

interface ChunkRow {
  id: string;
  document_id: string;
  document_title: string;
  ordinal: number;
  content: string;
  score: number;
}

const CHUNK_COLUMNS = 'c.id, c.document_id, d.title AS document_title, c.ordinal, c.content';

const toScoredChunk = (r: ChunkRow): ScoredChunk => ({
  id: r.id,
  documentId: r.document_id,
  documentTitle: r.document_title,
  ordinal: r.ordinal,
  text: r.content,
  score: r.score,
});

export class PostgresChunkRepository implements ChunkRepository {
  constructor(private readonly pool: Pool) {}

  async insertMany(chunks: readonly NewChunk[]): Promise<void> {
    if (!chunks.length) return;
    await withTransaction(this.pool, async (client) => {
      for (const c of chunks) {
        await client.query(
          `INSERT INTO chunks (id, document_id, ordinal, content, search_text, start_char, end_char, embedding,
                               text_hash, embedding_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, $9, $10)`,
          [
            c.id,
            c.documentId,
            c.ordinal,
            c.text,
            normalizeForMatch(c.text),
            c.start,
            c.end,
            toVector(c.embedding),
            c.textHash,
            c.embeddingHash,
          ],
        );
      }
    });
  }

  async deleteByDocument(documentId: string): Promise<void> {
    await this.pool.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
  }

  async listStates(documentId: string): Promise<StoredChunkState[]> {
    const { rows } = await this.pool.query<{
      id: string;
      ordinal: number;
      text_hash: string;
      embedding_hash: string;
      extracted_at: Date | null;
      extraction_version: string | null;
    }>(
      `SELECT id, ordinal, text_hash, embedding_hash, extracted_at, extraction_version
         FROM chunks WHERE document_id = $1 ORDER BY ordinal`,
      [documentId],
    );
    return rows.map((r) => ({
      id: r.id,
      ordinal: r.ordinal,
      textHash: r.text_hash,
      embeddingHash: r.embedding_hash,
      extractedAt: r.extracted_at,
      extractionVersion: r.extraction_version,
    }));
  }

  async deleteMany(ids: readonly string[]): Promise<void> {
    if (ids.length) await this.pool.query('DELETE FROM chunks WHERE id = ANY($1::uuid[])', [ids]);
  }

  async updatePositions(
    positions: readonly { id: string; ordinal: number; start: number; end: number }[],
  ): Promise<void> {
    if (!positions.length) return;
    await withTransaction(this.pool, async (client) => {
      // Dos fases: (document_id, ordinal) es único y los ordinales se intercambian entre sí.
      await client.query('UPDATE chunks SET ordinal = -1 - ordinal WHERE id = ANY($1::uuid[])', [
        positions.map((p) => p.id),
      ]);
      for (const p of positions) {
        await client.query('UPDATE chunks SET ordinal = $2, start_char = $3, end_char = $4 WHERE id = $1', [
          p.id,
          p.ordinal,
          p.start,
          p.end,
        ]);
      }
    });
  }

  async updateEmbedding(id: string, embedding: readonly number[], embeddingHash: string): Promise<void> {
    await this.pool.query('UPDATE chunks SET embedding = $2::vector, embedding_hash = $3 WHERE id = $1', [
      id,
      toVector(embedding),
      embeddingHash,
    ]);
  }

  async markExtracted(id: string, version: string, at: Date): Promise<void> {
    await this.pool.query('UPDATE chunks SET extracted_at = $3, extraction_version = $2 WHERE id = $1', [
      id,
      version,
      at,
    ]);
  }

  async searchByVector(embedding: readonly number[], limit: number): Promise<ScoredChunk[]> {
    const { rows } = await this.pool.query<ChunkRow>(
      `SELECT ${CHUNK_COLUMNS}, 1 - (c.embedding <=> $1::vector) AS score
         FROM chunks c JOIN documents d ON d.id = c.document_id
        ORDER BY c.embedding <=> $1::vector
        LIMIT $2`,
      [toVector(embedding), limit],
    );
    return rows.map(toScoredChunk);
  }

  async searchByTerms(terms: readonly string[], limit: number): Promise<ScoredChunk[]> {
    // Los términos llegan normalizados; aun así se filtran a [a-z0-9] para construir un tsquery seguro.
    const safe = terms.map((t) => t.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
    if (!safe.length) return [];
    const { rows } = await this.pool.query<ChunkRow>(
      `SELECT ${CHUNK_COLUMNS}, ts_rank_cd(c.tsv, q) AS score
         FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', $1) q
        WHERE c.tsv @@ q
        ORDER BY score DESC
        LIMIT $2`,
      [safe.join(' | '), limit],
    );
    return rows.map(toScoredChunk);
  }

  async findByIds(ids: readonly string[]): Promise<ScoredChunk[]> {
    const { rows } = await this.pool.query<ChunkRow>(
      `SELECT ${CHUNK_COLUMNS}, 0 AS score FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.id = ANY($1::uuid[])`,
      [ids],
    );
    return rows.map(toScoredChunk);
  }

  async count(): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM chunks');
    return Number(rows[0]?.n ?? 0);
  }
}

// --- Grafo ------------------------------------------------------------------------

interface EntityRow {
  id: string;
  key: string;
  name: string;
  type: string;
  description: string;
  aliases: string[];
  similarity?: number;
}

const ENTITY_COLUMNS = 'e.id, e.key, e.name, e.type, e.description, e.aliases';

const toEntity = (r: EntityRow): Entity => ({
  id: r.id,
  key: r.key,
  name: r.name,
  type: r.type,
  description: r.description,
  aliases: r.aliases,
});

interface RelationRow {
  id: string;
  source_id: string;
  target_id: string;
  type: string;
  description: string;
  weight: number;
}

const toRelation = (r: RelationRow): Relation => ({
  id: r.id,
  sourceId: r.source_id,
  targetId: r.target_id,
  type: r.type,
  description: r.description,
  weight: r.weight,
});

export class PostgresGraphRepository implements GraphRepository {
  constructor(private readonly pool: Pool) {}

  async findEntityByKey(key: string): Promise<Entity | null> {
    const { rows } = await this.pool.query<EntityRow>(
      `SELECT ${ENTITY_COLUMNS} FROM entities e WHERE e.key = $1 OR $1 = ANY(e.alias_keys) LIMIT 1`,
      [key],
    );
    return rows[0] ? toEntity(rows[0]) : null;
  }

  async findSimilarEntity(
    embedding: readonly number[],
    type: string,
    minSimilarity: number,
  ): Promise<(Entity & { similarity: number }) | null> {
    const { rows } = await this.pool.query<EntityRow>(
      `SELECT ${ENTITY_COLUMNS}, 1 - (e.embedding <=> $1::vector) AS similarity
         FROM entities e WHERE e.type = $2
        ORDER BY e.embedding <=> $1::vector LIMIT 1`,
      [toVector(embedding), type],
    );
    const row = rows[0];
    if (!row || Number(row.similarity) < minSimilarity) return null;
    return { ...toEntity(row), similarity: Number(row.similarity) };
  }

  async insertEntity(e: NewEntity): Promise<string> {
    // Dos ingestas concurrentes pueden crear la misma clave: la segunda recibe el id de la primera.
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO entities (id, key, name, type, description, aliases, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
       ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
       RETURNING id`,
      [e.id, e.key, e.name, e.type, e.description, e.aliases, toVector(e.embedding)],
    );
    return firstId(rows);
  }

  async addAlias(entityId: string, alias: { name: string; key: string }): Promise<void> {
    await this.pool.query(
      `UPDATE entities SET aliases = array_append(aliases, $2), alias_keys = array_append(alias_keys, $3)
        WHERE id = $1 AND key <> $3 AND NOT ($3 = ANY(alias_keys))`,
      [entityId, alias.name, alias.key],
    );
  }

  async addMentions(entityId: string, chunkIds: readonly string[]): Promise<void> {
    await this.pool.query(
      `INSERT INTO entity_mentions (entity_id, chunk_id)
       SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
      [entityId, chunkIds],
    );
  }

  async upsertRelation(r: Omit<Relation, 'weight'>): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO relations (id, source_id, target_id, type, description)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (source_id, target_id, type) DO UPDATE SET weight = relations.weight + 1
       RETURNING id`,
      [r.id, r.sourceId, r.targetId, r.type, r.description],
    );
    return firstId(rows);
  }

  async addEvidence(ev: {
    relationId: string;
    chunkId: string;
    quote: string;
    similarity: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO relation_evidence (relation_id, chunk_id, quote, similarity) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [ev.relationId, ev.chunkId, ev.quote, ev.similarity],
    );
  }

  async pruneOrphans(): Promise<{ relations: number; entities: number }> {
    return withTransaction(this.pool, async (client) => {
      const rel = await client.query(
        'DELETE FROM relations r WHERE NOT EXISTS (SELECT 1 FROM relation_evidence ev WHERE ev.relation_id = r.id)',
      );
      await client.query(
        `UPDATE relations r SET weight = s.n
           FROM (SELECT relation_id, count(*)::int AS n FROM relation_evidence GROUP BY relation_id) s
          WHERE s.relation_id = r.id AND r.weight <> s.n`,
      );
      const ent = await client.query(
        'DELETE FROM entities e WHERE NOT EXISTS (SELECT 1 FROM entity_mentions m WHERE m.entity_id = e.id)',
      );
      return { relations: rel.rowCount ?? 0, entities: ent.rowCount ?? 0 };
    });
  }

  async clearChunkFacts(chunkIds: readonly string[]): Promise<void> {
    if (!chunkIds.length) return;
    await withTransaction(this.pool, async (client) => {
      await client.query('DELETE FROM entity_mentions WHERE chunk_id = ANY($1::uuid[])', [chunkIds]);
      await client.query('DELETE FROM relation_evidence WHERE chunk_id = ANY($1::uuid[])', [chunkIds]);
    });
  }

  async documentGraphStats(documentId: string): Promise<{ entities: number; relations: number }> {
    const { rows } = await this.pool.query<{ entities: number; relations: number }>(
      `SELECT (SELECT count(DISTINCT m.entity_id)::int FROM entity_mentions m JOIN chunks c ON c.id = m.chunk_id
                WHERE c.document_id = $1) AS entities,
              (SELECT count(DISTINCT ev.relation_id)::int FROM relation_evidence ev JOIN chunks c ON c.id = ev.chunk_id
                WHERE c.document_id = $1) AS relations`,
      [documentId],
    );
    return { entities: rows[0]?.entities ?? 0, relations: rows[0]?.relations ?? 0 };
  }

  async searchEntitiesByVector(
    embedding: readonly number[],
    limit: number,
  ): Promise<(Entity & { similarity: number })[]> {
    const { rows } = await this.pool.query<EntityRow>(
      `SELECT ${ENTITY_COLUMNS}, 1 - (e.embedding <=> $1::vector) AS similarity
         FROM entities e ORDER BY e.embedding <=> $1::vector LIMIT $2`,
      [toVector(embedding), limit],
    );
    return rows.map((r) => ({ ...toEntity(r), similarity: Number(r.similarity) }));
  }

  async entitiesMentionedIn(chunkIds: readonly string[]): Promise<Entity[]> {
    if (!chunkIds.length) return [];
    const { rows } = await this.pool.query<EntityRow>(
      `SELECT DISTINCT ${ENTITY_COLUMNS} FROM entities e
         JOIN entity_mentions m ON m.entity_id = e.id WHERE m.chunk_id = ANY($1::uuid[])`,
      [chunkIds],
    );
    return rows.map(toEntity);
  }

  /** BFS por saltos: una consulta por nivel (maxHops ≤ 3), acotada y fácil de razonar. */
  async expand(seedIds: readonly string[], maxHops: number, relationLimit: number): Promise<Subgraph> {
    const depth = new Map<string, number>(seedIds.map((id) => [id, 0]));
    let frontier = [...seedIds];
    for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
      const { rows } = await this.pool.query<{ source_id: string; target_id: string }>(
        `SELECT source_id, target_id FROM relations
          WHERE source_id = ANY($1::uuid[]) OR target_id = ANY($1::uuid[])`,
        [frontier],
      );
      const next: string[] = [];
      for (const r of rows) {
        for (const id of [r.source_id, r.target_id]) {
          if (!depth.has(id)) {
            depth.set(id, hop);
            next.push(id);
          }
        }
      }
      frontier = next;
    }
    return this.subgraphOf(depth, relationLimit);
  }

  async snapshot(entityLimit: number): Promise<Subgraph> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM (
         SELECT source_id AS id FROM relations UNION ALL SELECT target_id FROM relations
       ) x GROUP BY id ORDER BY count(*) DESC, id LIMIT $1`,
      [entityLimit],
    );
    return this.subgraphOf(new Map(rows.map((r) => [r.id, 0])), 5000);
  }

  async findEntitiesByIds(ids: readonly string[]): Promise<Entity[]> {
    const { rows } = await this.pool.query<EntityRow>(
      `SELECT ${ENTITY_COLUMNS} FROM entities e WHERE e.id = ANY($1::uuid[])`,
      [ids],
    );
    return rows.map(toEntity);
  }

  async allEdges(): Promise<{ source: string; target: string; weight: number }[]> {
    const { rows } = await this.pool.query<RelationRow>('SELECT source_id, target_id, weight FROM relations');
    return rows.map((r) => ({ source: r.source_id, target: r.target_id, weight: r.weight }));
  }

  async allEntityIds(): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM entities');
    return rows.map((r) => r.id);
  }

  relationsAmong(entityIds: readonly string[], limit: number): Promise<Subgraph> {
    return this.subgraphOf(new Map(entityIds.map((id) => [id, 0])), limit);
  }

  async stats(): Promise<GraphStats> {
    const { rows } = await this.pool.query<Record<keyof GraphStats, string>>(
      `SELECT (SELECT count(*) FROM entities) AS entities, (SELECT count(*) FROM relations) AS relations,
              (SELECT count(*) FROM relation_evidence) AS evidence, (SELECT count(*) FROM communities) AS communities`,
    );
    const r = rows[0];
    return {
      entities: Number(r?.entities ?? 0),
      relations: Number(r?.relations ?? 0),
      evidence: Number(r?.evidence ?? 0),
      communities: Number(r?.communities ?? 0),
    };
  }

  /**
   * Relaciones entre las entidades dadas, priorizando las más cercanas a las semillas y con más
   * peso, más su evidencia (cita + documento) en una sola consulta adicional.
   */
  private async subgraphOf(depth: ReadonlyMap<string, number>, limit: number): Promise<Subgraph> {
    if (!depth.size) return { entities: [], relations: [] };
    const ids = [...depth.keys()];
    const depths = ids.map((id) => depth.get(id) ?? 0);

    const [entities, relations] = await Promise.all([
      this.findEntitiesByIds(ids),
      this.pool.query<RelationRow>(
        `WITH d(id, depth) AS (SELECT * FROM unnest($1::uuid[], $2::int[]))
         SELECT r.id, r.source_id, r.target_id, r.type, r.description, r.weight
           FROM relations r JOIN d ds ON ds.id = r.source_id JOIN d dt ON dt.id = r.target_id
          ORDER BY LEAST(ds.depth, dt.depth), r.weight DESC, r.id
          LIMIT $3`,
        [ids, depths, limit],
      ),
    ]);

    const relationIds = relations.rows.map((r) => r.id);
    const { rows: evidenceRows } = await this.pool.query<{
      relation_id: string;
      chunk_id: string;
      quote: string;
      similarity: number;
      document_id: string;
      document_title: string;
    }>(
      `SELECT ev.relation_id, ev.chunk_id, ev.quote, ev.similarity, d.id AS document_id, d.title AS document_title
         FROM relation_evidence ev JOIN chunks c ON c.id = ev.chunk_id JOIN documents d ON d.id = c.document_id
        WHERE ev.relation_id = ANY($1::uuid[]) ORDER BY d.title, c.ordinal`,
      [relationIds],
    );
    const evidence = new Map<string, Evidence[]>();
    for (const e of evidenceRows) {
      const list = evidence.get(e.relation_id) ?? [];
      list.push({
        relationId: e.relation_id,
        chunkId: e.chunk_id,
        documentId: e.document_id,
        documentTitle: e.document_title,
        quote: e.quote,
        similarity: e.similarity,
      });
      evidence.set(e.relation_id, list);
    }

    const withEvidence: RelationWithEvidence[] = relations.rows.map((r) => ({
      ...toRelation(r),
      evidence: evidence.get(r.id) ?? [],
    }));
    return {
      entities: entities.map((e) => ({ ...e, depth: depth.get(e.id) ?? 0 })),
      relations: withEvidence,
    };
  }
}

// --- Comunidades --------------------------------------------------------------------

interface CommunityRow {
  id: string;
  title: string;
  summary: string;
  entity_ids: string[];
  rank: number;
  level: number;
  parent_id: string | null;
  similarity?: number;
}

const toCommunity = (r: CommunityRow): Community => ({
  id: r.id,
  title: r.title,
  summary: r.summary,
  entityIds: r.entity_ids,
  rank: r.rank,
  level: r.level,
  parentId: r.parent_id,
});

export class PostgresCommunityRepository implements CommunityRepository {
  constructor(private readonly pool: Pool) {}

  async replaceAll(communities: readonly (Community & { embedding: readonly number[] })[]): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await client.query('DELETE FROM communities');
      // Padres antes que hijos (parent_id es clave foránea).
      for (const c of [...communities].sort((a, b) => a.level - b.level)) {
        await client.query(
          `INSERT INTO communities (id, title, summary, entity_ids, rank, level, parent_id, embedding)
           VALUES ($1, $2, $3, $4::uuid[], $5, $6, $7, $8::vector)`,
          [c.id, c.title, c.summary, c.entityIds, c.rank, c.level, c.parentId, toVector(c.embedding)],
        );
      }
    });
  }

  async searchByVector(
    embedding: readonly number[],
    limit: number,
    options: { level?: number } = {},
  ): Promise<(Community & { similarity: number })[]> {
    const { rows } = await this.pool.query<CommunityRow>(
      `SELECT id, title, summary, entity_ids, rank, level, parent_id,
              1 - (embedding <=> $1::vector) AS similarity
         FROM communities
        WHERE $3::int IS NULL OR level = $3
        ORDER BY embedding <=> $1::vector LIMIT $2`,
      [toVector(embedding), limit, options.level ?? null],
    );
    return rows.map((r) => ({ ...toCommunity(r), similarity: Number(r.similarity) }));
  }

  async list(): Promise<Community[]> {
    const { rows } = await this.pool.query<CommunityRow>(
      'SELECT id, title, summary, entity_ids, rank, level, parent_id FROM communities ORDER BY level, rank DESC',
    );
    return rows.map(toCommunity);
  }
}
