import { detectCommunityHierarchy, type DetectedCommunity } from '../../domain/graph/community-detection.js';
import { type Community } from '../../domain/graph/graph.js';
import { type CommunityReport, type CommunitySummarizer, type Embedder } from '../ports/ai.js';
import { type CommunityRepository, type GraphRepository } from '../ports/repositories.js';
import { type IdGenerator, type Logger } from '../ports/system.js';
import { mapWithConcurrency } from '../shared/concurrency.js';

export interface BuildCommunitiesSettings {
  readonly minSize: number;
  /** Tope total de comunidades a resumir (todos los niveles): cada resumen es una llamada al LLM. */
  readonly maxCommunities: number;
  readonly relationsPerCommunity: number;
  /** Entidades que se pasan al resumen de una comunidad grande (las de más grado). */
  readonly entitiesPerCommunity: number;
  readonly concurrency: number;
  /** Leiden: γ > 1 ⇒ comunidades más pequeñas. */
  readonly resolution: number;
  /** Las comunidades con más entidades se subdividen en el nivel siguiente. */
  readonly maxClusterSize: number;
  readonly maxLevels: number;
}

export interface BuildCommunitiesResult {
  readonly communities: number;
  readonly detected: number;
  /** Comunidades resumidas por nivel: `[nivel0, nivel1, …]`. */
  readonly levels: readonly number[];
}

/**
 * Detecta la jerarquía de comunidades con Leiden y genera un informe por comunidad (ADR-010).
 *
 * - Selección: si hay más comunidades que `maxCommunities`, se priorizan los niveles altos (los
 *   temas amplios) y, dentro de cada nivel, las de más rango. Así toda comunidad elegida tiene a su
 *   padre elegido.
 * - Resumen de abajo arriba: primero el nivel más profundo; cada padre recibe los informes de sus
 *   hijos, además de sus entidades y relaciones principales, como hace Microsoft GraphRAG.
 * - Reemplazo atómico de todas las comunidades anteriores.
 */
export class BuildCommunities {
  constructor(
    private readonly deps: {
      graph: GraphRepository;
      communities: CommunityRepository;
      summarizer: CommunitySummarizer;
      embedder: Embedder;
      ids: IdGenerator;
      logger: Logger;
    },
    private readonly settings: BuildCommunitiesSettings,
  ) {}

  async execute(): Promise<BuildCommunitiesResult> {
    const { graph, communities, summarizer, embedder, ids, logger } = this.deps;
    const s = this.settings;
    const [nodeIds, edges] = await Promise.all([graph.allEntityIds(), graph.allEdges()]);
    const detected = detectCommunityHierarchy(nodeIds, edges, {
      resolution: s.resolution,
      maxClusterSize: s.maxClusterSize,
      maxLevels: s.maxLevels,
      minSize: s.minSize,
    });

    const rank = (c: DetectedCommunity): number => c.members.length + c.internalEdges;
    const selected = [...detected]
      .sort((a, b) => a.level - b.level || rank(b) - rank(a))
      .slice(0, s.maxCommunities);
    const idOf = new Map(selected.map((c) => [c.key, ids.next()]));
    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }
    logger.info('Comunidades detectadas', {
      detected: detected.length,
      toSummarize: selected.length,
      levels: countByLevel(detected),
    });

    const reports = new Map<string, CommunityReport>();
    const maxLevel = Math.max(-1, ...selected.map((c) => c.level));
    for (let level = maxLevel; level >= 0; level--) {
      const atLevel = selected.filter((c) => c.level === level);
      await mapWithConcurrency(atLevel, s.concurrency, async (c) => {
        const children = selected.filter((child) => child.parentKey === c.key);
        const subCommunities = children.flatMap((child) => {
          const report = reports.get(child.key);
          return report ? [report] : [];
        });
        // Las comunidades grandes se describen por sus hijos y sus entidades más conectadas.
        const topMembers = [...c.members]
          .sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.localeCompare(b))
          .slice(0, s.entitiesPerCommunity);
        const [entities, sub] = await Promise.all([
          graph.findEntitiesByIds(topMembers),
          graph.relationsAmong(c.members, s.relationsPerCommunity),
        ]);
        const names = new Map(entities.map((e) => [e.id, e.name]));
        const report = await summarizer.summarize({
          entities,
          relations: sub.relations.map((r) => ({
            ...r,
            sourceName: names.get(r.sourceId) ?? '?',
            targetName: names.get(r.targetId) ?? '?',
          })),
          subCommunities,
          level,
        });
        reports.set(c.key, report);
      });
    }

    const stored: Community[] = selected.flatMap((c) => {
      const report = reports.get(c.key);
      const id = idOf.get(c.key);
      if (!report || !id) return [];
      return [
        {
          id,
          title: report.title,
          summary: report.summary,
          entityIds: c.members,
          rank: rank(c),
          level: c.level,
          parentId: c.parentKey === null ? null : (idOf.get(c.parentKey) ?? null),
        },
      ];
    });
    const vectors = stored.length
      ? await embedder.embed(
          stored.map((r) => `${r.title}\n${r.summary}`),
          'document',
        )
      : [];
    await communities.replaceAll(stored.map((r, i) => ({ ...r, embedding: vectors[i] ?? [] })));
    return { communities: stored.length, detected: detected.length, levels: countByLevel(stored) };
  }
}

function countByLevel(items: readonly { level: number }[]): number[] {
  const counts: number[] = [];
  for (const { level } of items) counts[level] = (counts[level] ?? 0) + 1;
  return Array.from({ length: counts.length }, (_, i) => counts[i] ?? 0);
}
