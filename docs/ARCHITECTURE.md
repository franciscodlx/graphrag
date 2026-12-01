# Arquitectura

## Capas

```
src/
  domain/          Reglas puras, sin I/O: fragmentación, normalización, grounding de citas,
                   comunidades (Leiden jerárquico), RRF, ranking de relaciones, contexto y citas.
  application/     Casos de uso + puertos (interfaces). Orquesta, no conoce Postgres ni Claude.
    ports/         repositories · ai (Embedder, KnowledgeExtractor, AnswerGenerator, CommunitySummarizer)
                   jobs (IngestionQueue) · system (Logger, Clock, IdGenerator, ContentHasher)
                   importing (TextExtractor, UrlFetcher)
  infrastructure/  Adaptadores: Postgres/pgvector, memoria, Claude, embeddings, cola, logging.
  presentation/    HTTP (Express 5): validación Zod, traducción de errores, serialización.
  main/            Composition root (container), configuración validada, servidor y CLIs.
```

La dependencia solo apunta hacia dentro y **ESLint falla si se cruza una frontera**
(`eslint.config.mjs`). Cada puerto de datos tiene implementación Postgres y en memoria con la misma
semántica (incluidos los borrados en cascada), lo que permite probar todos los casos de uso sin BD
y ejecutar exactamente el mismo escenario contra Postgres en el test de integración.

## Importación (`ImportDocument`)

Bytes (subida, fichero del CLI o descarga) → `detectFormat` por firma → texto: PDF con `unpdf`,
DOCX con `mammoth` → HTML, HTML con Readability → Markdown ligero (`html-to-text.ts`) →
`cleanExtractedText` → `SubmitDocument`. Markdown y texto pasan sin tocar, así que el hash coincide
con el de `POST /api/documents`. Las URLs se descargan con `SafeHttpFetcher`, que valida la IP al
conectar (SSRF y DNS rebinding), sigue las redirecciones a mano y acota tamaño y tiempo. Ver ADR-008.

## Ingesta (`ProcessDocument`)

1. **Fragmentación** (`domain/documents/chunker.ts`): corta en el mejor límite (párrafo > línea >
   frase > palabra) sin bajar de medio tamaño, con solapamiento alineado a palabra. Guarda offsets.
2. **Embeddings** de cada fragmento (con el título del documento como contexto) → `chunks.embedding`
   (HNSW coseno). El texto normalizado alimenta un `tsvector` para la búsqueda léxica.
3. **Extracción** con Claude por fragmento, salida estructurada validada con Zod. Se le pasan las
   entidades ya vistas en el documento para que reutilice nombres.
4. **Grounding** (`domain/graph/extraction.ts`): una relación entra solo si su cita aparece
   literalmente (normalizada) en el fragmento y sus dos extremos son entidades del fragmento.
   Si no aparece literal, se acepta un emparejamiento aproximado acotado (`fuzzy-quote.ts`,
   ADR-007): similitud ≥ `GROUNDING_MIN_SIMILARITY`, mismos números y negaciones; se guarda el tramo
   literal del documento y su similitud. Lo descartado se cuenta en `stats.ungroundedRelations` y
   lo aproximado en `stats.fuzzyGroundedRelations`.
5. **Resolución de entidades** (`EntityResolver`): clave canónica (incluye alias) y, si no, similitud
   semántica ≥ umbral dentro del mismo tipo; la variante queda como alias.
6. **Aristas**: `(source, target, type)` es única; cada fragmento que la respalda añade evidencia y
   peso. Al borrar un documento, `pruneOrphans` elimina aristas sin evidencia y entidades sin menciones.

Es **incremental** (ADR-011): `planIncrementalUpdate` (dominio) compara los fragmentos nuevos con
los guardados por `text_hash`.

- Los iguales se conservan y solo se recolocan; se vuelve a calcular su embedding si cambió el
  título (`embedding_hash`).
- Los que faltan se borran.
- Solo los nuevos, los que no llegaron a extraerse (`extracted_at` nulo) o los extraídos con otra
  versión del extractor (`extraction_version`: modelo + esfuerzo + huella del prompt y del
  esquema) pasan por el LLM.

Una nueva versión de un documento (mismo `source`) conserva el id del documento. Cada fragmento se
marca al extraerse, así que un reintento retoma donde quedó. El estado durable vive en
`documents.status`; al arrancar se reencolan los `pending/processing`.

### Cola y reintentos (ADR-009)

`SubmitDocument` → `IngestionQueue.enqueue(id)` → (réplica que lo toma) `IngestionWorker.handle` →
`ProcessDocument`. El worker devuelve `completed`, `retry` (error transitorio con intentos
restantes; el documento queda `pending` con el motivo) o `dead` (error definitivo o intentos
agotados; el documento pasa a `failed`). Dos adaptadores con la misma semántica: `PgBossQueue`
(Postgres, política `exclusive` por documento, backoff con jitter, cola de muertos, expiración de
trabajos de réplicas caídas) e `InProcessQueue` (memoria y tests). Procesos: `server` (API y, si
`QUEUE_CONSUME`, worker) y `worker` (solo worker, escalable).

## Consulta (`AnswerQuestion`)

1. Embedding de la pregunta; búsqueda vectorial y léxica en paralelo, fusionadas con **RRF**.
2. **Semillas**: entidades más similares a la pregunta ∪ entidades mencionadas en los 3 mejores fragmentos.
3. **Recorrido** BFS no dirigido de `maxHops` saltos (una consulta por nivel).
4. **Ranking** de relaciones: cercanía a la semilla + evidencia en fragmentos relevantes + peso.
5. **Contexto citable** con etiquetas estables `R#` (relaciones con sus citas), `K#` (comunidades),
   `C#` (pasajes). El contenido va delimitado y marcado como dato (defensa ante prompt injection).
6. Claude responde citando; `resolveCitations` elimina marcadores inexistentes y devuelve las citas
   en orden de aparición, cada una con su evidencia y documento.

### Streaming

`POST /api/query/stream` (Server-Sent Events) emite `context` en cuanto termina la recuperación
(la UI pinta el subgrafo), `delta` con el texto según lo genera Claude y `done` con la respuesta
final. Claude sigue devolviendo salida estructurada (JSON validado con Zod); un lector incremental
(`JsonStringFieldReader`) extrae del JSON parcial solo el texto del campo `answer`. El borrador
puede contener citas inválidas: `done` trae la versión con las citas ya resueltas, que la UI
sustituye. Si el cliente se desconecta, un `AbortSignal` cancela la llamada a Claude. Heartbeat
SSE cada 15 s para proxies.

## Comunidades (`BuildCommunities`)

**Leiden** determinista (`domain/graph/leiden.ts`) sobre el grafo → nivel 0. Las comunidades de
más de `COMMUNITY_MAX_CLUSTER_SIZE` entidades se vuelven a particionar en su subgrafo (niveles 1, 2…).
Los informes se generan de abajo arriba: cada padre resume a partir de los informes de sus hijos
más sus entidades y relaciones principales. Después se calcula el embedding de cada informe y se
hace un reemplazo atómico. Hay un tope global de informes, que prioriza los niveles altos. La
búsqueda global puede fijar `communityLevel`; sin él busca en todos los niveles. Ver ADR-010.

## Modelo de datos (Postgres)

`documents` 1─* `chunks` (vector + tsvector + hashes y estado de extracción) · `entities` (vector, alias) · `entity_mentions`
(entidad ↔ fragmento) · `relations` (única por source/target/type, peso) · `relation_evidence`
(relación ↔ fragmento + cita + similitud) · `communities` (vector, `level`, `parent_id`). Todo en cascada desde `documents`.

## Seguridad y operación

- Configuración validada al arrancar (fail fast); en producción exige `API_TOKEN` y Postgres.
- Escrituras con Bearer token comparado en tiempo constante; Helmet con CSP; límite de 2 MB por cuerpo.
- La UI nunca usa `innerHTML` con contenido de documentos (todo `textContent`).
- Logs JSON estructurados (pino) con `x-request-id`, uso de tokens y caché por llamada a Claude.
- Errores tipados de dominio → HTTP en un único punto; nunca se exponen detalles internos.
- `refusal` y `max_tokens` del modelo se tratan como errores explícitos; fallback del lado del
  servidor activable (`CLAUDE_FALLBACKS`).

## Evaluación (`RunEvaluation`)

Dataset JSONL → por cada modo, cada caso se responde con el mismo `AnswerQuestion` de producción →
scorers deterministas del dominio (hechos, fuentes, validez de citas, abstención) + juez LLM
opcional (fidelidad) → resumen por modo y por categoría, comparación caso a caso con la línea base.
CLI `pnpm eval`; informe Markdown/JSON en `.data/evals/`. Ver ADR-006.
