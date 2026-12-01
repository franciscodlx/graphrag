import { describe, expect, it } from 'vitest';
import { JsonStringFieldReader } from '../../src/infrastructure/llm/json-string-field-reader.js';

/** Alimenta el lector con el JSON partido en trozos de `size` caracteres. */
function feed(json: string, size: number): string {
  const reader = new JsonStringFieldReader('answer');
  let out = '';
  for (let i = 0; i < json.length; i += size) out += reader.push(json.slice(i, i + size));
  return out;
}

describe('JsonStringFieldReader', () => {
  const value = 'Línea 1 [R1]\n"citado" \\ tab\t y emoji 😀 — fin';
  const json = JSON.stringify({ answer: value, insufficient_context: false });

  it.each([1, 2, 3, 7, json.length])('decodifica igual con trozos de %i caracteres', (size) => {
    expect(feed(json, size)).toBe(value);
  });

  it('decodifica \\uXXXX partido entre trozos', () => {
    const reader = new JsonStringFieldReader('answer');
    expect(reader.push('{"answer":"a\\u00')).toBe('a');
    expect(reader.push('e9b"}')).toBe('éb');
  });

  it('ignora lo anterior al campo y deja de emitir al cerrarse la cadena', () => {
    const reader = new JsonStringFieldReader('answer');
    expect(reader.push('{"other":"x", "answer" : "ho')).toBe('ho');
    expect(reader.push('la", "z": "no"}')).toBe('la');
    expect(reader.push('más')).toBe('');
  });
});
