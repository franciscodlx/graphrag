import { type DocumentFormat } from '../../domain/documents/formats.js';

/** Texto plano (Markdown ligero) extraído de un fichero binario o de una página. */
export interface ExtractedText {
  readonly text: string;
  /** Título de los metadatos del fichero o de la página, si lo hay. */
  readonly title: string | null;
}

export interface TextExtractor {
  extract(format: DocumentFormat, bytes: Uint8Array): Promise<ExtractedText>;
}

export interface FetchedResource {
  /** URL final tras redirecciones. */
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string | null;
  readonly filename: string | null;
}

/** Descarga acotada de una URL pública (ver ADR-008: protección SSRF, tamaño y tiempo). */
export interface UrlFetcher {
  fetch(url: URL): Promise<FetchedResource>;
}
