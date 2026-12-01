import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { type FetchedResource, type UrlFetcher } from '../../application/ports/importing.js';
import { PayloadTooLargeError, SourceUnavailableError, ValidationError } from '../../domain/shared/errors.js';

export interface SafeFetcherSettings {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects: number;
  /** Solo para desarrollo/tests: permite IPs privadas y de loopback. */
  readonly allowPrivateNetworks: boolean;
  readonly userAgent: string;
}

/** Rangos no enrutables públicamente: loopback, privados, link-local (metadatos cloud), CGNAT, multicast… */
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['2001:db8::', 32],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    // IPv4 embebida en IPv6 (::ffff:127.0.0.1) se evalúa como IPv4.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (mapped) return isPublicAddress(mapped);
    return !BLOCKED.check(address, 'ipv6');
  }
  return !BLOCKED.check(address, 'ipv4');
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Descarga de URLs con defensa SSRF (ADR-008). La IP se valida **en el momento de conectar** (en el
 * `lookup` del socket), no antes: así un DNS que cambia de respuesta entre comprobación y conexión
 * (DNS rebinding) no puede colar una IP interna. Las redirecciones se siguen a mano y cada salto se
 * vuelve a validar. Tamaño y tiempo acotados.
 */
export class SafeHttpFetcher implements UrlFetcher {
  constructor(private readonly settings: SafeFetcherSettings) {}

  async fetch(url: URL): Promise<FetchedResource> {
    const signal = AbortSignal.timeout(this.settings.timeoutMs);
    let current = url;
    for (let hop = 0; hop <= this.settings.maxRedirects; hop++) {
      const response = await this.request(current, signal);
      const status = response.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        response.resume();
        const location = response.headers.location;
        if (!location) throw new SourceUnavailableError(`Redirección ${status} sin destino.`);
        current = new URL(location, current);
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          throw new ValidationError('La URL redirige a un protocolo no permitido.');
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        throw new SourceUnavailableError(`La URL respondió ${status}.`);
      }
      const bytes = await this.readBody(response);
      return {
        url: current.href,
        bytes,
        mediaType: response.headers['content-type'] ?? null,
        filename: filenameOf(response.headers['content-disposition'], current),
      };
    }
    throw new SourceUnavailableError(`Demasiadas redirecciones (máx. ${this.settings.maxRedirects}).`);
  }

  private request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    // Con una IP literal Node no llama a `lookup`: se valida aquí.
    if (isIP(hostname) && !this.allowed(hostname)) return Promise.reject(blockedError());
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = client.get(
        url,
        {
          signal,
          lookup: this.guardedLookup,
          headers: {
            'user-agent': this.settings.userAgent,
            accept:
              'text/html, application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document, text/markdown, text/plain;q=0.9, */*;q=0.1',
          },
        },
        resolve,
      );
      req.on('error', (error) => {
        reject(translate(error, signal));
      });
    });
  }

  private readonly guardedLookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      const usable = addresses.filter((a) => this.allowed(a.address));
      if (!usable.length) {
        callback(blockedError(), '', 0);
        return;
      }
      if (options.all) callback(null, usable);
      else callback(null, usable[0]?.address ?? '', usable[0]?.family ?? 4);
    });
  };

  private allowed(address: string): boolean {
    return this.settings.allowPrivateNetworks || isPublicAddress(address);
  }

  private async readBody(response: IncomingMessage): Promise<Uint8Array> {
    const max = this.settings.maxBytes;
    if (Number(response.headers['content-length'] ?? 0) > max) {
      response.destroy();
      throw tooLarge(max);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) {
        response.destroy();
        throw tooLarge(max);
      }
      chunks.push(chunk);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }
}

const blockedError = (): ValidationError =>
  new ValidationError('La URL apunta a una dirección privada o reservada: no se permite.');

const tooLarge = (max: number): PayloadTooLargeError =>
  new PayloadTooLargeError(`El recurso supera ${Math.round(max / 1024 / 1024)} MB.`);

function translate(error: Error, signal: AbortSignal): Error {
  if (error instanceof ValidationError) return error;
  if (signal.aborted) return new SourceUnavailableError('La URL tardó demasiado en responder.');
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    return new SourceUnavailableError('No se pudo resolver el dominio.');
  return new SourceUnavailableError(`No se pudo descargar la URL (${code ?? error.message}).`, {
    cause: error,
  });
}

function filenameOf(disposition: string | undefined, url: URL): string | null {
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition ?? '')?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim().replace(/^"|"$/g, ''));
    } catch {
      /* nombre mal codificado: se ignora */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition ?? '')?.[1];
  if (plain) return plain.trim();
  const last = url.pathname.split('/').filter(Boolean).pop();
  if (!last) return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
