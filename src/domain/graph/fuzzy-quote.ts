import { normalizeForMatch } from '../text/normalize.js';

/**
 * Emparejamiento aproximado de citas (ADR-007). Alinea la cita del modelo, palabra a palabra,
 * contra el tramo más parecido del fragmento (alineación semiglobal: el tramo puede empezar y
 * acabar en cualquier palabra). Devuelve el tramo LITERAL del fragmento, nunca la paráfrasis del
 * modelo, para que la evidencia almacenada siga siendo texto real del documento.
 */
export interface FuzzyMatch {
  /** Texto literal del fragmento que respalda la relación. */
  readonly span: string;
  /** 0..1; 1 = idéntico tras normalizar. */
  readonly similarity: number;
}

export const MIN_FUZZY_TOKENS = 4;
const NEGATIONS = new Set(['no', 'nunca', 'ni', 'sin', 'jamas', 'tampoco', 'not', 'never', 'without']);

interface Token {
  readonly norm: string;
  readonly start: number;
  readonly end: number;
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((m) => ({
    norm: normalizeForMatch(m[0]),
    start: m.index,
    end: m.index + m[0].length,
  }));
}

/** Coste de sustituir una palabra por otra: 0 igual, 0.5 casi igual (errata, plural), 1 distinta. */
function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  if (/\d/.test(a) || /\d/.test(b)) return 1; // los números no admiten aproximación
  const longest = Math.max(a.length, b.length);
  return longest >= 5 && 1 - levenshtein(a, b) / longest >= 0.8 ? 0.5 : 1;
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

const multiset = (tokens: readonly string[], keep: (t: string) => boolean): string =>
  tokens.filter(keep).sort().join(' ');

/**
 * Mejor tramo del fragmento para la cita, o null si no alcanza `minSimilarity` o si cambia algún
 * número o negación (esos cambios invierten el sentido aunque la similitud sea alta).
 */
export function fuzzyFindQuote(quote: string, text: string, minSimilarity: number): FuzzyMatch | null {
  const q = tokenize(quote).map((t) => t.norm);
  const hay = tokenize(text);
  const m = q.length;
  if (m < MIN_FUZZY_TOKENS || !hay.length || minSimilarity >= 1) return null;

  // cost[i][j]: coste mínimo de alinear q[0..i) terminando en hay[j-1]; start: palabra inicial.
  let cost = new Array<number>(hay.length + 1).fill(0);
  let start = Array.from({ length: hay.length + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const nextCost = [i];
    const nextStart = [0];
    for (let j = 1; j <= hay.length; j++) {
      const diag = (cost[j - 1] ?? 0) + substitutionCost(q[i - 1] ?? '', hay[j - 1]?.norm ?? '');
      const up = (cost[j] ?? 0) + 1; // palabra de la cita que falta en el texto
      const left = (nextCost[j - 1] ?? 0) + 1; // palabra del texto que la cita omitió
      const best = Math.min(diag, up, left);
      nextCost[j] = best;
      nextStart[j] =
        best === diag ? (start[j - 1] ?? 0) : best === up ? (start[j] ?? 0) : (nextStart[j - 1] ?? 0);
    }
    cost = nextCost;
    start = nextStart;
  }

  let end = 1;
  for (let j = 2; j <= hay.length; j++) if ((cost[j] ?? Infinity) < (cost[end] ?? Infinity)) end = j;
  const similarity = Math.max(0, 1 - (cost[end] ?? m) / m);
  if (similarity < minSimilarity) return null;

  const first = hay[start[end] ?? 0];
  const last = hay[end - 1];
  if (!first || !last || first.start >= last.end) return null;
  const spanTokens = hay.slice(start[end] ?? 0, end).map((t) => t.norm);
  const isNumber = (t: string): boolean => /\d/.test(t);
  const isNegation = (t: string): boolean => NEGATIONS.has(t);
  if (multiset(q, isNumber) !== multiset(spanTokens, isNumber)) return null;
  if (multiset(q, isNegation) !== multiset(spanTokens, isNegation)) return null;

  return { span: text.slice(first.start, last.end), similarity: Math.round(similarity * 1000) / 1000 };
}
