import { type GroundedEntity } from '../../domain/graph/extraction.js';
import { type GraphRepository } from '../ports/repositories.js';
import { type IdGenerator, type Logger } from '../ports/system.js';

/**
 * Resolución de entidades en dos pasos:
 *  1. Clave canónica exacta (incluye las claves de alias ya conocidos): barato y sin falsos positivos.
 *  2. Similitud semántica dentro del mismo tipo por encima de un umbral alto: une variantes como
 *     "Dra. Ana Ruiz" / "Ana Ruiz". El nombre nuevo queda como alias para que la próxima vez
 *     resuelva por el paso 1.
 * Mantiene una caché por documento para no repetir consultas.
 */
export class EntityResolver {
  private readonly cache = new Map<string, string>();

  constructor(
    private readonly deps: { graph: GraphRepository; ids: IdGenerator; logger: Logger },
    private readonly mergeThreshold: number,
  ) {}

  async resolve(entity: GroundedEntity, embedding: readonly number[]): Promise<string> {
    const cached = this.cache.get(entity.key);
    if (cached) return cached;

    const { graph, ids, logger } = this.deps;
    const byKey = await graph.findEntityByKey(entity.key);
    if (byKey) return this.remember(entity.key, byKey.id);

    const similar = await graph.findSimilarEntity(embedding, entity.type, this.mergeThreshold);
    if (similar) {
      await graph.addAlias(similar.id, { name: entity.name, key: entity.key });
      logger.debug('Entidad unificada por similitud', {
        alias: entity.name,
        canonical: similar.name,
        similarity: Number(similar.similarity.toFixed(3)),
      });
      return this.remember(entity.key, similar.id);
    }

    const id = await graph.insertEntity({ id: ids.next(), ...entity, aliases: [], embedding });
    return this.remember(entity.key, id);
  }

  private remember(key: string, id: string): string {
    this.cache.set(key, id);
    return id;
  }
}

/** Texto que representa a una entidad en el espacio de embeddings. */
export function entityEmbeddingText(entity: { name: string; type: string; description: string }): string {
  return `${entity.name} (${entity.type}): ${entity.description}`;
}
