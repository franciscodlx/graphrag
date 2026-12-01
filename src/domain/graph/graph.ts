/** Modelo del grafo de conocimiento. Toda relación existe porque al menos una cita la respalda. */

export interface Entity {
  readonly id: string;
  /** Clave canónica única (ver `canonicalEntityKey`). */
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly description: string;
  readonly aliases: readonly string[];
}

export interface Relation {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly type: string;
  readonly description: string;
  /** Nº de fragmentos que la respaldan: más evidencia independiente ⇒ más peso. */
  readonly weight: number;
}

/** Cita literal que respalda una relación, con su procedencia exacta. */
export interface Evidence {
  readonly relationId: string;
  readonly chunkId: string;
  readonly documentId: string;
  readonly documentTitle: string;
  readonly quote: string;
  /** 1 = cita literal; <1 = aproximada (la cita sigue siendo texto literal del fragmento). */
  readonly similarity: number;
}

export interface RelationWithEvidence extends Relation {
  readonly evidence: readonly Evidence[];
}

/** Subgrafo alcanzado desde unas entidades semilla. `depth` = saltos desde la semilla más cercana. */
export interface Subgraph {
  readonly entities: readonly (Entity & { readonly depth: number })[];
  readonly relations: readonly RelationWithEvidence[];
}

export interface Community {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly entityIds: readonly string[];
  /** Importancia relativa (tamaño + densidad); sirve para ordenar en búsqueda global. */
  readonly rank: number;
  /** 0 = comunidades más amplias; cada nivel subdivide las grandes del anterior (ADR-010). */
  readonly level: number;
  readonly parentId: string | null;
}

export const EMPTY_SUBGRAPH: Subgraph = { entities: [], relations: [] };
