import { detectCommunities } from '../../domain/graph/community-detection.js';
import { type Community } from '../../domain/graph/graph.js';
import { type CommunitySummarizer, type Embedder } from '../ports/ai.js';
import { type CommunityRepository, type GraphRepository } from '../ports/repositories.js';
import { type IdGenerator, type Logger } from '../ports/system.js';
import { mapWithConcurrency } from '../shared/concurrency.js';

export interface BuildCommunitiesSettings {
  readonly minSize: number;
  /** Tope de comunidades a resumir: cada resumen es una llamada al LLM. */
  readonly maxCommunities: number;
  readonly relationsPerCommunity: number;
  readonly concurrency: number;
}

/**
 * Detecta comunidades en el grafo y genera un informe por comunidad (título + resumen) con el LLM.
 * Es una reconstrucción completa: reemplaza las comunidades anteriores de forma atómica.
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

  async execute(): Promise<{ communities: number; detected: number }> {
    const { graph, communities, summarizer, embedder, ids, logger } = this.deps;
    const [nodeIds, edges] = await Promise.all([graph.allEntityIds(), graph.allEdges()]);
    const detected = detectCommunities(nodeIds, edges, { minSize: this.settings.minSize });
    const selected = detected.slice(0, this.settings.maxCommunities);
    logger.info('Comunidades detectadas', { detected: detected.length, toSummarize: selected.length });

    const reports = await mapWithConcurrency(selected, this.settings.concurrency, async (c) => {
      const [entities, sub] = await Promise.all([
        graph.findEntitiesByIds(c.members),
        graph.relationsAmong(c.members, this.settings.relationsPerCommunity),
      ]);
      const names = new Map(entities.map((e) => [e.id, e.name]));
      const report = await summarizer.summarize({
        entities,
        relations: sub.relations.map((r) => ({
          ...r,
          sourceName: names.get(r.sourceId) ?? '?',
          targetName: names.get(r.targetId) ?? '?',
        })),
      });
      const community: Community = {
        id: ids.next(),
        title: report.title,
        summary: report.summary,
        entityIds: c.members,
        rank: c.members.length + c.internalEdges,
      };
      return community;
    });

    const vectors = reports.length
      ? await embedder.embed(
          reports.map((r) => `${r.title}\n${r.summary}`),
          'document',
        )
      : [];
    await communities.replaceAll(reports.map((r, i) => ({ ...r, embedding: vectors[i] ?? [] })));
    return { communities: reports.length, detected: detected.length };
  }
}
