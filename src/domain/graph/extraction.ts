import {
  canonicalEntityKey,
  normalizeEntityType,
  normalizeForMatch,
  normalizeRelationType,
} from '../text/normalize.js';

/** Lo que devuelve el extractor (LLM) para un fragmento, antes de validar. */
export interface RawExtraction {
  readonly entities: readonly { name: string; type: string; description: string }[];
  readonly relations: readonly {
    source: string;
    target: string;
    type: string;
    description: string;
    quote: string;
  }[];
}

export interface GroundedEntity {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly description: string;
}

export interface GroundedRelation {
  readonly sourceKey: string;
  readonly targetKey: string;
  readonly type: string;
  readonly description: string;
  readonly quote: string;
}

export interface GroundedExtraction {
  readonly entities: readonly GroundedEntity[];
  readonly relations: readonly GroundedRelation[];
  readonly rejected: readonly { relation: string; reason: RejectionReason }[];
}

export type RejectionReason = 'quote_not_found' | 'unknown_endpoint' | 'self_loop' | 'empty_quote';

const MIN_QUOTE_LENGTH = 8;

/**
 * Grounding: la regla central del sistema. Una relación solo entra al grafo si su cita aparece
 * literalmente (tras normalizar) en el fragmento del que se extrajo y si sus dos extremos son
 * entidades extraídas del mismo fragmento. Así cada arista del grafo es auditable y ninguna
 * respuesta puede citar algo que los documentos no dicen.
 */
export function groundExtraction(raw: RawExtraction, chunkText: string): GroundedExtraction {
  const haystack = normalizeForMatch(chunkText);

  const entities = new Map<string, GroundedEntity>();
  for (const e of raw.entities) {
    const key = canonicalEntityKey(e.name);
    if (!key) continue;
    const existing = entities.get(key);
    // Ante duplicados en el mismo fragmento gana la descripción más informativa.
    if (!existing || e.description.length > existing.description.length) {
      entities.set(key, {
        key,
        name: e.name.trim(),
        type: normalizeEntityType(e.type),
        description: e.description.trim(),
      });
    }
  }

  const relations = new Map<string, GroundedRelation>();
  const rejected: { relation: string; reason: RejectionReason }[] = [];

  for (const r of raw.relations) {
    const sourceKey = canonicalEntityKey(r.source);
    const targetKey = canonicalEntityKey(r.target);
    const type = normalizeRelationType(r.type);
    const label = `${r.source} -[${type}]-> ${r.target}`;
    const quote = r.quote.trim();

    const reason = rejectionReason(sourceKey, targetKey, quote, entities, haystack);
    if (reason) {
      rejected.push({ relation: label, reason });
      continue;
    }
    const id = `${sourceKey}|${type}|${targetKey}`;
    if (!relations.has(id)) {
      relations.set(id, { sourceKey, targetKey, type, description: r.description.trim(), quote });
    }
  }

  return { entities: [...entities.values()], relations: [...relations.values()], rejected };
}

function rejectionReason(
  sourceKey: string,
  targetKey: string,
  quote: string,
  entities: ReadonlyMap<string, GroundedEntity>,
  haystack: string,
): RejectionReason | null {
  if (!entities.has(sourceKey) || !entities.has(targetKey)) return 'unknown_endpoint';
  if (sourceKey === targetKey) return 'self_loop';
  if (quote.length < MIN_QUOTE_LENGTH) return 'empty_quote';
  if (!haystack.includes(normalizeQuote(quote))) return 'quote_not_found';
  return null;
}

/** Los modelos a veces añaden comillas o elipsis al citar; no forman parte del texto. */
function normalizeQuote(quote: string): string {
  return normalizeForMatch(quote)
    .replace(/^["'\s.…]+|["'\s.…]+$/g, '')
    .trim();
}
