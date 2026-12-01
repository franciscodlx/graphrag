/**
 * Lee de forma incremental el valor de un campo de texto de un JSON que llega por trozos
 * (salida estructurada en streaming). Devuelve en cada `push` solo el texto nuevo ya decodificado,
 * sin esperar a que el JSON esté completo; una secuencia de escape partida entre dos trozos se
 * retiene hasta que llega entera. Al cerrarse la cadena deja de emitir.
 *
 * No valida el JSON: la respuesta final se valida contra el esquema igualmente.
 */
export class JsonStringFieldReader {
  private raw = '';
  private position = -1;
  private finished = false;
  private readonly opening: RegExp;

  constructor(field: string) {
    this.opening = new RegExp(`"${field.replace(/[^\w]/g, '')}"\\s*:\\s*"`);
  }

  push(chunk: string): string {
    if (this.finished) return '';
    this.raw += chunk;
    if (this.position < 0) {
      const match = this.opening.exec(this.raw);
      if (!match) return '';
      this.position = match.index + match[0].length;
    }
    let out = '';
    while (this.position < this.raw.length) {
      const char = this.raw.charAt(this.position);
      if (char === '"') {
        this.finished = true;
        break;
      }
      if (char !== '\\') {
        out += char;
        this.position++;
        continue;
      }
      const escape = this.raw[this.position + 1];
      if (escape === undefined) break; // escape incompleto: esperar al siguiente trozo
      if (escape === 'u') {
        const hex = this.raw.slice(this.position + 2, this.position + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        this.position += 6;
        continue;
      }
      out += ESCAPES[escape] ?? escape;
      this.position += 2;
    }
    return out;
  }
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
