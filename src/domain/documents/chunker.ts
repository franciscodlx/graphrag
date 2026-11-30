import { ValidationError } from '../shared/errors.js';

export interface ChunkingOptions {
  /** Tamaño objetivo en caracteres. */
  readonly size: number;
  /** Solapamiento aproximado entre fragmentos consecutivos, en caracteres. */
  readonly overlap: number;
}

export interface TextSpan {
  readonly ordinal: number;
  readonly text: string;
  /** Offsets en el texto original: permiten volver de una cita al documento. */
  readonly start: number;
  readonly end: number;
}

/**
 * Fragmenta respetando la estructura: corta en el mejor límite disponible antes del tamaño
 * objetivo (párrafo > línea > frase > palabra) y retrocede `overlap` caracteres —ajustado a un
 * inicio de palabra— para que una relación partida entre dos fragmentos aparezca entera en uno.
 */
export function chunkText(text: string, options: ChunkingOptions): TextSpan[] {
  const { size, overlap } = options;
  if (size < 200) throw new ValidationError('El tamaño de fragmento debe ser ≥ 200.');
  if (overlap < 0 || overlap >= size / 2)
    throw new ValidationError('El solapamiento debe estar en [0, size/2).');

  const spans: TextSpan[] = [];
  let start = skipWhitespace(text, 0);

  while (start < text.length) {
    const hardEnd = Math.min(start + size, text.length);
    const end = hardEnd === text.length ? hardEnd : bestBreak(text, start, hardEnd, size);
    const slice = text.slice(start, end).trim();
    if (slice) {
      const offset = text.indexOf(slice, start);
      spans.push({ ordinal: spans.length, text: slice, start: offset, end: offset + slice.length });
    }
    if (end >= text.length) break;

    const next = alignToWordStart(text, Math.max(end - overlap, start + 1));
    start = skipWhitespace(text, next > start ? next : end);
  }
  return spans;
}

const BREAKS: readonly RegExp[] = [/\n\s*\n/g, /\n/g, /[.!?;:](?=\s)/g, /\s/g];

function bestBreak(text: string, start: number, hardEnd: number, size: number): number {
  // No aceptamos cortes en la primera mitad: producirían fragmentos diminutos.
  const minEnd = start + Math.floor(size / 2);
  const window = text.slice(minEnd, hardEnd);
  for (const pattern of BREAKS) {
    let last = -1;
    for (const match of window.matchAll(pattern)) last = match.index + match[0].length;
    if (last > 0) return minEnd + last;
  }
  return hardEnd;
}

function alignToWordStart(text: string, index: number): number {
  let i = index;
  while (i > 0 && !/\s/.test(text.charAt(i - 1))) i--;
  return i;
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text.charAt(i))) i++;
  return i;
}
