# CLAUDE.md — GraphRAG

RAG híbrido + grafo de conocimiento extraído con Claude, citas verificables por relación. Node 22 + TS estricto, Express 5, Postgres 17 + pgvector. Docs: `README.md`, `docs/ARCHITECTURE.md`, `docs/adr/`.

## Comandos

- `pnpm check` — typecheck + lint + prettier + tests. Debe quedar verde antes de dar algo por terminado.
- `pnpm db:up` + `pnpm dev` — Postgres en 127.0.0.1:7632, app en http://127.0.0.1:7600 (UI + API).
- `pnpm worker` — réplica de ingesta sin HTTP (cola pg-boss, ADR-009); se pueden lanzar varias.
- `pnpm demo` — ingiere `samples/` y compara modos `hybrid` vs `graph` contra la instancia levantada (gasta tokens de Claude).
- `pnpm eval [--ingest samples/] [--judge] [--gate graph:0.8]` — dataset `evals/*.jsonl`, informe en `.data/evals/`. Cualquier cambio en recuperación/ranking/prompts se valida con él (gasta tokens).
- Integración real: `TEST_DATABASE_URL=postgres://graphrag:graphrag-local-only@localhost:7632/graphrag_test pnpm test` (recrea esa BD).

## Reglas

- Clean Architecture: `domain` puro → `application` (casos de uso + puertos) → `infrastructure` / `presentation` → `main`. ESLint falla si se cruza una frontera.
- Ninguna relación entra al grafo sin cita verificada contra el fragmento (`groundExtraction`: literal, o aproximada acotada por ADR-007 guardando siempre el texto literal); ninguna cita llega al usuario sin existir en el contexto (`resolveCitations`). No relajar ninguna de las dos sin ADR.
- Cada puerto de datos tiene adaptador Postgres **y** en memoria con la misma semántica; los tests de aplicación usan memoria y `test/infrastructure` repite el escenario contra Postgres.
- Toda descarga de una URL indicada por un usuario pasa por `SafeHttpFetcher` (ADR-008); nunca `fetch` directo. Los formatos se detectan por bytes (`detectFormat`), no por extensión.
- La ingesta solo se dispara por `IngestionQueue` (nunca `ProcessDocument.execute` directo desde la API): el estado final del documento lo decide `IngestionWorker`. Los `ProviderError` nuevos declaran `retryable` (por defecto true).
- La ingesta es incremental (ADR-011): no borrar los fragmentos de un documento para reprocesarlo; `ProcessDocument` decide con `planIncrementalUpdate`. Cambiar `EXTRACTION_SYSTEM` o su esquema cambia `extractor.version` y provoca reextracción al reprocesar.
- Migraciones en `infrastructure/persistence/postgres/migrations.ts`; nunca editar una aplicada (crear `00N_…`). La dimensión de embeddings es parte del esquema (ADR-003).
- Claude solo vía `ClaudeStructuredClient` (salida Zod, refusal/max_tokens como errores). Modelo por defecto `claude-opus-5-5`; los system prompts no llevan datos variables (caché).
- Puertos: 7500 lo usa `ai/agent-evals`, 7400/7432 `ai/mcp-gateway`. No cambiar los defaults a esos.
- Prosa/comentarios en español; identificadores en inglés.
