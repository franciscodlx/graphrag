import {
  chooseTitle,
  cleanExtractedText,
  detectFormat,
  parseImportUrl,
  type DocumentFormat,
} from '../../domain/documents/formats.js';
import { ValidationError } from '../../domain/shared/errors.js';
import { type TextExtractor, type UrlFetcher } from '../ports/importing.js';
import { type Logger } from '../ports/system.js';
import { type SubmitDocument, type SubmitDocumentResult } from './submit-document.js';

export interface ImportFileInput {
  readonly bytes: Uint8Array;
  readonly mediaType?: string | null;
  readonly filename?: string | null;
  readonly title?: string | null;
  /** Origen estable (ruta, URL). Por defecto `upload://<nombre>`: resubir el mismo nombre reemplaza. */
  readonly source?: string | null;
}

export interface ImportResult extends SubmitDocumentResult {
  readonly format: DocumentFormat;
  readonly characters: number;
}

/**
 * Convierte PDF, DOCX, HTML, Markdown o texto en un documento y lo envía a la ingesta normal. A
 * partir de aquí todo es igual que `POST /api/documents`: idempotencia por contenido, reemplazo por
 * origen, grounding contra el texto extraído.
 */
export class ImportDocument {
  constructor(
    private readonly deps: {
      submit: SubmitDocument;
      extractor: TextExtractor;
      fetcher: UrlFetcher;
      logger: Logger;
    },
  ) {}

  async fromFile(input: ImportFileInput): Promise<ImportResult> {
    const format = detectFormat(input.bytes, input);
    const extracted = await this.deps.extractor.extract(format, input.bytes);
    // Markdown y texto se respetan tal cual (mismo hash que por `POST /api/documents`); lo extraído
    // de PDF/DOCX/HTML se limpia de ruido de maquetación.
    const text =
      format === 'markdown' || format === 'text'
        ? extracted.text.replace(/^\uFEFF/, '')
        : cleanExtractedText(extracted.text);
    if (!text) {
      throw new ValidationError(
        format === 'pdf'
          ? 'El PDF no contiene texto extraíble (¿es un escaneo? necesitaría OCR).'
          : 'El documento no contiene texto.',
      );
    }
    const title = chooseTitle([input.title, extracted.title], text, input.filename);
    const source = input.source ?? (input.filename ? `upload://${input.filename}` : null);
    const result = await this.deps.submit.execute({ title, content: text, source });
    this.deps.logger.info('Documento importado', { format, source, characters: text.length });
    return { ...result, format, characters: text.length };
  }

  async fromUrl(input: { url: string; title?: string | null }): Promise<ImportResult> {
    const url = parseImportUrl(input.url);
    const resource = await this.deps.fetcher.fetch(url);
    return this.fromFile({
      bytes: resource.bytes,
      mediaType: resource.mediaType,
      filename: resource.filename,
      title: input.title ?? null,
      // El origen es la URL pedida: reimportarla con contenido nuevo reemplaza la versión anterior.
      source: url.href,
    });
  }
}
