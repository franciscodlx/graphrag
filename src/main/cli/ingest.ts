/**
 * Ingesta por línea de comandos (sin servidor): `pnpm ingest samples/`, `pnpm ingest a.md b.pdf c.docx`
 * o `pnpm ingest https://…`.
 * Usa los mismos casos de uso que la API y espera a que termine el procesamiento.
 */
import { createPino, PinoLogger } from '../../infrastructure/logging/pino-logger.js';
import { loadConfig } from '../config.js';
import { buildContainer } from '../container.js';
import { ingestFiles } from './files.js';

const LABEL = { duplicate: '= sin cambios', replaced: '↻ reemplazado', queued: '+ encolado' } as const;

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Uso: pnpm ingest <fichero|directorio|url>...   (md, txt, pdf, docx, html)');
  process.exit(1);
}

const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL, true));
const container = await buildContainer(config, logger);

try {
  await ingestFiles(container, args, (item, outcome, format) => {
    console.log(`${LABEL[outcome]}  [${format}] ${item}`);
  });

  const docs = await container.http.manageDocuments.list();
  console.table(
    docs.map((d) => ({
      título: d.title,
      estado: d.status,
      fragmentos: d.stats?.chunks ?? '-',
      entidades: d.stats?.entities ?? '-',
      relaciones: d.stats?.relations ?? '-',
      'sin grounding': d.stats?.ungroundedRelations ?? '-',
      aproximadas: d.stats?.fuzzyGroundedRelations ?? '-',
      extraídos: d.stats?.extractedChunks ?? '-',
      reaprovechados: d.stats?.reusedChunks ?? '-',
      error: d.error ?? '',
    })),
  );
  console.log(await container.http.exploreGraph.stats());
} finally {
  await container.close();
}
