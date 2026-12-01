# ADR-010 — Comunidades jerárquicas con Leiden

**Estado:** aceptado · reemplaza a ADR-005

## Contexto
ADR-005 usaba propagación de etiquetas: rápida y determinista, pero sin jerarquía y con
particiones peores que Leiden en grafos grandes. La búsqueda global de GraphRAG necesita dos
cosas: temas amplios para preguntas muy generales y subtemas concretos para las intermedias.

## Decisión
- **Leiden en el dominio** (`domain/graph/leiden.ts`), en TypeScript puro y sin dependencias
  nativas. Optimiza la modularidad con resolución γ (`COMMUNITY_RESOLUTION`) en tres fases:
  movimiento local rápido con cola, refinamiento que solo fusiona subconjuntos bien conectados
  (garantiza comunidades conexas, a diferencia de Louvain) y agregación.
  - Determinista: el orden aleatorio sale de un PRNG con semilla fija y el refinamiento elige
    siempre la mejor fusión (variante θ → 0 del artículo). El mismo grafo da siempre la misma
    jerarquía, sea cual sea el orden de nodos y aristas.
- **Jerarquía como en Microsoft GraphRAG**: Leiden sobre todo el grafo da el nivel 0; cada
  comunidad con más de `COMMUNITY_MAX_CLUSTER_SIZE` entidades se vuelve a particionar en su
  subgrafo inducido (niveles 1, 2…, hasta `COMMUNITY_MAX_LEVELS`). Se descartan las de menos de 3
  entidades.
- **Resúmenes de abajo arriba**: primero el nivel más profundo; cada padre recibe los informes de
  sus hijos, más sus entidades más conectadas y sus relaciones principales, y los sintetiza en un
  tema más amplio.
- **Presupuesto**: `COMMUNITY_MAX_REPORTS` llamadas al LLM en total. Si no llegan para todas, se
  priorizan los niveles altos y, dentro de cada nivel, el rango (tamaño + aristas internas). Así
  toda comunidad guardada tiene a su padre guardado.
- **Datos**: `communities.level` y `communities.parent_id` (migración `003`, FK en cascada).
- **Consulta global por nivel**: `communityLevel` en la API, `--level` en `pnpm ask` y un selector
  en la UI. Sin nivel se busca en todos y gana el informe más parecido a la pregunta. Si se pide un
  nivel que no existe, se usan todos y se avisa con una nota.

## Consecuencias
- Rendimiento medido: 5.000 nodos y 40.000 aristas en ~40 ms. En grafos con comunidades
  plantadas recupera la partición real (pureza 1,0 y la misma modularidad); hay tests de ello.
- Más llamadas al LLM al reconstruir (una por comunidad de cada nivel), acotadas por el presupuesto.
- La reconstrucción sigue siendo completa y manual (`POST /api/communities/rebuild`). Una
  reconstrucción incremental queda pendiente.
