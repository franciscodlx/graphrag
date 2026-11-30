export interface WeightedEdge {
  readonly source: string;
  readonly target: string;
  readonly weight: number;
}

export interface DetectedCommunity {
  readonly members: readonly string[];
  /** Aristas internas: mide la cohesión, sirve para ordenar. */
  readonly internalEdges: number;
}

/**
 * Detección de comunidades por propagación de etiquetas ponderada, determinista (orden fijo de
 * nodos y desempate por etiqueta menor) para que reconstruir dé siempre el mismo resultado.
 * Es O(iteraciones · aristas): suficiente para grafos de decenas de miles de aristas. Si el grafo
 * crece mucho más, el reemplazo natural es Leiden (ver ADR-005).
 */
export function detectCommunities(
  nodeIds: readonly string[],
  edges: readonly WeightedEdge[],
  options: { maxIterations?: number; minSize?: number } = {},
): DetectedCommunity[] {
  const { maxIterations = 25, minSize = 2 } = options;
  const nodes = [...new Set(nodeIds)].sort();
  const adjacency = new Map<string, Map<string, number>>(nodes.map((n) => [n, new Map()]));

  for (const { source, target, weight } of edges) {
    if (source === target) continue;
    const a = adjacency.get(source);
    const b = adjacency.get(target);
    if (!a || !b) continue;
    a.set(target, (a.get(target) ?? 0) + weight);
    b.set(source, (b.get(source) ?? 0) + weight);
  }

  const label = new Map(nodes.map((n) => [n, n]));
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let changed = false;
    for (const node of nodes) {
      const best = dominantLabel(adjacency.get(node) ?? new Map(), label);
      if (best !== null && best !== label.get(node)) {
        label.set(node, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const groups = new Map<string, string[]>();
  for (const node of nodes) {
    const l = label.get(node) ?? node;
    groups.set(l, [...(groups.get(l) ?? []), node]);
  }

  return [...groups.values()]
    .filter((members) => members.length >= minSize)
    .map((members) => {
      const set = new Set(members);
      const internalEdges = edges.filter((e) => set.has(e.source) && set.has(e.target)).length;
      return { members, internalEdges };
    })
    .sort((a, b) => b.members.length - a.members.length || b.internalEdges - a.internalEdges);
}

function dominantLabel(
  neighbors: ReadonlyMap<string, number>,
  label: ReadonlyMap<string, string>,
): string | null {
  const scores = new Map<string, number>();
  for (const [neighbor, weight] of neighbors) {
    const l = label.get(neighbor);
    if (l !== undefined) scores.set(l, (scores.get(l) ?? 0) + weight);
  }
  let best: string | null = null;
  let bestScore = -Infinity;
  for (const [l, score] of [...scores].sort(([a], [b]) => a.localeCompare(b))) {
    if (score > bestScore) {
      best = l;
      bestScore = score;
    }
  }
  return best;
}
