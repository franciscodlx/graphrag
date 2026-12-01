import { leiden, type WeightedEdge } from './leiden.js';

export type { WeightedEdge };

/**
 * Comunidad de la jerarquía. Nivel 0 = las más amplias (temas del corpus); cada nivel siguiente
 * subdivide las comunidades del anterior que superan `maxClusterSize` (como el Leiden jerárquico
 * de Microsoft GraphRAG).
 */
export interface DetectedCommunity {
  /** Clave estable dentro de una detección: "2", "2.0", "2.0.1" (la ruta en el árbol). */
  readonly key: string;
  readonly level: number;
  readonly parentKey: string | null;
  /** Ordenados. */
  readonly members: readonly string[];
  /** Aristas con ambos extremos dentro: miden la cohesión y sirven para ordenar. */
  readonly internalEdges: number;
}

export interface HierarchyOptions {
  readonly resolution?: number;
  /** Las comunidades más grandes se subdividen en el nivel siguiente. */
  readonly maxClusterSize?: number;
  readonly maxLevels?: number;
  /** Las comunidades más pequeñas (p. ej. entidades sueltas) se descartan. */
  readonly minSize?: number;
  readonly seed?: number;
}

/** Detección jerárquica con Leiden. Determinista: mismo grafo ⇒ misma jerarquía. */
export function detectCommunityHierarchy(
  nodeIds: readonly string[],
  edges: readonly WeightedEdge[],
  options: HierarchyOptions = {},
): DetectedCommunity[] {
  const { resolution = 1, maxClusterSize = 10, maxLevels = 3, minSize = 2, seed = 42 } = options;
  const known = new Set(nodeIds);
  const clean = edges.filter((e) => e.source !== e.target && known.has(e.source) && known.has(e.target));
  const result: DetectedCommunity[] = [];

  const split = (members: readonly string[], level: number, parentKey: string | null): void => {
    const inside = new Set(members);
    const subEdges =
      parentKey === null ? clean : clean.filter((e) => inside.has(e.source) && inside.has(e.target));
    const partition = leiden(members, subEdges, { resolution, seed });
    const groups = new Map<number, string[]>();
    for (const [node, c] of partition) {
      const list = groups.get(c);
      if (list) list.push(node);
      else groups.set(c, [node]);
    }
    const kept = [...groups.values()]
      .filter((g) => g.length >= minSize)
      .map((g) => g.sort())
      .sort((a, b) => b.length - a.length || (a[0] ?? '').localeCompare(b[0] ?? ''));
    // Una subdivisión que deja un único grupo no aporta un nivel nuevo.
    if (parentKey !== null && kept.length < 2) return;

    kept.forEach((group, i) => {
      const key = parentKey === null ? String(i) : `${parentKey}.${i}`;
      const set = new Set(group);
      const internalEdges = subEdges.filter((e) => set.has(e.source) && set.has(e.target)).length;
      result.push({ key, level, parentKey, members: group, internalEdges });
      if (group.length > maxClusterSize && level + 1 < maxLevels) split(group, level + 1, key);
    });
  };

  split([...known].sort(), 0, null);
  return result.sort((a, b) => a.level - b.level || a.key.localeCompare(b.key, 'en', { numeric: true }));
}
