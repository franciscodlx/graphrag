# ADR-003 — Embeddings intercambiables y dimensión fijada en el esquema

**Estado:** aceptado

## Contexto
Claude no ofrece embeddings. Queremos poder probar sin claves adicionales y, en producción, usar un
proveedor gestionado. pgvector fija la dimensión en la columna y los índices HNSW la requieren.

## Decisión
- Puerto `Embedder` con tres adaptadores: `local` (transformers.js, `multilingual-e5-small`, 384,
  por defecto), `voyage` (recomendado por Anthropic) y `hashing` (tests/offline).
- La migración se genera con `EMBEDDING_DIM` y lo registra en `schema_settings`; el arranque falla si
  la configuración no coincide.

## Consecuencias
- Cambiar de modelo o dimensión exige reindexar: base nueva (o migración que recree columnas e
  índices) y volver a ingerir. El fallo temprano evita mezclar espacios vectoriales incompatibles.
