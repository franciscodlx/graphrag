# GraphRAG

Evolución del RAG híbrido: un **grafo de conocimiento extraído de los documentos** para responder
preguntas que **cruzan varias fuentes**, con **citas a cada relación**.

```
documentos ─► fragmentos ─► embeddings (pgvector) + full-text ───────────────┐
                 │                                                           │  RAG híbrido (RRF)
                 └─► Claude extrae entidades y relaciones con cita literal   │
                        └─► grounding: la cita debe existir en el texto      │
                              └─► resolución de entidades ─► grafo ──────────┤  recorrido N saltos
                                                                └─► comunidades + informes (global)
pregunta ─► semillas (entidades similares + mencionadas) ─► subgrafo ─► Claude responde citando [R#]
```

Cada arista del grafo existe porque una frase concreta de un documento la respalda. La respuesta
cita esas aristas (`[R3]`) y la API devuelve, por cada cita, la relación, la cita literal y el
documento de origen. Las citas que el modelo invente se eliminan antes de llegar al usuario.
Si el modelo copia la cita casi bien (una palabra omitida, una errata), se acepta con un
emparejamiento aproximado acotado que nunca tolera cambios de números ni negaciones, y se guarda
el texto real del documento marcado como "cita aproximada" (ADR-007, `GROUNDING_MIN_SIMILARITY`).

**Stack:** Node 22 + TypeScript estricto · Express 5 · PostgreSQL 17 + pgvector (HNSW) + full-text ·
Claude (`claude-opus-5-5`, salidas estructuradas Zod) · embeddings locales multilingües
(transformers.js, `multilingual-e5-small`) o Voyage · Clean Architecture con fronteras verificadas
por ESLint · Vitest (unidad, aplicación, HTTP e integración real contra Postgres).

## Arranque rápido

```bash
pnpm install
cp .env.example .env          # y pon tu ANTHROPIC_API_KEY
pnpm db:up                    # Postgres + pgvector en 127.0.0.1:7632
pnpm dev                      # http://127.0.0.1:7600  (UI + API)
pnpm demo                     # ingiere samples/, construye comunidades y compara híbrido vs grafo
```

Sin clave de Anthropic el servidor arranca y responde, pero la ingesta fallará (los documentos
quedan en `failed` y se pueden reintentar desde la UI o con `POST /api/documents/:id/retry`).

Todo en contenedores: `pnpm up` (Postgres + API + 2 workers de ingesta; lee `.env`).

## Cola de ingesta y réplicas

Con Postgres la ingesta va por una cola durable **pg-boss** en la misma base de datos (ADR-009):

- **Varias réplicas**: cada documento lo procesa una sola, y como mucho hay un trabajo vivo por
  documento. `pnpm worker` lanza una réplica sin HTTP; en contenedores,
  `docker compose --profile app up -d --scale worker=4`.
- **Reintentos con espera exponencial** (15 s, 30 s, 60 s… hasta 10 min) solo ante fallos
  transitorios: límite de uso, 5xx, red. Mientras tanto el documento sigue `pending` con el motivo.
  Los errores definitivos (sin credenciales, petición inválida) no se reintentan.
- **Cola de muertos** para lo descartado, y expiración de trabajos de réplicas caídas.
- `GET /api/queue` y la cabecera de la UI muestran en cola / reintentando / activos / descartados.

Variables: `QUEUE_DRIVER`, `QUEUE_CONSUME`, `INGEST_MAX_ATTEMPTS`, `INGEST_RETRY_DELAY_S`,
`INGEST_RETRY_MAX_DELAY_S`, `INGEST_JOB_TIMEOUT_S` (ver `.env.example`).

## Formatos e importación por URL

PDF (con capa de texto), Word `.docx`, HTML, Markdown y texto, desde la UI, la API o el CLI. El
formato se detecta por los bytes, no por la extensión. Las páginas web se reducen a su contenido
principal (sin menús ni pies). La importación por URL bloquea direcciones privadas, loopback y de
metadatos de la nube, también tras redirecciones o con DNS manipulado (ADR-008). Para probar con
un servidor local, `IMPORT_ALLOW_PRIVATE_NETWORKS=true` (solo desarrollo).

`samples/formats/` trae un PDF, un DOCX y una página HTML que amplían el corpus, y
`evals/formatos.jsonl` tiene preguntas que cruzan esos formatos con los Markdown.

## Ingesta incremental

Reenviar un documento con el mismo origen (`source`: ruta del CLI, URL importada o nombre del
fichero subido) y contenido distinto **no lo reprocesa entero**. Sus fragmentos se comparan por el
hash del texto:

- Los iguales se conservan con su id, su embedding, sus entidades y sus relaciones.
- Los eliminados se borran y se poda del grafo lo que solo ellos respaldaban.
- Solo los nuevos pasan por Claude. Medido sobre 1.000 documentos de 40 párrafos (~27
  fragmentos): editar un párrafo reextrae de media 2 fragmentos (p99: 5), no 27.

El mismo mecanismo hace que un reintento tras un fallo retome donde quedó, y que cambiar de modelo
o de prompt de extracción reextraiga los fragmentos en el siguiente reproceso. Las estadísticas
del documento muestran fragmentos «extraídos» y «reaprovechados» (ADR-011).

## Comunidades jerárquicas

`pnpm communities` (o «Reconstruir comunidades» en la UI) detecta comunidades con **Leiden** y las
organiza en niveles. El nivel 0 agrupa los temas amplios del corpus; las comunidades grandes se
subdividen en el nivel siguiente. Claude resume de abajo arriba: cada tema amplio se escribe a
partir de los informes de sus subtemas. El modo `global` puede fijar el nivel (`--level`,
`communityLevel` o el selector «Nivel» de la UI). Configuración: `COMMUNITY_RESOLUTION`,
`COMMUNITY_MAX_CLUSTER_SIZE`, `COMMUNITY_MAX_LEVELS` y `COMMUNITY_MAX_REPORTS` (ADR-010).

## Modos de consulta

| Modo | Qué hace | Cuándo |
|---|---|---|
| `hybrid` | Vector + full-text fusionados con RRF. Solo fragmentos. | Línea base: preguntas que un pasaje responde. |
| `graph` (por defecto) | Semillas → recorrido de 1–3 saltos → relaciones priorizadas + pasajes. | Preguntas multi-salto que cruzan documentos. |
| `global` | Informes de comunidades (jerarquía Leiden) + sus relaciones internas. `communityLevel` opcional: 0 = temas amplios. | Preguntas temáticas ("¿principales riesgos?"). Requiere reconstruir comunidades. |

## CLI

```bash
pnpm ingest samples/                       # ingesta sin servidor (espera a terminar)
pnpm ingest samples/formats/               # PDF, DOCX y HTML de ejemplo
pnpm ingest https://ejemplo.com/informe.pdf   # también URLs (páginas, PDF, DOCX)
pnpm ask "¿Quién firmó el contrato con Sensoria?" --mode graph --hops 2
pnpm communities                           # jerarquía Leiden + informes (imprime el árbol)
pnpm ask "¿Cuáles son los grandes riesgos?" --mode global --level 0
```

## Evaluación (híbrido vs grafo)

`evals/nebula.jsonl` tiene 13 preguntas sobre `samples/` (directas, multi-salto, temáticas y sin
respuesta). Cada caso declara los **hechos** que la respuesta debe contener y los **documentos** que
deben aparecer entre las citas; los scorers son deterministas y un juez LLM opcional mide la
**fidelidad** (afirmaciones respaldadas por lo citado).

```bash
pnpm eval --ingest samples/ --communities          # ingiere si hace falta y compara hybrid vs graph
pnpm eval --modes hybrid,graph,global --judge      # tres modos + juez (más tokens)
pnpm eval --gate graph:0.8                          # exit 1 si graph no supera el 80 % (CI)
```

Escribe `.data/evals/<fecha>/report.md` (resumen, comparación caso a caso, desglose por categoría y
todas las respuestas) y `report.json`. Formato del dataset y criterios: `docs/adr/006-evaluacion.md`.

## API

| Método | Ruta | Descripción |
|---|---|---|
| `POST` | `/api/documents` | `{title, content, source?}` → 202 (encolado) · 200 si el contenido ya existía. Mismo `source` con otro contenido ⇒ nueva versión del mismo documento, reprocesada de forma incremental (409 si se está procesando). |
| `POST` | `/api/documents/import?filename=&title=` | Fichero en bruto en el cuerpo (PDF, DOCX, HTML, Markdown, texto; máx. `IMPORT_MAX_MB`). Extrae el texto y lo encola. 415 si el formato no se soporta. |
| `POST` | `/api/documents/import-url` | `{url, title?}` → descarga (con defensa SSRF), extrae y encola. Reimportar la misma URL reemplaza la versión anterior. |
| `GET` | `/api/documents` · `/api/documents/:id` | Estado (`pending/processing/ready/failed`) y estadísticas de ingesta. |
| `DELETE` | `/api/documents/:id` | Borra y poda del grafo lo que solo ese documento respaldaba. |
| `POST` | `/api/documents/:id/retry` | Reintenta una ingesta fallida. |
| `POST` | `/api/query` | `{question, mode?, maxHops?, communityLevel?}` → respuesta, citas (con evidencia) y subgrafo usado. |
| `POST` | `/api/query/stream` | Igual, en streaming (SSE): `context` (subgrafo) → `delta`* (texto) → `done` (respuesta final con citas validadas) o `error`. |
| `GET` | `/api/queue` | Estado de la cola de ingesta: `queued`, `retrying`, `active`, `dead`, `driver`, `consuming`. |
| `GET` | `/api/graph?limit=` · `/api/graph/stats` · `/api/entities/:id/neighborhood` | Exploración del grafo. |
| `GET/POST` | `/api/communities` · `/api/communities/rebuild` | Jerarquía de comunidades (`level`, `parentId`) e informes; la reconstrucción devuelve el recuento por nivel. |
| `GET` | `/healthz` · `/readyz` | Vida y disponibilidad (comprueba Postgres). |

Con `API_TOKEN` definido, las rutas de escritura exigen `Authorization: Bearer <token>`
(obligatorio en producción).

## Calidad

```bash
pnpm check                 # typecheck + lint (incl. fronteras de capas) + prettier + tests
TEST_DATABASE_URL=postgres://graphrag:graphrag-local-only@localhost:7632/graphrag_test pnpm test:coverage
```

## Coste

Cada fragmento es una llamada de extracción a Claude; el system prompt se cachea. Para corpus
grandes usa `CLAUDE_EXTRACTION_MODEL=claude-haiku-5-5` y deja Opus para responder. El corpus de
`samples/` son ~6 fragmentos.

Más detalle en [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) y las decisiones en [`docs/adr/`](docs/adr).
