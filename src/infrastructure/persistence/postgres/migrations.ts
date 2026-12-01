/**
 * Migraciones versionadas. Viven en TS para que el build las incluya sin copiar ficheros.
 * La dimensión de los embeddings es un parámetro de esquema (pgvector la fija en la columna y
 * los índices HNSW la necesitan): se registra en `schema_settings` y el arranque falla si la
 * configuración no coincide (ver ADR-003). Nunca editar una migración aplicada: añadir 00N.
 */
export interface Migration {
  readonly version: string;
  readonly sql: string;
}

export function migrations(embeddingDim: number): readonly Migration[] {
  if (!Number.isInteger(embeddingDim) || embeddingDim < 8 || embeddingDim > 4000) {
    throw new Error(`Dimensión de embeddings inválida: ${embeddingDim}`);
  }
  const vector = `vector(${embeddingDim})`;
  return [
    {
      version: '001_initial_schema',
      sql: /* sql */ `
        CREATE EXTENSION IF NOT EXISTS vector;

        CREATE TABLE schema_settings (
          key    text PRIMARY KEY,
          value  text NOT NULL
        );
        INSERT INTO schema_settings (key, value) VALUES ('embedding_dim', '${embeddingDim}');

        CREATE TABLE documents (
          id            uuid PRIMARY KEY,
          title         text NOT NULL,
          source        text UNIQUE,
          content       text NOT NULL,
          content_hash  text NOT NULL UNIQUE,
          status        text NOT NULL CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
          error         text,
          stats         jsonb,
          created_at    timestamptz NOT NULL,
          updated_at    timestamptz NOT NULL
        );
        CREATE INDEX documents_status_idx ON documents (status);

        -- search_text: texto normalizado (minúsculas, sin acentos) calculado en la app con la misma
        -- función que normaliza las consultas, así la búsqueda léxica no depende de 'unaccent'.
        CREATE TABLE chunks (
          id           uuid PRIMARY KEY,
          document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
          ordinal      int NOT NULL,
          content      text NOT NULL,
          search_text  text NOT NULL,
          start_char   int NOT NULL,
          end_char     int NOT NULL,
          embedding    ${vector} NOT NULL,
          tsv          tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
          UNIQUE (document_id, ordinal)
        );
        CREATE INDEX chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);
        CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);

        CREATE TABLE entities (
          id           uuid PRIMARY KEY,
          key          text NOT NULL UNIQUE,
          name         text NOT NULL,
          type         text NOT NULL,
          description  text NOT NULL,
          aliases      text[] NOT NULL DEFAULT '{}',
          alias_keys   text[] NOT NULL DEFAULT '{}',
          embedding    ${vector} NOT NULL,
          created_at   timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX entities_embedding_idx ON entities USING hnsw (embedding vector_cosine_ops);
        CREATE INDEX entities_alias_keys_idx ON entities USING gin (alias_keys);
        CREATE INDEX entities_type_idx ON entities (type);

        CREATE TABLE entity_mentions (
          entity_id  uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          chunk_id   uuid NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
          PRIMARY KEY (entity_id, chunk_id)
        );
        CREATE INDEX entity_mentions_chunk_idx ON entity_mentions (chunk_id);

        CREATE TABLE relations (
          id           uuid PRIMARY KEY,
          source_id    uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          target_id    uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          type         text NOT NULL,
          description  text NOT NULL,
          weight       int NOT NULL DEFAULT 1 CHECK (weight >= 1),
          created_at   timestamptz NOT NULL DEFAULT now(),
          UNIQUE (source_id, target_id, type),
          CHECK (source_id <> target_id)
        );
        CREATE INDEX relations_source_idx ON relations (source_id);
        CREATE INDEX relations_target_idx ON relations (target_id);

        CREATE TABLE relation_evidence (
          relation_id  uuid NOT NULL REFERENCES relations(id) ON DELETE CASCADE,
          chunk_id     uuid NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
          quote        text NOT NULL,
          PRIMARY KEY (relation_id, chunk_id)
        );
        CREATE INDEX relation_evidence_chunk_idx ON relation_evidence (chunk_id);

        CREATE TABLE communities (
          id          uuid PRIMARY KEY,
          title       text NOT NULL,
          summary     text NOT NULL,
          entity_ids  uuid[] NOT NULL,
          rank        int NOT NULL,
          embedding   ${vector} NOT NULL,
          created_at  timestamptz NOT NULL DEFAULT now()
        );
      `,
    },
    {
      // ADR-007: similitud de la cita (1 = literal). Las evidencias previas eran todas literales.
      version: '002_evidence_similarity',
      sql: /* sql */ `
        ALTER TABLE relation_evidence
          ADD COLUMN similarity real NOT NULL DEFAULT 1 CHECK (similarity > 0 AND similarity <= 1);
      `,
    },
    {
      // ADR-010: jerarquía de comunidades (Leiden). Las existentes quedan como nivel 0 sin padre.
      version: '003_community_hierarchy',
      sql: /* sql */ `
        ALTER TABLE communities
          ADD COLUMN level int NOT NULL DEFAULT 0 CHECK (level >= 0),
          ADD COLUMN parent_id uuid REFERENCES communities(id) ON DELETE CASCADE;
        CREATE INDEX communities_level_idx ON communities (level);
        CREATE INDEX communities_parent_idx ON communities (parent_id);
      `,
    },
    {
      // ADR-011: ingesta incremental. Los hashes se rellenan con el mismo SHA-256 (hex, UTF-8) que
      // usa la app; los fragmentos de documentos `ready` se dan por extraídos (versión desconocida).
      version: '004_incremental_ingestion',
      sql: /* sql */ `
        ALTER TABLE chunks
          ADD COLUMN text_hash text,
          ADD COLUMN embedding_hash text,
          ADD COLUMN extracted_at timestamptz,
          ADD COLUMN extraction_version text;
        UPDATE chunks c SET
          text_hash = encode(sha256(convert_to(c.content, 'UTF8')), 'hex'),
          embedding_hash = encode(sha256(convert_to(d.title || E'\n' || c.content, 'UTF8')), 'hex'),
          extracted_at = CASE WHEN d.status = 'ready' THEN d.updated_at END
          FROM documents d WHERE d.id = c.document_id;
        ALTER TABLE chunks ALTER COLUMN text_hash SET NOT NULL, ALTER COLUMN embedding_hash SET NOT NULL;
        CREATE INDEX chunks_document_idx ON chunks (document_id);
      `,
    },
  ];
}
