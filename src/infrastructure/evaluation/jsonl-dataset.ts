import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { type EvalCase } from '../../domain/evaluation/evaluation.js';
import { ValidationError } from '../../domain/shared/errors.js';

const CaseSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,64}$/, 'solo letras, números, _ y -'),
  question: z.string().min(3).max(2000),
  category: z.enum(['single-hop', 'multi-hop', 'thematic', 'unanswerable']),
  answerable: z.boolean().default(true),
  facts: z.array(z.array(z.string().min(1)).min(1)).default([]),
  sources: z.array(z.string().min(1)).default([]),
  maxHops: z.number().int().min(1).max(3).optional(),
});

/**
 * Dataset en JSONL: un caso por línea; líneas vacías y comentarios `//` se ignoran.
 * Los errores indican la línea exacta para que editar el fichero a mano sea cómodo.
 */
export function parseJsonlDataset(text: string, origin = 'dataset'): EvalCase[] {
  const cases: EvalCase[] = [];
  const errors: string[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('//')) return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      errors.push(`${origin}:${index + 1}: JSON inválido`);
      return;
    }
    const parsed = CaseSchema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(raíz)'} ${i.message}`);
      errors.push(`${origin}:${index + 1}: ${issues.join('; ')}`);
      return;
    }
    const c = parsed.data;
    if (c.answerable && c.facts.length === 0) {
      errors.push(`${origin}:${index + 1}: un caso respondible necesita al menos un hecho en "facts"`);
      return;
    }
    cases.push({ ...c, ...(c.maxHops === undefined ? {} : { maxHops: c.maxHops }) });
  });
  if (errors.length) throw new ValidationError(`Dataset inválido:\n${errors.join('\n')}`);
  return cases;
}

export async function loadJsonlDataset(path: string): Promise<EvalCase[]> {
  return parseJsonlDataset(await readFile(path, 'utf8'), path);
}
