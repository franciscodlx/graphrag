# ADR-006 — Evaluación offline con scorers deterministas y juez opcional

**Estado:** aceptada · **Fecha:** 2026-11-30

## Contexto

"El grafo responde mejor que el RAG híbrido" era una intuición. Para mejorar recuperación,
ranking o prompts sin romper nada hace falta medirlo de forma repetible y barata.

## Decisión

- Dataset JSONL versionado (`evals/*.jsonl`). Cada caso: `id`, `question`, `category`
  (`single-hop` · `multi-hop` · `thematic` · `unanswerable`), `answerable`, `facts` (lista de hechos;
  cada hecho, lista de alternativas) y `sources` (fragmentos de título de documento).
- Scorers **deterministas** en el dominio (`domain/evaluation`), sobre texto normalizado:
  - *fact recall*: hechos presentes en la respuesta;
  - *source recall*: documentos esperados entre los que respaldan las citas (evidencias de
    relaciones y fragmentos citados);
  - *citation validity*: citas válidas / emitidas (las inventadas ya se eliminan, pero penalizan);
  - casos sin respuesta: solo pasan si el sistema declara contexto insuficiente.
- **Juez LLM opcional** (`--judge`, puerto `AnswerJudge`): cuenta afirmaciones y cuántas respaldan
  las piezas citadas → *faithfulness*. Pide recuentos enteros en vez de una nota para que sea más
  estable.
- Un caso pasa si cumple umbrales (hechos 100 %, fuentes ≥ 50 %, fidelidad ≥ 80 % si hay juez).
- El primer modo es la línea base; el informe da victorias/derrotas caso a caso, deltas y
  desglose por categoría. `--gate modo:umbral` convierte la evaluación en una puerta de CI.
- Un error en un caso no aborta la evaluación: cuenta como no superado y queda en el informe.

## Consecuencias

- Coste: una pregunta por caso y modo (+1 llamada de juez). 13 casos × 2 modos ≈ 26 llamadas.
- Los hechos por coincidencia de texto pueden dar falsos negativos si la respuesta parafrasea
  (p. ej. "cuatro mil" vs "4.000"): se mitiga con alternativas por hecho.
- Si el dataset crece o se comparte con otros proyectos, encaja exportarlo al formato de
  `ai/agent-evals`.
