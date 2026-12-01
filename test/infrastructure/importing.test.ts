import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectFormat } from '../../src/domain/documents/formats.js';
import {
  PayloadTooLargeError,
  SourceUnavailableError,
  ValidationError,
} from '../../src/domain/shared/errors.js';
import { htmlNodeToText } from '../../src/infrastructure/importing/html-to-text.js';
import { isPublicAddress, SafeHttpFetcher } from '../../src/infrastructure/importing/safe-http-fetcher.js';
import { DefaultTextExtractor } from '../../src/infrastructure/importing/text-extractor.js';
import { parseHTML } from 'linkedom';

const sample = (name: string): Uint8Array => new Uint8Array(readFileSync(`samples/formats/${name}`));
const extractor = new DefaultTextExtractor();

describe('extracción de texto (ejemplos reales de samples/formats)', () => {
  it('PDF: texto de las páginas y título de los metadatos', async () => {
    const bytes = sample('07-auditoria-sensoria.pdf');
    const result = await extractor.extract(detectFormat(bytes), bytes);
    expect(result.title).toBe('Informe de auditoría de calidad a Sensoria Ltda.');
    expect(result.text).toContain('Calidad Norte S.C.');
    expect(result.text.replace(/\s+/g, ' ')).toContain('firma auditora externa dirigida por Raúl Medina');
  });

  it('DOCX: conserva encabezados como Markdown', async () => {
    const bytes = sample('08-evaluacion-termika.docx');
    const result = await extractor.extract(detectFormat(bytes), bytes);
    expect(result.text).toMatch(/^# Evaluación técnica de Termika S\.A\./);
    expect(result.text).toContain('## Piloto');
    expect(result.text).toContain('Sofía Rentería');
  });

  it('HTML: solo el contenido principal (sin menú, pie, aside ni scripts)', async () => {
    const bytes = sample('09-nota-prensa-aurora.html');
    const result = await extractor.extract(detectFormat(bytes, { filename: 'x.html' }), bytes);
    expect(result.title).toBe('Nébula Biotech amplía el Proyecto Aurora a Guadalajara');
    expect(result.text).toContain('- Instalación de 2.400 sensores TK-9');
    expect(result.text).toContain('monitorizará también el almacén de Guadalajara');
    for (const noise of ['Empleo', 'Política de cookies', 'Noticias relacionadas', 'analytics']) {
      expect(result.text).not.toContain(noise);
    }
  });

  it('PDF dañado y texto no UTF-8 dan errores claros', async () => {
    await expect(extractor.extract('pdf', new TextEncoder().encode('%PDF-1.4 roto'))).rejects.toThrow(/PDF/);
    await expect(extractor.extract('text', new Uint8Array([0xff, 0xfe, 0xfd]))).rejects.toThrow(/UTF-8/);
  });

  it('HTML → texto: párrafos, <br>, listas y tablas', () => {
    const { document } = parseHTML(
      '<html><body><h2>Tabla</h2><p>uno\n   dos<br>tres</p><ul><li>a</li><li>b</li></ul>' +
        '<table><tr><th>K</th><th>V</th></tr><tr><td>x</td><td>1</td></tr></table></body></html>',
    );
    expect(htmlNodeToText(document.body)).toBe(
      '## Tabla\n\nuno dos\ntres\n\n- a\n- b\n\n| K | V |\n| x | 1 |',
    );
  });
});

describe('defensa SSRF', () => {
  it.each([
    ['127.0.0.1', false],
    ['10.1.2.3', false],
    ['172.20.0.1', false],
    ['192.168.1.10', false],
    ['169.254.169.254', false], // metadatos de la nube
    ['100.64.0.1', false],
    ['0.0.0.0', false],
    ['::1', false],
    ['fd00::1', false],
    ['fe80::1', false],
    ['::ffff:127.0.0.1', false],
    ['8.8.8.8', true],
    ['2606:4700:4700::1111', true],
    ['localhost', false],
  ])('%s es pública: %s', (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });
});

describe('SafeHttpFetcher contra un servidor local', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/doc.md') {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }).end('# Hola\n\nmundo');
      } else if (req.url === '/salto') {
        res.writeHead(302, { location: '/doc.md' }).end();
      } else if (req.url === '/bucle') {
        res.writeHead(302, { location: '/bucle' }).end();
      } else if (req.url === '/a-file') {
        res.writeHead(302, { location: 'file:///etc/passwd' }).end();
      } else if (req.url === '/grande') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(5000));
      } else if (req.url === '/descarga') {
        res
          .writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': "attachment; filename*=UTF-8''informe%20t%C3%A9cnico.pdf",
          })
          .end('%PDF-');
      } else if (req.url === '/lento') {
        setTimeout(() => res.end('tarde'), 2000);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const fetcher = (overrides: Partial<ConstructorParameters<typeof SafeHttpFetcher>[0]> = {}) =>
    new SafeHttpFetcher({
      maxBytes: 1000,
      timeoutMs: 500,
      maxRedirects: 3,
      allowPrivateNetworks: true,
      userAgent: 'test',
      ...overrides,
    });

  it('por defecto bloquea loopback, también vía nombre DNS (localhost)', async () => {
    const strict = fetcher({ allowPrivateNetworks: false });
    await expect(strict.fetch(new URL(`${base}/doc.md`))).rejects.toThrow(/privada o reservada/);
    const port = new URL(base).port;
    await expect(strict.fetch(new URL(`http://localhost:${port}/doc.md`))).rejects.toThrow(ValidationError);
  });

  it('sigue redirecciones y devuelve la URL final, el tipo y el contenido', async () => {
    const result = await fetcher().fetch(new URL(`${base}/salto`));
    expect(result.url).toBe(`${base}/doc.md`);
    expect(result.mediaType).toContain('text/markdown');
    expect(new TextDecoder().decode(result.bytes)).toBe('# Hola\n\nmundo');
  });

  it('toma el nombre de content-disposition (RFC 5987)', async () => {
    expect((await fetcher().fetch(new URL(`${base}/descarga`))).filename).toBe('informe técnico.pdf');
  });

  it('corta bucles de redirección, protocolos no http, 404, tamaño y tiempo', async () => {
    const f = fetcher();
    await expect(f.fetch(new URL(`${base}/bucle`))).rejects.toThrow(/Demasiadas redirecciones/);
    await expect(f.fetch(new URL(`${base}/a-file`))).rejects.toThrow(ValidationError);
    await expect(f.fetch(new URL(`${base}/nada`))).rejects.toThrow(SourceUnavailableError);
    await expect(f.fetch(new URL(`${base}/grande`))).rejects.toThrow(PayloadTooLargeError);
    await expect(f.fetch(new URL(`${base}/lento`))).rejects.toThrow(/tardó demasiado/);
  });
});
