/**
 * Normalización de texto para comparar (no para mostrar): minúsculas, sin acentos, comillas y
 * guiones tipográficos unificados y espacios colapsados. Es la base del grounding de citas y de la
 * resolución de entidades, así que debe ser determinista y barata.
 */
export function normalizeForMatch(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[‘’‚′`´]/g, "'")
    .replace(/[“”„″«»]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

const LEADING_ARTICLES = /^(el|la|los|las|un|una|the|a|an)\s+/;

/**
 * Clave canónica de una entidad: dos menciones con la misma clave son la misma entidad
 * ("La Dra. Ana Ruiz" ≠ "Ana Ruiz" no se unifica aquí; eso lo hace la similitud semántica).
 */
export function canonicalEntityKey(name: string): string {
  return normalizeForMatch(name)
    .replace(/[^\p{L}\p{N}\s&+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(LEADING_ARTICLES, '');
}

/** Tipos de relación en UPPER_SNAKE_CASE sin acentos: `trabaja en` → `TRABAJA_EN`. */
export function normalizeRelationType(type: string): string {
  const normalized = normalizeForMatch(type)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return normalized || 'RELATED_TO';
}

/** Tipos de entidad en UPPER_SNAKE_CASE; vacío → OTHER. */
export function normalizeEntityType(type: string): string {
  return normalizeRelationType(type) === 'RELATED_TO' ? 'OTHER' : normalizeRelationType(type);
}

const STOPWORDS = new Set(
  (
    'que con por para como los las del una uno unos unas sus este esta estos estas ese esa eso fue fueron ' +
    'ser son era han hay entre sobre cual cuales quien quienes cuando donde cual muy mas pero sin desde ' +
    'hasta tambien solo todo toda todos todas otro otra otros otras the and for with from that this what ' +
    'which who whom whose when where why how are was were has have had not but into about'
  ).split(' '),
);

/** Términos útiles para búsqueda léxica: normalizados, ≥3 caracteres, sin stopwords, únicos. */
export function searchTerms(text: string): string[] {
  const terms = normalizeForMatch(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return [...new Set(terms)];
}
