import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';
import { type ExtractedText, type TextExtractor } from '../../application/ports/importing.js';
import { type DocumentFormat } from '../../domain/documents/formats.js';
import { UnsupportedFormatError, ValidationError } from '../../domain/shared/errors.js';
import { htmlNodeToText } from './html-to-text.js';

/**
 * Extracción de texto por formato, en proceso y sin servicios externos:
 * - PDF: unpdf (pdf.js sin dependencias nativas), página a página.
 * - DOCX: mammoth → HTML (conserva encabezados y listas) → texto.
 * - HTML: Readability (el contenido principal, sin menús ni pies) → texto.
 * - Markdown/texto: UTF-8 estricto.
 */
export class DefaultTextExtractor implements TextExtractor {
  async extract(format: DocumentFormat, bytes: Uint8Array): Promise<ExtractedText> {
    switch (format) {
      case 'pdf':
        return pdf(bytes);
      case 'docx':
        return docx(bytes);
      case 'html':
        return { ...html(decodeUtf8(bytes)) };
      case 'markdown':
      case 'text':
        return { text: decodeUtf8(bytes), title: null };
    }
  }
}

async function pdf(bytes: Uint8Array): Promise<ExtractedText> {
  try {
    // pdf.js se queda con el buffer: se le pasa una copia.
    const document = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const [{ text }, meta] = await Promise.all([extractText(document), getMeta(document)]);
      const title = typeof meta.info.Title === 'string' ? meta.info.Title : null;
      return { text: text.join('\n\n'), title };
    } finally {
      await document.cleanup();
    }
  } catch (error) {
    if (error instanceof Error && /password/i.test(error.message)) {
      throw new ValidationError('El PDF está protegido con contraseña.');
    }
    throw new UnsupportedFormatError('No se pudo leer el PDF (¿está dañado?).', { cause: error });
  }
}

async function docx(bytes: Uint8Array): Promise<ExtractedText> {
  try {
    const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
    const { document } = parseHTML(`<!doctype html><html><body>${value}</body></html>`);
    return { text: htmlNodeToText(document.body), title: null };
  } catch (error) {
    throw new UnsupportedFormatError('No se pudo leer el documento Word (¿está dañado?).', { cause: error });
  }
}

function html(source: string): ExtractedText {
  const { document } = parseHTML(source);
  const pageTitle = document.querySelector('title')?.textContent.trim() ?? null;
  // Readability modifica el DOM: se le pasa un clon para poder caer al <body> completo.
  const article = new Readability(document.cloneNode(true) as Document).parse();
  if (article?.content) {
    const { document: content } = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`);
    return { text: htmlNodeToText(content.body), title: article.title?.trim() ?? pageTitle };
  }
  return { text: htmlNodeToText(document.body), title: pageTitle };
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ValidationError('El texto no está codificado en UTF-8.');
  }
}
