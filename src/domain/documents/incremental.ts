/**
 * Plan de reprocesado incremental de un documento (ADR-011). Compara los fragmentos de la nueva
 * versión con los guardados por el hash de su texto: los iguales se conservan (con su id, su
 * embedding, sus menciones y sus evidencias), los que ya no están se borran y solo los nuevos, o
 * los que nunca terminaron de extraerse, pasan por el LLM.
 */
export interface NextChunk {
  readonly ordinal: number;
  readonly start: number;
  readonly end: number;
  readonly textHash: string;
  readonly embeddingHash: string;
}

export interface ExistingChunk {
  readonly id: string;
  readonly ordinal: number;
  readonly textHash: string;
  readonly embeddingHash: string;
  readonly extractedAt: Date | null;
  readonly extractionVersion: string | null;
}

export interface KeptChunk {
  readonly id: string;
  readonly ordinal: number;
  readonly start: number;
  readonly end: number;
  /** Cambió lo embebido (el título del documento): recalcular el embedding, no la extracción. */
  readonly reembed: boolean;
  /** Extracción incompleta o de otra versión del extractor: volver a extraer. */
  readonly reextract: boolean;
}

export interface IncrementalPlan {
  readonly keep: readonly KeptChunk[];
  /** Ordinales de la nueva versión que no existían: fragmentos nuevos. */
  readonly insert: readonly number[];
  /** Fragmentos guardados que ya no están en la nueva versión. */
  readonly remove: readonly string[];
}

export function planIncrementalUpdate(
  next: readonly NextChunk[],
  existing: readonly ExistingChunk[],
  extractorVersion: string,
): IncrementalPlan {
  // Por hash, los existentes en orden: un texto repetido se empareja en orden de aparición.
  const pool = new Map<string, ExistingChunk[]>();
  for (const chunk of [...existing].sort((a, b) => a.ordinal - b.ordinal)) {
    const list = pool.get(chunk.textHash);
    if (list) list.push(chunk);
    else pool.set(chunk.textHash, [chunk]);
  }

  const keep: KeptChunk[] = [];
  const insert: number[] = [];
  for (const chunk of next) {
    const match = pool.get(chunk.textHash)?.shift();
    if (!match) {
      insert.push(chunk.ordinal);
      continue;
    }
    keep.push({
      id: match.id,
      ordinal: chunk.ordinal,
      start: chunk.start,
      end: chunk.end,
      reembed: match.embeddingHash !== chunk.embeddingHash,
      // Versión null = extraído antes de que existiera el versionado: se acepta tal cual.
      reextract:
        match.extractedAt === null ||
        (match.extractionVersion !== null && match.extractionVersion !== extractorVersion),
    });
  }
  const remove = [...pool.values()].flat().map((c) => c.id);
  return { keep, insert, remove };
}
