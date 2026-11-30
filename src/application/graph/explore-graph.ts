import { type Community, type Subgraph } from '../../domain/graph/graph.js';
import { NotFoundError, ValidationError } from '../../domain/shared/errors.js';
import {
  type ChunkRepository,
  type CommunityRepository,
  type GraphRepository,
  type GraphStats,
} from '../ports/repositories.js';

/** Lectura del grafo para explorarlo y visualizarlo. */
export class ExploreGraph {
  constructor(
    private readonly deps: {
      graph: GraphRepository;
      chunks: ChunkRepository;
      communities: CommunityRepository;
    },
  ) {}

  snapshot(limit: number): Promise<Subgraph> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new ValidationError('limit debe estar entre 1 y 1000.');
    }
    return this.deps.graph.snapshot(limit);
  }

  async neighborhood(entityId: string): Promise<Subgraph> {
    const [entity] = await this.deps.graph.findEntitiesByIds([entityId]);
    if (!entity) throw new NotFoundError('Entidad no encontrada.');
    return this.deps.graph.expand([entityId], 1, 200);
  }

  async stats(): Promise<GraphStats & { chunks: number }> {
    const [graph, chunks] = await Promise.all([this.deps.graph.stats(), this.deps.chunks.count()]);
    return { ...graph, chunks };
  }

  communities(): Promise<Community[]> {
    return this.deps.communities.list();
  }
}
