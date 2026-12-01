/**
 * Algoritmo de Leiden (Traag, Waltman y van Eck, 2019) para detectar comunidades maximizando la
 * modularidad con parámetro de resolución γ. TypeScript puro, sin I/O y determinista: el orden
 * "aleatorio" sale de un generador con semilla fija, y el refinamiento elige siempre la mejor
 * fusión (la variante θ → 0 del artículo), así que reconstruir da siempre el mismo resultado.
 *
 * Cada iteración tiene tres fases:
 *   1. Movimiento local rápido: cada nodo pasa a la comunidad vecina que más mejora la calidad;
 *      solo se revisan de nuevo los vecinos de los nodos que se movieron.
 *   2. Refinamiento: dentro de cada comunidad, los nodos se agrupan solo con subconjuntos bien
 *      conectados. Es lo que distingue a Leiden de Louvain: garantiza comunidades conexas (Louvain
 *      puede producir comunidades internamente desconectadas).
 *   3. Agregación: cada subcomunidad refinada pasa a ser un nodo; la partición de partida del grafo
 *      agregado es la de la fase 1.
 * Termina cuando el movimiento local ya no agrupa nada.
 */

export interface WeightedEdge {
  readonly source: string;
  readonly target: string;
  readonly weight: number;
}

export interface LeidenOptions {
  /** γ: >1 da comunidades más pequeñas, <1 más grandes. */
  readonly resolution?: number;
  readonly seed?: number;
  readonly maxIterations?: number;
}

interface Graph {
  readonly n: number;
  /** Vecinos y pesos (simétrico; sin bucles: esos van en `selfLoop`). */
  readonly adj: readonly (readonly [number, number])[][];
  readonly selfLoop: readonly number[];
  /** Grado ponderado de cada nodo (un bucle cuenta dos veces). */
  readonly k: readonly number[];
  /** 2m: suma de los grados. */
  readonly twoM: number;
}

const EPSILON = 1e-12;

/** Partición de los nodos: devuelve un índice de comunidad por nodo (en el orden de `nodeIds`). */
export function leiden(
  nodeIds: readonly string[],
  edges: readonly WeightedEdge[],
  options: LeidenOptions = {},
): Map<string, number> {
  const { resolution = 1, seed = 42, maxIterations = 50 } = options;
  const nodes = [...new Set(nodeIds)].sort();
  const index = new Map(nodes.map((id, i) => [id, i]));
  let graph = buildGraph(nodes.length, edges, index);
  const result = new Map<string, number>();
  if (graph.twoM === 0) {
    nodes.forEach((id, i) => result.set(id, i));
    return result;
  }

  const random = mulberry32(seed);
  // Nodo original → nodo del grafo agregado actual.
  const toAggregate = nodes.map((_, i) => i);
  let partition = graph.adj.map((_, i) => i);

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    moveNodesFast(graph, partition, resolution, random);
    if (countDistinct(partition) === graph.n) break;
    const refined = refine(graph, partition, resolution, random);
    // Si el refinamiento no agrupa nada, agregar daría el mismo grafo: no hay más que hacer.
    if (countDistinct(refined) === graph.n) break;
    const { aggregate, nodeOf } = aggregateGraph(graph, refined);
    // Partición de partida en el grafo agregado: la comunidad (no refinada) de cada subcomunidad.
    const next = new Array<number>(aggregate.n).fill(0);
    for (let v = 0; v < graph.n; v++) next[nodeOf[v] ?? 0] = partition[v] ?? 0;
    for (let i = 0; i < toAggregate.length; i++) toAggregate[i] = nodeOf[toAggregate[i] ?? 0] ?? 0;
    graph = aggregate;
    partition = relabel(next);
  }

  const final = relabel(toAggregate.map((a) => partition[a] ?? 0));
  nodes.forEach((id, i) => result.set(id, final[i] ?? 0));
  return result;
}

/**
 * Modularidad generalizada Q = Σ_c [ L_c/m − γ (K_c / 2m)² ], con L_c el peso interno de la
 * comunidad y K_c la suma de grados. Sirve para medir y comparar particiones.
 */
export function modularity(
  nodeIds: readonly string[],
  edges: readonly WeightedEdge[],
  partition: ReadonlyMap<string, number>,
  resolution = 1,
): number {
  const nodes = [...new Set(nodeIds)].sort();
  const index = new Map(nodes.map((id, i) => [id, i]));
  const g = buildGraph(nodes.length, edges, index);
  if (g.twoM === 0) return 0;
  const internal = new Map<number, number>();
  const total = new Map<number, number>();
  for (let v = 0; v < g.n; v++) {
    const c = partition.get(nodes[v] ?? '') ?? -1 - v;
    total.set(c, (total.get(c) ?? 0) + (g.k[v] ?? 0));
    internal.set(c, (internal.get(c) ?? 0) + 2 * (g.selfLoop[v] ?? 0));
    for (const [u, w] of g.adj[v] ?? []) {
      if ((partition.get(nodes[u] ?? '') ?? -1 - u) === c) internal.set(c, (internal.get(c) ?? 0) + w);
    }
  }
  let q = 0;
  for (const [c, k] of total) q += (internal.get(c) ?? 0) / g.twoM - resolution * (k / g.twoM) ** 2;
  return q;
}

function buildGraph(n: number, edges: readonly WeightedEdge[], index: ReadonlyMap<string, number>): Graph {
  const maps = Array.from({ length: n }, () => new Map<number, number>());
  const selfLoop = new Array<number>(n).fill(0);
  for (const { source, target, weight } of edges) {
    const a = index.get(source);
    const b = index.get(target);
    if (a === undefined || b === undefined || !(weight > 0)) continue;
    if (a === b) {
      selfLoop[a] = (selfLoop[a] ?? 0) + weight;
      continue;
    }
    addWeight(maps, a, b, weight);
    addWeight(maps, b, a, weight);
  }
  return fromMaps(maps, selfLoop);
}

function addWeight(maps: readonly Map<number, number>[], from: number, to: number, weight: number): void {
  const map = maps[from];
  if (map) map.set(to, (map.get(to) ?? 0) + weight);
}

function fromMaps(maps: readonly Map<number, number>[], selfLoop: number[]): Graph {
  // Vecinos ordenados por índice: el recorrido no depende del orden de inserción.
  const adj = maps.map((m) => [...m].sort((x, y) => x[0] - y[0]));
  const k = adj.map((list, v) => list.reduce((s, [, w]) => s + w, 0) + 2 * (selfLoop[v] ?? 0));
  return { n: adj.length, adj, selfLoop, k, twoM: k.reduce((s, x) => s + x, 0) };
}

/** Fase 1: movimiento local con cola (solo se revisitan vecinos de nodos que cambiaron). */
function moveNodesFast(g: Graph, partition: number[], gamma: number, random: () => number): void {
  const sigma = new Array<number>(g.n).fill(0);
  for (let v = 0; v < g.n; v++) sigma[partition[v] ?? 0] = (sigma[partition[v] ?? 0] ?? 0) + (g.k[v] ?? 0);
  const empty: number[] = [];
  for (let c = g.n - 1; c >= 0; c--) if ((sigma[c] ?? 0) === 0) empty.push(c);

  const queue = shuffle(
    g.adj.map((_, i) => i),
    random,
  );
  const queued = new Array<boolean>(g.n).fill(true);
  const weightTo = new Array<number>(g.n).fill(0);
  let head = 0;

  while (head < queue.length) {
    const v = queue[head++] ?? 0;
    queued[v] = false;
    const kv = g.k[v] ?? 0;
    const current = partition[v] ?? 0;

    const touched: number[] = [];
    for (const [u, w] of g.adj[v] ?? []) {
      const c = partition[u] ?? 0;
      if ((weightTo[c] ?? 0) === 0) touched.push(c);
      weightTo[c] = (weightTo[c] ?? 0) + w;
    }

    sigma[current] = (sigma[current] ?? 0) - kv;
    let best = current;
    let bestGain = (weightTo[current] ?? 0) - (gamma * kv * (sigma[current] ?? 0)) / g.twoM;
    for (const c of touched) {
      const gain = (weightTo[c] ?? 0) - (gamma * kv * (sigma[c] ?? 0)) / g.twoM;
      if (gain > bestGain + EPSILON) {
        best = c;
        bestGain = gain;
      }
    }
    // Quedarse solo (comunidad vacía) tiene ganancia 0.
    if (bestGain < -EPSILON) {
      if ((sigma[current] ?? 0) === 0) best = current;
      else {
        const fresh = empty.pop();
        if (fresh !== undefined) best = fresh;
      }
    }
    sigma[best] = (sigma[best] ?? 0) + kv;
    for (const c of touched) weightTo[c] = 0;

    if (best !== current) {
      partition[v] = best;
      if ((sigma[current] ?? 0) === 0) empty.push(current);
      const at = empty.indexOf(best);
      if (at >= 0) empty.splice(at, 1);
      for (const [u] of g.adj[v] ?? []) {
        if (!queued[u] && partition[u] !== best) {
          queued[u] = true;
          queue.push(u);
        }
      }
    }
  }
}

/**
 * Fase 2: dentro de cada comunidad, parte de singletons y fusiona cada nodo bien conectado con la
 * subcomunidad bien conectada que más mejora la calidad. "Bien conectado" (γ-conexo):
 * w(S, C∖S) ≥ γ·K_S·(K_C − K_S)/2m.
 */
function refine(g: Graph, partition: readonly number[], gamma: number, random: () => number): number[] {
  const refined = g.adj.map((_, i) => i);
  const sigma = [...g.k];
  const size = new Array<number>(g.n).fill(1);
  const members = new Map<number, number[]>();
  for (let v = 0; v < g.n; v++) {
    const c = partition[v] ?? 0;
    const list = members.get(c);
    if (list) list.push(v);
    else members.set(c, [v]);
  }
  const communityWeight = new Map<number, number>();
  for (let v = 0; v < g.n; v++) {
    const c = partition[v] ?? 0;
    communityWeight.set(c, (communityWeight.get(c) ?? 0) + (g.k[v] ?? 0));
  }
  // w(S, C∖S) de cada subcomunidad refinada S (al principio, singletons).
  const external = g.adj.map((list, v) =>
    list.reduce((s, [u, w]) => (partition[u] === partition[v] ? s + w : s), 0),
  );
  const weightTo = new Array<number>(g.n).fill(0);

  for (const [c, nodesOfC] of [...members].sort((a, b) => a[0] - b[0])) {
    const kC = communityWeight.get(c) ?? 0;
    for (const v of shuffle([...nodesOfC], random)) {
      const own = refined[v] ?? v;
      if ((size[own] ?? 0) > 1) continue; // solo se mueven nodos que siguen solos
      const kv = g.k[v] ?? 0;
      const wvC = external[v] ?? 0;
      if (wvC < (gamma * kv * (kC - kv)) / g.twoM - EPSILON) continue;

      const touched: number[] = [];
      for (const [u, w] of g.adj[v] ?? []) {
        if (partition[u] !== c || u === v) continue;
        const s = refined[u] ?? u;
        if ((weightTo[s] ?? 0) === 0) touched.push(s);
        weightTo[s] = (weightTo[s] ?? 0) + w;
      }
      let best = own;
      let bestGain = 0;
      for (const s of touched) {
        if (s === own) continue;
        const ks = sigma[s] ?? 0;
        const wellConnected = (external[s] ?? 0) >= (gamma * ks * (kC - ks)) / g.twoM - EPSILON;
        const gain = (weightTo[s] ?? 0) - (gamma * kv * ks) / g.twoM;
        if (wellConnected && gain > bestGain + EPSILON) {
          best = s;
          bestGain = gain;
        }
      }
      if (best !== own) {
        const wvs = weightTo[best] ?? 0;
        refined[v] = best;
        sigma[best] = (sigma[best] ?? 0) + kv;
        sigma[own] = 0;
        size[best] = (size[best] ?? 0) + 1;
        size[own] = 0;
        // Las aristas v–S pasan a ser internas; el resto de las de v hacia C quedan externas.
        external[best] = (external[best] ?? 0) + wvC - 2 * wvs;
      }
      for (const s of touched) weightTo[s] = 0;
    }
  }
  return refined;
}

/** Fase 3: un nodo por subcomunidad refinada; las aristas internas pasan a ser bucles. */
function aggregateGraph(g: Graph, refined: readonly number[]): { aggregate: Graph; nodeOf: number[] } {
  const nodeOf = relabel(refined);
  const n = nodeOf.reduce((max, x) => Math.max(max, x), -1) + 1;
  const maps = Array.from({ length: n }, () => new Map<number, number>());
  const selfLoop = new Array<number>(n).fill(0);
  for (let v = 0; v < g.n; v++) {
    const a = nodeOf[v] ?? 0;
    selfLoop[a] = (selfLoop[a] ?? 0) + (g.selfLoop[v] ?? 0);
    for (const [u, w] of g.adj[v] ?? []) {
      const b = nodeOf[u] ?? 0;
      // Cada arista no dirigida aparece dos veces (desde v y desde u).
      if (a === b) selfLoop[a] = (selfLoop[a] ?? 0) + w / 2;
      else addWeight(maps, a, b, w);
    }
  }
  return { aggregate: fromMaps(maps, selfLoop), nodeOf };
}

/** Renumera etiquetas a 0..k−1 por orden de primera aparición (determinista). */
function relabel(labels: readonly number[]): number[] {
  const map = new Map<number, number>();
  return labels.map((l) => {
    let id = map.get(l);
    if (id === undefined) {
      id = map.size;
      map.set(l, id);
    }
    return id;
  });
}

function countDistinct(labels: readonly number[]): number {
  return new Set(labels).size;
}

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}

/** PRNG pequeño y con semilla: el mismo grafo da siempre la misma partición. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
