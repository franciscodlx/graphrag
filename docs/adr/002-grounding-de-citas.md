# ADR-002 — Toda relación necesita una cita literal verificada

**Estado:** aceptado

## Contexto
Un LLM extrae relaciones plausibles que el texto no dice. Si entran al grafo, las respuestas las
citarían con apariencia de rigor.

## Decisión
El extractor debe devolver, por relación, una cita copiada del fragmento. `groundExtraction`
(dominio, sin I/O) la acepta solo si aparece en el fragmento tras normalizar (acentos, mayúsculas,
comillas tipográficas, espacios) y si ambos extremos son entidades del mismo fragmento. Además, en la
respuesta, `resolveCitations` elimina cualquier etiqueta que no exista en el contexto entregado.

## Consecuencias
- Cada arista es auditable: relación → cita → fragmento → documento.
- Se pierden relaciones que el modelo parafrasea; se miden en `stats.ungroundedRelations`. Si el
  porcentaje fuese alto, la siguiente iteración sería un emparejamiento difuso acotado.
  → Hecho en ADR-007.
