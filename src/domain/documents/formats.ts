import { UnsupportedFormatError, ValidationError } from '../shared/errors.js';

/**
 * Formatos importables. La detección mira primero los bytes (firma del fichero) y solo después el
 * tipo declarado y la extensión: un cliente puede mentir sobre el content-type, los bytes no.
 */
export type DocumentFormat = 'pdf' | 'docx' | 'html' | 'markdown' | 'text';

export const DOCX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export interface FormatHint {
  readonly mediaType?: string | null;
  readonly filename?: string | null;
}

/** Códigos de una firma ASCII/Latin-1 (un carácter = un byte). */
const codes = (text: string): number[] => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));

const startsWith = (bytes: Uint8Array, signature: string): boolean =>
  bytes.length >= signature.length && codes(signature).every((c, i) => bytes[i] === c);

/** Busca una cadena ASCII en los bytes (los nombres de entrada de un ZIP van sin comprimir). */
function containsAscii(bytes: Uint8Array, needle: string): boolean {
  const target = codes(needle);
  outer: for (let i = 0; i <= bytes.length - target.length; i++) {
    for (let j = 0; j < target.length; j++) if (bytes[i + j] !== target[j]) continue outer;
    return true;
  }
  return false;
}

const extensionOf = (filename: string | null | undefined): string =>
  /\.([a-z0-9]+)$/i.exec(filename ?? '')?.[1]?.toLowerCase() ?? '';

const baseType = (mediaType: string | null | undefined): string =>
  (mediaType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

export function detectFormat(bytes: Uint8Array, hint: FormatHint = {}): DocumentFormat {
  if (!bytes.length) throw new ValidationError('El fichero está vacío.');
  const ext = extensionOf(hint.filename);
  const type = baseType(hint.mediaType);

  if (startsWith(bytes, '%PDF-')) return 'pdf';
  if (startsWith(bytes, 'PK\u0003\u0004')) {
    if (containsAscii(bytes, 'word/document.xml')) return 'docx';
    throw new UnsupportedFormatError('Es un ZIP pero no un documento Word (.docx).');
  }
  if (startsWith(bytes, 'ÐÏ\u0011à')) {
    throw new UnsupportedFormatError('Formato Word antiguo (.doc): guárdalo como .docx o PDF.');
  }
  if (bytes.includes(0)) throw new UnsupportedFormatError('Formato binario no soportado.');

  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml' || ext === 'html' || ext === 'htm') {
    return 'html';
  }
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  if (type === 'text/markdown' || ext === 'md' || ext === 'markdown') return 'markdown';
  if (type === '' || type.startsWith('text/') || type === 'application/octet-stream') return 'text';
  throw new UnsupportedFormatError(`Tipo de contenido no soportado: ${type}.`);
}

/**
 * Limpieza del texto extraído (PDF y DOCX traen ruido de maquetación): sin caracteres de control,
 * palabras partidas con guion al final de línea unidas, espacios finales fuera y como mucho una
 * línea en blanco seguida.
 */
export function cleanExtractedText(text: string): string {
  return (
    text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- quitar caracteres de control es justo el objetivo
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/** Título: el declarado, el de los metadatos, el primer encabezado Markdown o el nombre del fichero. */
export function chooseTitle(
  candidates: readonly (string | null | undefined)[],
  text: string,
  filename: string | null | undefined,
): string {
  const heading = /^#{1,3}\s+(.+)$/m.exec(text)?.[1];
  const fromName = filename?.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ');
  for (const c of [...candidates, heading, fromName]) {
    const t = c?.replace(/\s+/g, ' ').trim();
    if (t) return t.slice(0, 300);
  }
  return 'Documento sin título';
}

/** Solo http(s), sin credenciales embebidas; se quita el fragmento (no llega al servidor). */
export function parseImportUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ValidationError('URL inválida.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ValidationError('Solo se admiten URLs http o https.');
  }
  if (url.username || url.password) throw new ValidationError('La URL no puede llevar credenciales.');
  if (url.href.length > 2048) throw new ValidationError('La URL es demasiado larga.');
  url.hash = '';
  return url;
}
