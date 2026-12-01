import { describe, expect, it } from 'vitest';
import {
  chooseTitle,
  cleanExtractedText,
  detectFormat,
  parseImportUrl,
} from '../../src/domain/documents/formats.js';
import { UnsupportedFormatError, ValidationError } from '../../src/domain/shared/errors.js';

/** Un carácter = un byte (firmas binarias escritas como cadenas Latin-1). */
const bytes = (text: string): Uint8Array =>
  Uint8Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('detección de formato', () => {
  it('confía en la firma de los bytes antes que en el tipo declarado', () => {
    expect(detectFormat(bytes('%PDF-1.7 ...'), { mediaType: 'text/plain', filename: 'x.txt' })).toBe('pdf');
    expect(detectFormat(bytes('PK\u0003\u0004....word/document.xml....'), { filename: 'x.pdf' })).toBe(
      'docx',
    );
  });

  it('distingue HTML, Markdown y texto', () => {
    expect(detectFormat(utf8('<!DOCTYPE html><p>hola</p>'))).toBe('html');
    expect(detectFormat(utf8('<p>hola</p>'), { mediaType: 'text/html; charset=utf-8' })).toBe('html');
    expect(detectFormat(utf8('# Título'), { filename: 'nota.md' })).toBe('markdown');
    expect(detectFormat(utf8('texto'), { mediaType: 'text/plain' })).toBe('text');
  });

  it('rechaza ZIP que no son Word, .doc antiguo, binarios y tipos desconocidos', () => {
    expect(() => detectFormat(bytes('PK\u0003\u0004xl/workbook.xml'))).toThrow(UnsupportedFormatError);
    expect(() => detectFormat(bytes('ÐÏ\u0011à¡±'))).toThrow(/\.doc/);
    expect(() => detectFormat(new Uint8Array([1, 0, 2]))).toThrow(UnsupportedFormatError);
    expect(() => detectFormat(utf8('{}'), { mediaType: 'application/json' })).toThrow(UnsupportedFormatError);
    expect(() => detectFormat(new Uint8Array())).toThrow(ValidationError);
  });
});

describe('limpieza y título', () => {
  it('quita ruido de maquetación y une palabras partidas con guion', () => {
    expect(cleanExtractedText('﻿La audito-\nría   \n\n\n\nfue\u0000 externa S.C.  ')).toBe(
      'La auditoría\n\nfue externa S.C.',
    );
  });

  it('elige título: declarado > metadatos > encabezado > nombre de fichero', () => {
    expect(chooseTitle(['  Mío ', 'Meta'], '# Encabezado', 'a.pdf')).toBe('Mío');
    expect(chooseTitle([null, 'Meta'], '# Encabezado', 'a.pdf')).toBe('Meta');
    expect(chooseTitle([null, ''], 'intro\n## Encabezado', 'a.pdf')).toBe('Encabezado');
    expect(chooseTitle([], 'sin encabezados', 'informe_anual-2026.docx')).toBe('informe anual 2026');
  });
});

describe('URL de importación', () => {
  it('admite http(s) y quita el fragmento', () => {
    expect(parseImportUrl(' https://ejemplo.com/a?b=1#sec ').href).toBe('https://ejemplo.com/a?b=1');
  });

  it('rechaza otros protocolos, credenciales y basura', () => {
    expect(() => parseImportUrl('file:///etc/passwd')).toThrow(ValidationError);
    expect(() => parseImportUrl('ftp://ejemplo.com/x')).toThrow(ValidationError);
    expect(() => parseImportUrl('https://user:pass@ejemplo.com/')).toThrow(/credenciales/);
    expect(() => parseImportUrl('no es una url')).toThrow(ValidationError);
  });
});
