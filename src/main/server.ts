import { resolve } from 'node:path';
import { createPino, PinoLogger } from '../infrastructure/logging/pino-logger.js';
import { createApp } from '../presentation/http/app.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL, config.LOG_PRETTY));
const container = await buildContainer(config, logger);
const app = createApp({ ...container.http, publicDir: resolve(config.PUBLIC_DIR) });

const server = app.listen(config.PORT, config.HOST, () => {
  logger.info('GraphRAG escuchando', { url: `http://${config.HOST}:${config.PORT}`, ...container.http.info });
});

const resumed = await container.resumeUnfinished();
if (resumed) logger.info('Ingestas pendientes re-encoladas', { count: resumed });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Apagando', { signal });
  server.close();
  // La cola deja de tomar trabajos y espera (acotado) a los activos. Lo que quede a medias se
  // reintenta: pg-boss lo expira y lo toma otra réplica; la cola en proceso lo recupera al arrancar.
  await container.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
