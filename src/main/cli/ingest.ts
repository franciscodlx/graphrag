/**
 * Ingesta por línea de comandos (sin servidor): `pnpm ingest samples/` o `pnpm ingest a.md b.txt`.
 * Usa los mismos casos de uso que la API y espera a que termine el procesamiento.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { createPino, PinoLogger } from '../../infrastructure/logging/pino-logger.js';
import { loadConfig } from '../config.js';
import { buildContainer } from '../container.js';

const ACCEPTED = new Set(['.md', '.txt', '.markdown']);

async function collect(paths: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const p of paths) {
    const full = resolve(p);
    if ((await stat(full)).isDirectory()) {
      const entries = (await readdir(full)).sort();
      files.push(...entries.filter((e) => ACCEPTED.has(extname(e))).map((e) => join(full, e)));
    } else {
      files.push(full);
    }
  }
  return files;
}

/** Título = primer encabezado Markdown o, si no hay, el nombre del fichero. */
function titleOf(file: string, content: string): string {
  return /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? basename(file, extname(file));
}

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Uso: pnpm ingest <fichero|directorio>...');
  process.exit(1);
}

const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL, true));
const container = await buildContainer(config, logger);

try {
  const files = await collect(args);
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const result = await container.http.submitDocument.execute({
      title: titleOf(file, content),
      content,
      source: `file://${file}`,
    });
    console.log(
      `${result.duplicate ? '= sin cambios' : result.replaced ? '↻ reemplazado' : '+ encolado'}  ${file}`,
    );
  }
  await container.queue.drain();

  const docs = await container.http.manageDocuments.list();
  console.table(
    docs.map((d) => ({
      título: d.title,
      estado: d.status,
      fragmentos: d.stats?.chunks ?? '-',
      entidades: d.stats?.entities ?? '-',
      relaciones: d.stats?.relations ?? '-',
      'sin grounding': d.stats?.ungroundedRelations ?? '-',
      error: d.error ?? '',
    })),
  );
  console.log(await container.http.exploreGraph.stats());
} finally {
  await container.close();
}
