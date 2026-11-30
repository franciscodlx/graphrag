export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface ContentHasher {
  hash(content: string): string;
}

/** Comprobación de una dependencia para `/readyz`. */
export interface HealthCheck {
  readonly name: string;
  check(): Promise<void>;
}
