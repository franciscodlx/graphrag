# ADR-005 — Comunidades por propagación de etiquetas determinista

**Estado:** reemplazado por ADR-010 (Leiden jerárquico)

## Contexto
La búsqueda global de GraphRAG resume "temas" del corpus agrupando entidades. La referencia
(Microsoft GraphRAG) usa Leiden jerárquico.

## Decisión
Propagación de etiquetas ponderada, con orden fijo y desempate por etiqueta, en el dominio (TS puro,
testeable). Se resumen como mucho 40 comunidades (≥3 entidades) con esfuerzo bajo.

## Consecuencias
- Resultados reproducibles y sin dependencias nativas.
- Menor calidad de particionado que Leiden en grafos grandes y sin jerarquía; la reconstrucción es
  manual (`POST /api/communities/rebuild`). Evolución: Leiden jerárquico + reconstrucción incremental.
