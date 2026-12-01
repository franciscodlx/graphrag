/**
 * Réplica de procesamiento sin HTTP (ADR-009): consume la cola pg-boss de ingesta. Se escala
 * lanzando varias (`pnpm worker` en varias terminales, o `docker compose ... --scale worker=3`);
 * pg-boss garantiza que cada documento lo procese una sola réplica a la vez.
 */
import { createPino, PinoLogger } from '../infrastructure/logging/pino-logger.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

// Un worker siempre consume, aunque el .env compartido diga QUEUE_CONSUME=false para la API.
const config = { ...loadConfig(), QUEUE_CONSUME: true };
const logger = new PinoLogger(createPino(config.LOG_LEVEL, config.LOG_PRETTY));
if (config.queueDriver !== 'pg-boss') {
  logger.error('`pnpm worker` necesita la cola pg-boss (STORAGE_DRIVER=postgres y QUEUE_DRIVER=pg-boss).');
  process.exit(1);
}
const container = await buildContainer(config, logger);
logger.info('Worker de ingesta listo', { ...container.http.info });

const timer = setInterval(() => {
  void container.queue.stats().then((stats) => {
    logger.debug('Estado de la cola', { ...stats });
  });
}, 60_000);
timer.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Apagando worker', { signal });
  await container.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
