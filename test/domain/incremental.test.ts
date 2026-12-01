import { describe, expect, it } from 'vitest';
import { planIncrementalUpdate, type ExistingChunk } from '../../src/domain/documents/incremental.js';

const next = (hashes: string[], title = 't') =>
  hashes.map((h, i) => ({
    ordinal: i,
    start: i * 10,
    end: i * 10 + 9,
    textHash: h,
    embeddingHash: `${title}:${h}`,
  }));
const stored = (hashes: string[], extra: Partial<ExistingChunk> = {}): ExistingChunk[] =>
  hashes.map((h, i) => ({
    id: `id-${h}-${i}`,
    ordinal: i,
    textHash: h,
    embeddingHash: `t:${h}`,
    extractedAt: new Date(0),
    extractionVersion: 'v1',
    ...extra,
  }));

describe('plan incremental', () => {
  it('conserva los fragmentos iguales (aunque cambien de posición), inserta los nuevos y borra los que faltan', () => {
    const plan = planIncrementalUpdate(next(['a', 'x', 'b', 'c']), stored(['a', 'b', 'old', 'c']), 'v1');
    expect(plan.keep.map((k) => [k.id, k.ordinal])).toEqual([
      ['id-a-0', 0],
      ['id-b-1', 2],
      ['id-c-3', 3],
    ]);
    expect(plan.insert).toEqual([1]);
    expect(plan.remove).toEqual(['id-old-2']);
    expect(plan.keep.every((k) => !k.reembed && !k.reextract)).toBe(true);
  });

  it('documento nuevo: todo se inserta; sin cambios: todo se conserva', () => {
    expect(planIncrementalUpdate(next(['a', 'b']), [], 'v1')).toEqual({
      keep: [],
      insert: [0, 1],
      remove: [],
    });
    const same = planIncrementalUpdate(next(['a', 'b']), stored(['a', 'b']), 'v1');
    expect(same.insert).toEqual([]);
    expect(same.remove).toEqual([]);
  });

  it('textos repetidos se emparejan en orden y el sobrante se borra', () => {
    const plan = planIncrementalUpdate(next(['a', 'a']), stored(['a', 'a', 'a']), 'v1');
    expect(plan.keep.map((k) => k.id)).toEqual(['id-a-0', 'id-a-1']);
    expect(plan.remove).toEqual(['id-a-2']);
  });

  it('reextrae lo que no terminó o se extrajo con otra versión; acepta la versión desconocida (legado)', () => {
    expect(
      planIncrementalUpdate(next(['a']), stored(['a'], { extractedAt: null }), 'v1').keep[0]?.reextract,
    ).toBe(true);
    expect(planIncrementalUpdate(next(['a']), stored(['a']), 'v2').keep[0]?.reextract).toBe(true);
    expect(
      planIncrementalUpdate(next(['a']), stored(['a'], { extractionVersion: null }), 'v2').keep[0]?.reextract,
    ).toBe(false);
  });

  it('si cambia el título solo hay que recalcular el embedding', () => {
    const [kept] = planIncrementalUpdate(next(['a'], 'otro título'), stored(['a']), 'v1').keep;
    expect(kept).toMatchObject({ reembed: true, reextract: false });
  });
});
