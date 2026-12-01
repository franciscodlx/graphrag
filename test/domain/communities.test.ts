import { describe, expect, it } from 'vitest';
import { detectCommunityHierarchy } from '../../src/domain/graph/community-detection.js';
import { leiden, modularity, type WeightedEdge } from '../../src/domain/graph/leiden.js';

/** PRNG con semilla para generar grafos de prueba reproducibles. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Anillo de `count` cliques de `size` nodos unidos por una arista: el caso clásico de Leiden/Louvain. */
function ringOfCliques(count: number, size: number): { nodes: string[]; edges: WeightedEdge[] } {
  const nodes: string[] = [];
  const edges: WeightedEdge[] = [];
  for (let c = 0; c < count; c++) {
    for (let i = 0; i < size; i++) nodes.push(`c${c}-${i}`);
    for (let i = 0; i < size; i++) {
      for (let j = i + 1; j < size; j++)
        edges.push({ source: `c${c}-${i}`, target: `c${c}-${j}`, weight: 1 });
    }
    edges.push({ source: `c${c}-0`, target: `c${(c + 1) % count}-1`, weight: 1 });
  }
  return { nodes, edges };
}

/** Grafo con `blocks` comunidades plantadas: `pIn` de las aristas caen dentro de su bloque. */
function planted(n: number, blocks: number, edgeCount: number, pIn: number, seed = 1) {
  const random = seeded(seed);
  const size = n / blocks;
  const nodes = Array.from({ length: n }, (_, i) => `v${i}`);
  const edges: WeightedEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const a = Math.floor(random() * n);
    const b =
      random() < pIn ? Math.floor(a / size) * size + Math.floor(random() * size) : Math.floor(random() * n);
    if (a !== b) edges.push({ source: `v${a}`, target: `v${b}`, weight: 1 });
  }
  const truth = new Map(nodes.map((id, i) => [id, Math.floor(i / size)]));
  return { nodes, edges, truth };
}

const groupsOf = (partition: ReadonlyMap<string, number>): string[][] => {
  const groups = new Map<number, string[]>();
  for (const [node, c] of partition) groups.set(c, [...(groups.get(c) ?? []), node]);
  return [...groups.values()].map((g) => g.sort()).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
};

describe('Leiden', () => {
  it('separa un anillo de cliques en una comunidad por clique', () => {
    const { nodes, edges } = ringOfCliques(8, 5);
    const groups = groupsOf(leiden(nodes, edges));
    expect(groups).toHaveLength(8);
    for (const g of groups) expect(new Set(g.map((id) => id.split('-')[0]))).toHaveProperty('size', 1);
  });

  it('recupera comunidades plantadas con la modularidad de la partición real', () => {
    const { nodes, edges, truth } = planted(2000, 20, 16_000, 0.85);
    const partition = leiden(nodes, edges);
    const q = modularity(nodes, edges, partition);
    expect(q).toBeGreaterThanOrEqual(modularity(nodes, edges, truth) - 1e-9);
    // Pureza: cada comunidad encontrada coincide con un único bloque plantado.
    for (const g of groupsOf(partition).filter((x) => x.length > 1)) {
      expect(new Set(g.map((id) => truth.get(id)))).toHaveProperty('size', 1);
    }
  });

  it('es determinista e independiente del orden de nodos y aristas', () => {
    const { nodes, edges } = planted(300, 6, 1500, 0.8, 7);
    const first = groupsOf(leiden(nodes, edges));
    const second = groupsOf(leiden([...nodes].reverse(), [...edges].reverse()));
    expect(second).toEqual(first);
  });

  it('produce comunidades conexas (la garantía que Louvain no da)', () => {
    const { nodes, edges } = planted(600, 10, 2500, 0.7, 3);
    const adjacency = new Map<string, string[]>();
    for (const e of edges) {
      adjacency.set(e.source, [...(adjacency.get(e.source) ?? []), e.target]);
      adjacency.set(e.target, [...(adjacency.get(e.target) ?? []), e.source]);
    }
    for (const group of groupsOf(leiden(nodes, edges))) {
      const inside = new Set(group);
      const seen = new Set([group[0]]);
      const stack = [group[0] ?? ''];
      while (stack.length) {
        for (const next of adjacency.get(stack.pop() ?? '') ?? []) {
          if (inside.has(next) && !seen.has(next)) {
            seen.add(next);
            stack.push(next);
          }
        }
      }
      expect(seen.size).toBe(group.length);
    }
  });

  it('la resolución controla el tamaño: γ alto ⇒ más comunidades', () => {
    const { nodes, edges } = planted(400, 4, 3000, 0.9, 11);
    const coarse = new Set(leiden(nodes, edges, { resolution: 0.5 }).values()).size;
    const fine = new Set(leiden(nodes, edges, { resolution: 4 }).values()).size;
    expect(fine).toBeGreaterThan(coarse);
  });

  it('ignora aristas a nodos desconocidos y pesos no positivos; nodos aislados quedan solos', () => {
    const partition = leiden(
      ['a', 'b', 'c', 'solo'],
      [
        { source: 'a', target: 'b', weight: 1 },
        { source: 'b', target: 'c', weight: 1 },
        { source: 'a', target: 'zz', weight: 5 },
        { source: 'a', target: 'c', weight: 0 },
      ],
    );
    expect(partition.get('a')).toBe(partition.get('b'));
    expect(partition.get('solo')).not.toBe(partition.get('a'));
  });

  it('escala: 5.000 nodos y 40.000 aristas en menos de 2 s', () => {
    const { nodes, edges } = planted(5000, 50, 40_000, 0.85, 5);
    const started = performance.now();
    leiden(nodes, edges);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('jerarquía de comunidades', () => {
  it('subdivide las comunidades grandes en el nivel siguiente, con padres coherentes', () => {
    // 4 grupos grandes débilmente unidos; cada uno son 3 cliques de 5 bien unidos entre sí.
    const nodes: string[] = [];
    const edges: WeightedEdge[] = [];
    for (let g = 0; g < 4; g++) {
      const ring = ringOfCliques(3, 5);
      nodes.push(...ring.nodes.map((n) => `g${g}${n}`));
      edges.push(
        ...ring.edges.map((e) => ({ ...e, source: `g${g}${e.source}`, target: `g${g}${e.target}` })),
      );
      edges.push({ source: `g${g}c0-0`, target: `g${g}c2-3`, weight: 1 });
      edges.push({ source: `g${g}c1-2`, target: `g${g}c2-4`, weight: 1 });
      edges.push({ source: `g${g}c0-2`, target: `g${(g + 1) % 4}c0-3`, weight: 0.2 });
    }
    const hierarchy = detectCommunityHierarchy(nodes, edges, { maxClusterSize: 10, resolution: 0.5 });
    const byKey = new Map(hierarchy.map((c) => [c.key, c]));
    const level0 = hierarchy.filter((c) => c.level === 0);
    const level1 = hierarchy.filter((c) => c.level === 1);
    expect(level0.length).toBeGreaterThanOrEqual(2);
    expect(level1.length).toBeGreaterThan(0);
    for (const child of level1) {
      const parent = byKey.get(child.parentKey ?? '');
      expect(parent?.level).toBe(0);
      expect(parent?.members.length).toBeGreaterThan(10);
      for (const m of child.members) expect(parent?.members).toContain(m);
    }
    // Las comunidades de nivel 0 no se solapan.
    const all = level0.flatMap((c) => c.members);
    expect(new Set(all).size).toBe(all.length);
    expect(
      detectCommunityHierarchy([...nodes].reverse(), edges, { maxClusterSize: 10, resolution: 0.5 }),
    ).toEqual(hierarchy);
  });

  it('respeta maxLevels y descarta comunidades por debajo de minSize', () => {
    const { nodes, edges } = planted(300, 3, 2000, 0.9, 2);
    const flat = detectCommunityHierarchy([...nodes, 'solo'], edges, { maxClusterSize: 10, maxLevels: 1 });
    expect(flat.every((c) => c.level === 0 && c.parentKey === null)).toBe(true);
    expect(flat.flatMap((c) => c.members)).not.toContain('solo');
  });
});
