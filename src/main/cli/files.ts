import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { type Container } from '../container.js';

const ACCEPTED = new Set(['.md', '.txt', '.markdown', '.pdf', '.docx', '.html', '.htm']);

const isUrl = (arg: string): boolean => /^https?:\/\//i.test(arg);

/** Expande ficheros y directorios (no recursivo) a la lista de ficheros admitidos, ordenada. */
export async function collectFiles(paths: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const p of paths) {
    if (isUrl(p)) continue;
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

export type IngestOutcome = 'duplicate' | 'replaced' | 'queued';

/**
 * Envía ficheros (md, txt, pdf, docx, html) y URLs a la ingesta, idempotente por contenido, y
 * espera a que termine. Todo pasa por `ImportDocument`, igual que la API.
 */
export async function ingestFiles(
  container: Container,
  paths: readonly string[],
  onItem: (item: string, outcome: IngestOutcome, format: string) => void = () => undefined,
): Promise<void> {
  const outcome = (r: { duplicate: boolean; replaced: boolean }): IngestOutcome =>
    r.duplicate ? 'duplicate' : r.replaced ? 'replaced' : 'queued';
  for (const file of await collectFiles(paths)) {
    const result = await container.http.importDocument.fromFile({
      bytes: new Uint8Array(await readFile(file)),
      filename: basename(file),
      source: `file://${file}`,
    });
    onItem(file, outcome(result), result.format);
  }
  for (const url of paths.filter(isUrl)) {
    const result = await container.http.importDocument.fromUrl({ url });
    onItem(url, outcome(result), result.format);
  }
  await container.queue.drain();
}
