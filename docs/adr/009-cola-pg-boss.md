# ADR-009 — Cola de ingesta con pg-boss: reintentos con backoff y varias réplicas

**Estado:** aceptado · reemplaza a ADR-004 cuando se usa Postgres

## Contexto
La cola en proceso (ADR-004) no admite varias réplicas: dos procesos que arrancan re-encolan los
mismos documentos y los procesan dos veces, gastando tokens el doble. Además, un fallo transitorio
de Anthropic (límite de uso, 529) dejaba el documento en `failed` hasta que alguien pulsara Reintentar.

## Decisión
- **pg-boss sobre el mismo Postgres** (esquema `pgboss`, configurable): no añade infraestructura y
  usa `FOR UPDATE SKIP LOCKED`, así que un trabajo lo toma una sola réplica.
- **Política `exclusive` con `singletonKey = documentId`**: como mucho un trabajo vivo (en cola, en
  reintento o activo) por documento. Re-encolar es idempotente, de modo que cada réplica puede
  ejecutar `resumeUnfinished()` al arrancar sin duplicar trabajo.
- **Reintentos solo de lo transitorio.** `IngestionWorker` (aplicación) decide el resultado:
  - `ProviderError.retryable` (429, 5xx, red; no credenciales ni petición inválida) y los errores
    no tipados (conexión a la BD, carreras entre réplicas) → `retry`;
  - errores de dominio (validación, negativa del modelo, sin credenciales) → `dead`, sin reintentos.
  Mientras quedan intentos, el documento sigue `pending` con el motivo ("Intento 2/4 fallido: …");
  solo pasa a `failed` cuando no se reintentará más ("… (tras 4 intentos)").
- **Backoff exponencial con jitter** (`INGEST_RETRY_DELAY_S` · 2ⁿ, tope `INGEST_RETRY_MAX_DELAY_S`):
  el de pg-boss en Postgres y `backoffDelayMs` (misma forma) en la cola en proceso.
- **Cola de muertos** `ingest-document-dead`: los trabajos descartados quedan 30 días para revisar o
  hacer *redrive*.
- **Réplicas caídas**: un trabajo activo más de `INGEST_JOB_TIMEOUT_S` se expira y lo reintenta otra
  réplica. El pipeline ya era re-ejecutable (limpia restos del intento anterior).
- **Roles**: `pnpm dev`/`start` sirve la API y procesa (`QUEUE_CONSUME=true`); con
  `QUEUE_CONSUME=false` la API solo encola, y `pnpm worker` / `start:worker` son réplicas sin HTTP.
  En `docker compose --profile app`: API + 2 workers (`--scale worker=N`).
- **Misma semántica en memoria**: `InProcessQueue` implementa el mismo puerto (un trabajo vivo por
  documento, reintentos con backoff, recuentos) para tests y para `STORAGE_DRIVER=memory`.

## Consecuencias
- `GET /api/queue` expone en cola / reintentando / activos / descartados; la UI lo muestra.
- `stats()`/`drain()` consultan la tabla `pgboss.job` porque los recuentos de pg-boss se cachean
  un minuto. Es acoplamiento al esquema interno de pg-boss; el test de integración lo vigila.
- Carreras entre réplicas sobre el grafo (dos documentos crean la misma entidad a la vez, o
  `pruneOrphans` borra una entidad recién creada por otra réplica) acaban en un error de
  restricción que se reintenta y se resuelve en el siguiente intento. No hay pérdida de datos,
  aunque sí un intento extra.
- El modelo de embeddings locales se carga en cada réplica (~120 MB de RAM por réplica).
