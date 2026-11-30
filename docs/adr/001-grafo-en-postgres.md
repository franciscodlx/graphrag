# ADR-001 — El grafo vive en PostgreSQL junto a pgvector

**Estado:** aceptado

## Contexto
GraphRAG necesita búsqueda vectorial, búsqueda léxica y recorridos de grafo de pocos saltos. La
opción clásica es una base de grafos (Neo4j) + un vector store, lo que duplica infraestructura,
consistencia y copias de seguridad.

## Decisión
Un único PostgreSQL con pgvector: tablas `entities` / `relations` / `relation_evidence` con índices
por extremo, y recorridos BFS acotados (`maxHops ≤ 3`, una consulta por nivel). Borrados en cascada
desde `documents` mantienen la integridad referencial del grafo.

## Consecuencias
- Una sola dependencia operativa, transacciones y backups comunes; joins directos entre grafo,
  fragmentos y documentos para devolver la evidencia.
- Recorridos profundos o algoritmos de grafo complejos (centralidad, caminos ponderados) serían más
  naturales en una base de grafos. Si se necesitan, el puerto `GraphRepository` permite añadir un
  adaptador (Neo4j, Apache AGE) sin tocar los casos de uso.
