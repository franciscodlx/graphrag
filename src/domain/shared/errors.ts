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

/** Falla de un proveedor externo (LLM, embeddings) del que dependemos. */
export class ProviderError extends DomainError {
  readonly code = 'provider_error';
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
