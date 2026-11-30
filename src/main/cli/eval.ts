/**
 * Evaluación offline: `pnpm eval [--dataset evals/nebula.jsonl] [--modes hybrid,graph]
 *   [--judge] [--ingest samples/] [--communities] [--gate graph:0.7] [--out .data/evals]`
 *
 * - El primer modo es la línea base; el informe compara cada modo contra ella.
 * - `--gate modo:umbral` hace fallar el proceso (exit 1) si ese modo no alcanza la tasa de
 *   superados: sirve como puerta de regresión en CI.
 * - Escribe `report.json` (máquina) y `report.md` (humanos) en una carpeta con marca de tiempo.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type QueryMode } from '../../application/query/answer-question.js';
import { loadJsonlDataset } from '../../infrastructure/evaluation/jsonl-dataset.js';
import { createPino, PinoLogger } from '../../infrastructure/logging/pino-logger.js';
import { renderEvaluationMarkdown } from '../../presentation/reports/evaluation-report.js';
import { loadConfig } from '../config.js';
import { buildContainer } from '../container.js';
import { ingestFiles } from './files.js';

const MODES = new Set<QueryMode>(['hybrid', 'graph', 'global']);

const { values } = parseArgs({
  options: {
    dataset: { type: 'string', default: 'evals/nebula.jsonl' },
    modes: { type: 'string', default: 'hybrid,graph' },
    judge: { type: 'boolean', default: false },
    ingest: { type: 'string', multiple: true },
    communities: { type: 'boolean', default: false },
    gate: { type: 'string', multiple: true },
    out: { type: 'string', default: '.data/evals' },
  },
});

const modes = values.modes.split(',').map((m) => m.trim());
const invalid = modes.filter((m) => !MODES.has(m as QueryMode));
if (invalid.length) {
  console.error(`Modos no válidos: ${invalid.join(', ')} (usa hybrid, graph, global)`);
  process.exit(2);
}
const gates = (values.gate ?? []).map((g) => {
  const [mode = '', threshold = ''] = g.split(':');
  const value = Number(threshold);
  if (!modes.includes(mode) || !(value >= 0 && value <= 1)) {
    console.error(`--gate inválido: "${g}" (formato modo:umbral, p. ej. graph:0.7)`);
    process.exit(2);
  }
  return { mode, value };
});

const cases = await loadJsonlDataset(values.dataset);
const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL === 'info' ? 'warn' : config.LOG_LEVEL, true));
const container = await buildContainer(config, logger);

let exitCode = 0;
try {
  if (values.ingest?.length) {
    await ingestFiles(container, values.ingest);
    const failed = (await container.http.manageDocuments.list()).filter((d) => d.status === 'failed');
    for (const d of failed) console.error(`✗ ingesta fallida: ${d.title}: ${d.error ?? ''}`);
  }
  if (values.communities) console.log('Comunidades:', await container.http.buildCommunities.execute());

  console.log(`Evaluando ${cases.length} casos en ${modes.join(', ')}${values.judge ? ' con juez' : ''}…`);
  const report = await container.evaluation.execute({
    cases,
    modes: modes as QueryMode[],
    judge: values.judge,
  });

  const dir = join(values.out, report.startedAt.replace(/[:.]/g, '-'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(dir, 'report.md'), renderEvaluationMarkdown(report));

  console.table(
    Object.fromEntries(
      report.modes.map((m) => {
        const s = report.summary[m];
        return [
          m,
          s && {
            superados: `${s.passed}/${s.cases}`,
            tasa: `${Math.round(s.passRate * 100)}%`,
            hechos: `${Math.round(s.factRecall * 100)}%`,
            fuentes: `${Math.round(s.sourceRecall * 100)}%`,
            fidelidad: s.faithfulness === null ? '—' : `${Math.round(s.faithfulness * 100)}%`,
            errores: s.errors,
            'p50 ms': s.p50LatencyMs,
          },
        ];
      }),
    ),
  );
  for (const c of report.comparisons) {
    console.log(
      `${c.candidate} vs ${c.baseline}: ${c.passRateDelta >= 0 ? '+' : ''}${Math.round(c.passRateDelta * 100)} pp ` +
        `(gana ${c.wins.length}, pierde ${c.losses.length}, empata ${c.ties})`,
    );
  }
  console.log(`\nInforme: ${join(dir, 'report.md')}`);

  for (const gate of gates) {
    const rate = report.summary[gate.mode]?.passRate ?? 0;
    if (rate < gate.value) {
      console.error(`✗ Puerta ${gate.mode}: ${Math.round(rate * 100)}% < ${Math.round(gate.value * 100)}%`);
      exitCode = 1;
    } else {
      console.log(`✓ Puerta ${gate.mode}: ${Math.round(rate * 100)}% ≥ ${Math.round(gate.value * 100)}%`);
    }
  }
} finally {
  await container.close();
}
process.exitCode = exitCode;
