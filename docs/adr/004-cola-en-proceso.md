# ADR-004 — Cola de ingesta en proceso con estado durable en la base de datos

**Estado:** aceptado (revisar al escalar a varias réplicas)

## Contexto
La ingesta tarda (una llamada al LLM por fragmento). La API debe responder enseguida.

## Decisión
`POST /documents` persiste el documento como `pending` y lo encola en `InProcessQueue` (FIFO,
concurrencia acotada, sin duplicados). El estado vive en `documents.status`; al arrancar se re-encolan
`pending/processing`, y el pipeline es re-ejecutable porque limpia restos del intento anterior.

## Consecuencias
- Sin infraestructura extra y sin pérdida de trabajos ante reinicios.
- Con varias réplicas dos procesos podrían tomar el mismo documento: el reemplazo natural es una cola
  externa (pg-boss con `SKIP LOCKED`, SQS) detrás del mismo puerto `IngestionQueue`.
