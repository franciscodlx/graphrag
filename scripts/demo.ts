/**
 * Recorrido end-to-end contra una instancia levantada (`pnpm dev`):
 *   1. ingiere el corpus de `samples/`, 2. espera al procesamiento,
 *   3. reconstruye comunidades, 4. compara RAG híbrido vs. GraphRAG en preguntas multi-fuente.
 * GRAPHRAG_URL para otra URL; API_TOKEN si la instancia lo exige.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const BASE = process.env['GRAPHRAG_URL'] ?? 'http://127.0.0.1:7600';
const TOKEN = process.env['API_TOKEN'];

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const data = (await res.json()) as T & { error_description?: string };
  if (!res.ok) throw new Error(`${path}: ${data.error_description ?? res.status}`);
  return data;
}

interface Doc {
  title: string;
  status: string;
  error: string | null;
}

const QUESTIONS = [
  '¿Qué proveedor está detrás del incidente que afectó al cliente piloto del proyecto que dirige la persona que reporta al CTO?',
  '¿Quién firmó el contrato con el proveedor cuyo firmware causó el INC-2291, y qué decidió el comité de riesgos al respecto?',
];

const dir = 'samples';
for (const file of (await readdir(dir)).filter((f) => f.endsWith('.md')).sort()) {
  const content = await readFile(join(dir, file), 'utf8');
  const title = /^#\s+(.+)$/m.exec(content)?.[1] ?? file;
  const r = await call<{ duplicate: boolean }>('/documents', {
    method: 'POST',
    body: { title, content, source: `samples/${file}` },
  });
  console.log(`${r.duplicate ? '=' : '+'} ${title}`);
}

process.stdout.write('Procesando');
const finished = (d: Doc): boolean => d.status === 'ready' || d.status === 'failed';
let { documents: docs } = await call<{ documents: Doc[] }>('/documents');
while (!docs.every(finished)) {
  process.stdout.write('.');
  await new Promise((r) => setTimeout(r, 2000));
  ({ documents: docs } = await call<{ documents: Doc[] }>('/documents'));
}
console.log('');
for (const d of docs.filter((x) => x.status === 'failed')) console.log(`✗ ${d.title}: ${d.error ?? ''}`);
console.log('Grafo:', await call('/graph/stats'));
console.log('Comunidades:', await call('/communities/rebuild', { method: 'POST' }));

for (const question of QUESTIONS) {
  console.log(`\n${'='.repeat(100)}\n${question}`);
  for (const mode of ['hybrid', 'graph'] as const) {
    const r = await call<{
      answer: string;
      citations: { label: string; kind: string; statement?: string }[];
      contextSize: unknown;
    }>('/query', { method: 'POST', body: { question, mode } });
    console.log(`\n--- ${mode.toUpperCase()} ${JSON.stringify(r.contextSize)}\n${r.answer}`);
    for (const c of r.citations.filter((x) => x.kind === 'relation'))
      console.log(`   [${c.label}] ${c.statement ?? ''}`);
  }
}
