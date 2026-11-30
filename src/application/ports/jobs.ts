/** Cola de trabajos de ingesta. La implementación actual es en proceso (ver ADR-004). */
export interface IngestionQueue {
  enqueue(documentId: string): void;
  /** Espera a que no haya trabajos pendientes ni en curso. */
  drain(): Promise<void>;
}
