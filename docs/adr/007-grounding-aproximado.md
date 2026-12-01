# ADR-007 — Grounding aproximado de citas, acotado

**Estado:** aceptado · relaja ADR-002 en un caso concreto

## Contexto
ADR-002 exige que la cita de cada relación aparezca literalmente en el fragmento. En la práctica el
modelo a veces copia casi bien: omite un artículo ("contrato con Sensoria firmado por…" frente a
"contrato con Sensoria **fue** firmado por…"), cambia un plural o introduce una errata. Esas
relaciones son correctas y se perdían (`stats.ungroundedRelations`).

## Decisión
Si la cita no aparece literal, `fuzzyFindQuote` (dominio, sin I/O) la alinea palabra a palabra
contra el tramo más parecido del fragmento (alineación semiglobal; sustitución 0 si igual, 0.5 si
casi igual —≥80 % de caracteres en palabras de ≥5 letras—, 1 si distinta; inserción/borrado 1).
Se acepta solo si:

- la cita tiene al menos 4 palabras;
- similitud = 1 − coste/palabras de la cita ≥ `GROUNDING_MIN_SIMILARITY` (0.85 por defecto, 1 la desactiva);
- los **números** del tramo y de la cita coinciden exactamente (`3 de marzo` ≠ `4 de marzo`);
- las **negaciones** coinciden (`no`, `nunca`, `ni`, `sin`, `jamás`, `tampoco`, `not`, `never`, `without`).

Lo que se guarda como evidencia es **el tramo literal del documento**, nunca la paráfrasis del modelo,
junto con su similitud (`relation_evidence.similarity`, migración `002`). La UI marca esas citas como
"cita aproximada · N %". `resolveCitations` no cambia.

## Consecuencias
- Toda evidencia sigue siendo texto real del documento: la auditabilidad de ADR-002 se mantiene.
- Se recuperan relaciones antes descartadas; se cuentan en `stats.fuzzyGroundedRelations`.
- Riesgo residual: una cita casi idéntica que cambie el sentido con una palabra no numérica ni
  negativa (p. ej. "compró" ↔ "vendió" cuesta 1 sustitución). Con ≥4 palabras y umbral 0.85, una
  cita de menos de 7 palabras no admite ninguna sustitución completa; las largas sí admiten una.
  Si preocupa, subir el umbral o fijar 1.
- Coste O(palabras de la cita × palabras del fragmento) por relación descartada: despreciable.
