import { ValidationError } from '../shared/errors.js';

export type DocumentStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface IngestionStats {
  readonly chunks: number;
  readonly entities: number;
  readonly relations: number;
  /** Relaciones descartadas porque su cita no aparece literalmente en el fragmento. */
  readonly ungroundedRelations: number;
  /** Relaciones aceptadas con cita aproximada (ADR-007). Ausente en documentos ingeridos antes. */
  readonly fuzzyGroundedRelations?: number;
  /** Fragmentos que pasaron por el LLM en esta ingesta y los reaprovechados de la versión anterior (ADR-011). */
  readonly extractedChunks?: number;
  readonly reusedChunks?: number;
  readonly durationMs: number;
}

export interface Document {
  readonly id: string;
  readonly title: string;
  readonly source: string | null;
  readonly content: string;
  readonly contentHash: string;
  readonly status: DocumentStatus;
  readonly error: string | null;
  readonly stats: IngestionStats | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export const DOCUMENT_LIMITS = { titleMax: 300, contentMin: 20, contentMax: 1_000_000 } as const;

/** Invariantes de un documento nuevo. Se validan aquí y no en la capa HTTP. */
export function assertValidDocumentInput(title: string, content: string): void {
  if (!title.trim()) throw new ValidationError('El título es obligatorio.');
  if (title.length > DOCUMENT_LIMITS.titleMax) {
    throw new ValidationError(`El título supera ${DOCUMENT_LIMITS.titleMax} caracteres.`);
  }
  const length = content.trim().length;
  if (length < DOCUMENT_LIMITS.contentMin) {
    throw new ValidationError(`El contenido debe tener al menos ${DOCUMENT_LIMITS.contentMin} caracteres.`);
  }
  if (length > DOCUMENT_LIMITS.contentMax) {
    throw new ValidationError(`El contenido supera ${DOCUMENT_LIMITS.contentMax} caracteres.`);
  }
}
