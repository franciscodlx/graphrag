/**
 * Errores de dominio con un `code` estable. Las capas externas (HTTP, CLI) los traducen a su
 * protocolo sin depender del mensaje.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationError extends DomainError {
  readonly code = 'validation_error';
}

export class NotFoundError extends DomainError {
  readonly code = 'not_found';
}

export class ConflictError extends DomainError {
  readonly code = 'conflict';
}

export class AuthenticationError extends DomainError {
  readonly code = 'unauthenticated';
}

/**
 * Falla de un proveedor externo (LLM, embeddings) del que dependemos. `retryable` distingue lo
 * transitorio (límite de uso, 5xx, red) de lo que fallará igual al repetirlo (credenciales,
 * petición inválida): la cola de ingesta solo reintenta lo primero.
 */
export class ProviderError extends DomainError {
  readonly code = 'provider_error';
  readonly retryable: boolean;

  constructor(message: string, options?: ErrorOptions & { retryable?: boolean }) {
    super(message, options);
    this.retryable = options?.retryable ?? true;
  }
}

/** El modelo declinó la petición (stop_reason = refusal). No es reintentable tal cual. */
export class ModelRefusalError extends DomainError {
  readonly code = 'model_refusal';

  constructor(
    message: string,
    readonly category: string | null,
  ) {
    super(message);
  }
}

/** Formato de fichero que no sabemos convertir a texto. */
export class UnsupportedFormatError extends DomainError {
  readonly code = 'unsupported_format';
}

/** El contenido supera el tamaño máximo admitido. */
export class PayloadTooLargeError extends DomainError {
  readonly code = 'payload_too_large';
}

/** No se pudo obtener un recurso remoto (DNS, timeout, estado HTTP no 2xx). */
export class SourceUnavailableError extends DomainError {
  readonly code = 'source_unavailable';
}
