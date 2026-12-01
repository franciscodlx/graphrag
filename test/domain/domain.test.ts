import { describe, expect, it } from 'vitest';
import { buildAnswerContext, renderContext, resolveCitations } from '../../src/domain/answering/context.js';
import { chunkText } from '../../src/domain/documents/chunker.js';
import { assertValidDocumentInput } from '../../src/domain/documents/document.js';
import { detectCommunities } from '../../src/domain/graph/community-detection.js';
import { groundExtraction } from '../../src/domain/graph/extraction.js';
import { type Entity, type RelationWithEvidence } from '../../src/domain/graph/graph.js';
import {
  cosineSimilarity,
  rankRelations,
  reciprocalRankFusion,
  restrictSubgraph,
  type ScoredChunk,
} from '../../src/domain/retrieval/retrieval.js';
import { ValidationError } from '../../src/domain/shared/errors.js';
import {
  canonicalEntityKey,
  normalizeEntityType,
  normalizeForMatch,
  normalizeRelationType,
  searchTerms,
} from '../../src/domain/text/normalize.js';

describe('normalización', () => {
  it('ignora acentos, mayúsculas, comillas tipográficas y espacios', () => {
    expect(normalizeForMatch('  “Marta  Solís”\n dirigió ')).toBe('"marta solis" dirigio');
  });

  it('genera claves canónicas sin artículos iniciales ni puntuación', () => {
    expect(canonicalEntityKey('El Proyecto Aurora')).toBe('proyecto aurora');
    expect(canonicalEntityKey('Sensoria Ltda.')).toBe(canonicalEntityKey('sensoria ltda'));
  });

  it('normaliza tipos a UPPER_SNAKE_CASE con valores por defecto', () => {
    expect(normalizeRelationType('trabaja en')).toBe('TRABAJA_EN');
    expect(normalizeRelationType('—')).toBe('RELATED_TO');
    expect(normalizeEntityType('')).toBe('OTHER');
    expect(normalizeEntityType('person')).toBe('PERSON');
  });

  it('extrae términos de búsqueda sin stopwords ni duplicados', () => {
    expect(searchTerms('¿Qué proveedor causó el incidente del incidente?')).toEqual([
      'proveedor',
      'causo',
      'incidente',
    ]);
  });
});

describe('documento', () => {
  it('valida título y longitud mínima', () => {
    expect(() => assertValidDocumentInput(' ', 'x'.repeat(50))).toThrow(ValidationError);
    expect(() => assertValidDocumentInput('t', 'corto')).toThrow(ValidationError);
    expect(() => assertValidDocumentInput('t'.repeat(301), 'x'.repeat(50))).toThrow(ValidationError);
    expect(() => assertValidDocumentInput('Título', 'x'.repeat(50))).not.toThrow();
  });
});

describe('chunker', () => {
  const paragraph = (n: number): string =>
    `Párrafo ${n}. ` + 'Texto de relleno con varias palabras. '.repeat(8);
  const text = Array.from({ length: 6 }, (_, i) => paragraph(i)).join('\n\n');

  it('respeta el tamaño, cubre todo el texto y conserva offsets exactos', () => {
    const spans = chunkText(text, { size: 500, overlap: 60 });
    expect(spans.length).toBeGreaterThan(3);
    for (const s of spans) {
      expect(s.text.length).toBeLessThanOrEqual(500);
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
    expect(spans.at(-1)?.end).toBe(text.trimEnd().length);
    expect(spans.map((s) => s.ordinal)).toEqual(spans.map((_, i) => i));
  });

  it('solapa fragmentos consecutivos', () => {
    const spans = chunkText(text, { size: 500, overlap: 60 });
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.start).toBeLessThan(spans[i - 1]!.end);
  });

  it('devuelve un único fragmento si el texto es corto y ninguno si está vacío', () => {
    expect(chunkText('Hola mundo, texto corto.', { size: 500, overlap: 50 })).toHaveLength(1);
    expect(chunkText('   ', { size: 500, overlap: 50 })).toHaveLength(0);
  });

  it('rechaza parámetros inválidos', () => {
    expect(() => chunkText(text, { size: 100, overlap: 0 })).toThrow(ValidationError);
    expect(() => chunkText(text, { size: 400, overlap: 300 })).toThrow(ValidationError);
  });
});

describe('grounding de extracciones', () => {
  const chunk = 'La directora Marta Solís dirige el “Proyecto Aurora” desde 2025.';
  const entities = [
    { name: 'Marta Solís', type: 'person', description: 'Directora' },
    { name: 'Proyecto Aurora', type: 'project', description: 'Plataforma' },
  ];

  it('acepta citas literales aunque difieran acentos o comillas', () => {
    const result = groundExtraction(
      {
        entities,
        relations: [
          {
            source: 'Marta Solis',
            target: 'el proyecto aurora',
            type: 'leads',
            description: 'Dirige',
            quote: '"Marta Solis dirige el "Proyecto Aurora"...',
          },
        ],
      },
      chunk,
    );
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0]).toMatchObject({
      sourceKey: 'marta solis',
      targetKey: 'proyecto aurora',
      type: 'LEADS',
    });
    expect(result.entities.map((e) => e.type)).toEqual(['PERSON', 'PROJECT']);
  });

  it('descarta relaciones sin respaldo literal, con extremos desconocidos o reflexivas', () => {
    const result = groundExtraction(
      {
        entities,
        relations: [
          {
            source: 'Marta Solís',
            target: 'Proyecto Aurora',
            type: 'LEADS',
            description: '',
            quote: 'Marta fundó Aurora en 2020',
          },
          {
            source: 'Marta Solís',
            target: 'Nébula',
            type: 'WORKS_AT',
            description: '',
            quote: 'Marta Solís dirige',
          },
          {
            source: 'Marta Solís',
            target: 'marta solis',
            type: 'IS',
            description: '',
            quote: 'Marta Solís dirige',
          },
          {
            source: 'Marta Solís',
            target: 'Proyecto Aurora',
            type: 'LEADS',
            description: '',
            quote: 'dirige',
          },
        ],
      },
      chunk,
    );
    expect(result.relations).toHaveLength(0);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'quote_not_found',
      'unknown_endpoint',
      'self_loop',
      'empty_quote',
    ]);
  });

  it('deduplica entidades quedándose con la descripción más informativa', () => {
    const result = groundExtraction(
      {
        entities: [
          { name: 'Aurora', type: 'PROJECT', description: 'x' },
          { name: 'aurora', type: 'PROJECT', description: 'Plataforma de telemetría' },
        ],
        relations: [],
      },
      chunk,
    );
    expect(result.entities).toEqual([
      { key: 'aurora', name: 'aurora', type: 'PROJECT', description: 'Plataforma de telemetría' },
    ]);
  });
});

describe('detección de comunidades', () => {
  it('separa componentes densos y es determinista', () => {
    const edges = [
      { source: 'a', target: 'b', weight: 1 },
      { source: 'b', target: 'c', weight: 1 },
      { source: 'a', target: 'c', weight: 1 },
      { source: 'x', target: 'y', weight: 2 },
      { source: 'y', target: 'z', weight: 2 },
      { source: 'x', target: 'z', weight: 2 },
      { source: 'c', target: 'x', weight: 0.1 },
    ];
    const nodes = ['z', 'y', 'x', 'c', 'b', 'a', 'solo'];
    const first = detectCommunities(nodes, edges);
    const second = detectCommunities([...nodes].reverse(), [...edges].reverse());
    expect(first).toEqual(second);
    expect(first.map((c) => [...c.members].sort())).toEqual(
      expect.arrayContaining([
        ['a', 'b', 'c'],
        ['x', 'y', 'z'],
      ]),
    );
    expect(first.flatMap((c) => c.members)).not.toContain('solo');
  });

  it('ignora aristas a nodos desconocidos y bucles', () => {
    const result = detectCommunities(
      ['a', 'b'],
      [
        { source: 'a', target: 'a', weight: 5 },
        { source: 'a', target: 'zz', weight: 5 },
        { source: 'a', target: 'b', weight: 1 },
      ],
    );
    expect(result).toEqual([{ members: ['a', 'b'], internalEdges: 2 }]);
  });
});

const chunk = (id: string): ScoredChunk => ({
  id,
  documentId: 'd',
  documentTitle: 'Doc',
  ordinal: 0,
  text: id,
  score: 0,
});

describe('recuperación', () => {
  it('RRF premia lo que aparece arriba en varios rankings', () => {
    const fused = reciprocalRankFusion(
      [
        [chunk('a'), chunk('b'), chunk('c')],
        [chunk('b'), chunk('d')],
      ],
      { limit: 3 },
    );
    expect(fused.map((c) => c.id)).toEqual(['b', 'a', 'd']);
    expect(fused[0]?.score).toBeCloseTo(2 / 61);
  });

  it('similitud coseno', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });

  const entity = (id: string, depth: number): Entity & { depth: number } => ({
    id,
    key: id,
    name: id,
    type: 'OTHER',
    description: '',
    aliases: [],
    depth,
  });
  const relation = (
    id: string,
    s: string,
    t: string,
    weight: number,
    chunkId = 'x',
  ): RelationWithEvidence => ({
    id,
    sourceId: s,
    targetId: t,
    type: 'R',
    description: '',
    weight,
    evidence: [{ relationId: id, chunkId, documentId: 'd', documentTitle: 'Doc', quote: 'q', similarity: 1 }],
  });

  it('prioriza relaciones cercanas, respaldadas por fragmentos relevantes y con más peso', () => {
    const subgraph = {
      entities: [entity('a', 0), entity('b', 1), entity('c', 2), entity('d', 2), entity('e', 2)],
      relations: [
        relation('far', 'c', 'd', 1),
        relation('near', 'a', 'b', 1),
        relation('mid', 'b', 'c', 1),
        relation('far-hot', 'd', 'e', 1, 'hot'),
        relation('far-heavy', 'c', 'e', 9),
      ],
    };
    const ranked = rankRelations(subgraph, new Set(['hot']), 5);
    expect(ranked.map((r) => r.id)).toEqual(['near', 'far-hot', 'far-heavy', 'mid', 'far']);
    expect(rankRelations(subgraph, new Set(), 2).map((r) => r.id)).toEqual(['near', 'far-heavy']);
    const restricted = restrictSubgraph(subgraph, ranked.slice(0, 1));
    expect(restricted.entities.map((e) => e.id).sort()).toEqual(['a', 'b']);
  });
});

describe('contexto y citas', () => {
  const source: Entity = {
    id: 's',
    key: 's',
    name: 'Sensoria',
    type: 'ORGANIZATION',
    description: '',
    aliases: [],
  };
  const target: Entity = { id: 't', key: 't', name: 'TX-40', type: 'PRODUCT', description: '', aliases: [] };
  const context = buildAnswerContext({
    relations: [
      {
        source,
        target,
        relation: {
          id: 'r',
          sourceId: 's',
          targetId: 't',
          type: 'SUPPLIES',
          description: 'Suministra',
          weight: 1,
          evidence: [
            {
              relationId: 'r',
              chunkId: 'c',
              documentId: 'd',
              documentTitle: 'Contrato',
              quote: 'Sensoria suministra TX-40',
              similarity: 1,
            },
          ],
        },
      },
    ],
    chunks: [chunk('c1')],
    communities: [{ id: 'k', title: 'Proveedores', summary: 'Resumen', entityIds: ['s', 't'], rank: 3 }],
  });

  it('etiqueta R/K/C y renderiza citas literales con su documento', () => {
    expect(context.items.map((i) => i.label)).toEqual(['R1', 'K1', 'C1']);
    const rendered = renderContext(context);
    expect(rendered).toContain('[R1] Sensoria (ORGANIZATION) -[SUPPLIES]-> TX-40 (PRODUCT)');
    expect(rendered).toContain('"Sensoria suministra TX-40" (documento: Contrato)');
    expect(rendered).toContain('<community_reports>');
    expect(rendered).toContain('[C1] (documento: Doc)');
  });

  it('conserva citas válidas, elimina las inventadas y respeta el orden de aparición', () => {
    const resolved = resolveCitations('TX-40 viene de Sensoria [R1, R9]. Ver [C1] y [K7] .', context);
    expect(resolved.answer).toBe('TX-40 viene de Sensoria [R1]. Ver [C1] y.');
    expect(resolved.cited.map((c) => c.label)).toEqual(['R1', 'C1']);
    expect(resolved.invalidMarkers).toEqual(['R9', 'K7']);
  });
});

describe('grounding aproximado (ADR-007)', () => {
  const chunk =
    'El contrato con Sensoria fue firmado por Andrés Pons el 3 de marzo y no incluye penalizaciones.';
  const entities = [
    { name: 'Sensoria', type: 'org', description: '' },
    { name: 'Andrés Pons', type: 'person', description: '' },
  ];
  const relation = (quote: string) => ({
    entities,
    relations: [{ source: 'Andrés Pons', target: 'Sensoria', type: 'SIGNED', description: '', quote }],
  });

  it('acepta una paráfrasis leve y guarda el tramo literal del fragmento', () => {
    const result = groundExtraction(
      relation('contrato con Sensoria firmado por Andrés Pons el 3 de marzo'),
      chunk,
      {
        minSimilarity: 0.85,
      },
    );
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0]?.quote).toBe(
      'contrato con Sensoria fue firmado por Andrés Pons el 3 de marzo',
    );
    expect(result.relations[0]?.similarity).toBeLessThan(1);
  });

  it('rechaza si cambia un número o una negación, o si está desactivado', () => {
    const opts = { minSimilarity: 0.85 };
    expect(
      groundExtraction(
        relation('contrato con Sensoria fue firmado por Andrés Pons el 4 de marzo'),
        chunk,
        opts,
      ).relations,
    ).toHaveLength(0);
    expect(
      groundExtraction(
        relation('firmado por Andrés Pons el 3 de marzo y incluye penalizaciones'),
        chunk,
        opts,
      ).relations,
    ).toHaveLength(0);
    expect(
      groundExtraction(relation('contrato con Sensoria firmado por Andrés Pons el 3 de marzo'), chunk)
        .relations,
    ).toHaveLength(0);
  });

  it('las citas literales siguen marcándose con similitud 1', () => {
    const result = groundExtraction(relation('firmado por Andrés Pons'), chunk, { minSimilarity: 0.85 });
    expect(result.relations[0]?.similarity).toBe(1);
  });
});
