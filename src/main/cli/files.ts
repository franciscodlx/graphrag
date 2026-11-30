import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { type Container } from '../container.js';

const ACCEPTED = new Set(['.md', '.txt', '.markdown']);

/** Expande ficheros y directorios (no recursivo) a la lista de ficheros admitidos, ordenada. */
export async function collectFiles(paths: readonly string[]): Promise<string[]> {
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
export function titleOf(file: string, content: string): string {
  return /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? basename(file, extname(file));
}

/** Envía los ficheros a la ingesta (idempotente por contenido) y espera a que termine. */
export async function ingestFiles(
  container: Container,
  paths: readonly string[],
  onFile: (file: string, outcome: 'duplicate' | 'replaced' | 'queued') => void = () => undefined,
): Promise<void> {
  for (const file of await collectFiles(paths)) {
    const content = await readFile(file, 'utf8');
    const result = await container.http.submitDocument.execute({
      title: titleOf(file, content),
      content,
      source: `file://${file}`,
    });
    onFile(file, result.duplicate ? 'duplicate' : result.replaced ? 'replaced' : 'queued');
  }
  await container.queue.drain();
}
