import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { type z } from 'zod';
import { type Logger } from '../../application/ports/system.js';
import { ModelRefusalError, ProviderError } from '../../domain/shared/errors.js';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ClaudeSettings {
  readonly model: string;
  readonly effort: Effort;
  readonly maxTokens: number;
  /** Fallback del lado del servidor ante una negativa del modelo (beta server-side-fallback). */
  readonly fallbacks: boolean;
}

interface StructuredRequest<S extends z.ZodType> {
  readonly operation: string;
  readonly settings: ClaudeSettings;
  readonly system: string;
  readonly user: string;
  readonly schema: S;
}

/**
 * Envoltura mínima sobre el SDK oficial para llamadas con salida estructurada:
 *  - valida la respuesta contra un esquema Zod (`betaZodOutputFormat`),
 *  - `parse` espera la respuesta completa; `stream` además entrega el texto según llega,
 *  - trata `refusal` y `max_tokens` como errores tipados,
 *  - registra el uso de tokens (incluida la caché) de cada llamada.
 * Los reintentos ante 429/5xx/red los hace el propio SDK (`maxRetries`).
 */
export class ClaudeStructuredClient {
  constructor(
    private readonly client: Anthropic,
    private readonly logger: Logger,
  ) {}

  async parse<S extends z.ZodType>(input: StructuredRequest<S>): Promise<z.infer<S>> {
    const started = Date.now();
    let response;
    try {
      response = await this.client.beta.messages.parse(request(input));
    } catch (error) {
      throw translate(error, input.operation);
    }
    return this.finish(input, response, started);
  }

  /**
   * Igual que `parse`, pero en streaming: `onText` recibe los trozos crudos del JSON generado
   * (quien llama decide qué extraer de ellos). Devuelve el objeto validado al terminar.
   */
  async stream<S extends z.ZodType>(
    input: StructuredRequest<S> & { onText: (delta: string) => void; signal?: AbortSignal },
  ): Promise<z.infer<S>> {
    const started = Date.now();
    let response;
    try {
      const stream = this.client.beta.messages.stream(
        request(input),
        input.signal ? { signal: input.signal } : undefined,
      );
      stream.on('text', (delta) => {
        input.onText(delta);
      });
      response = await stream.finalMessage();
    } catch (error) {
      throw translate(error, input.operation);
    }
    return this.finish(input, response, started);
  }

  private finish<S extends z.ZodType>(
    input: StructuredRequest<S>,
    response: {
      model: string;
      stop_reason: string | null;
      stop_details?: { category?: string | null } | null;
      usage: {
        input_tokens: number;
        output_tokens: number;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      };
      parsed_output: z.infer<S> | null;
    },
    started: number,
  ): z.infer<S> {
    const { operation, settings } = input;
    this.logger.debug('Llamada a Claude', {
      operation,
      model: response.model,
      stopReason: response.stop_reason,
      ms: Date.now() - started,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens,
      cacheWriteTokens: response.usage.cache_creation_input_tokens,
    });

    if (response.stop_reason === 'refusal') {
      const category = response.stop_details?.category ?? null;
      throw new ModelRefusalError(`Claude declinó la operación "${operation}".`, category);
    }
    if (response.stop_reason === 'max_tokens') {
      throw new ProviderError(
        `La respuesta de "${operation}" se truncó (max_tokens=${settings.maxTokens}).`,
        {
          retryable: false,
        },
      );
    }
    if (response.parsed_output === null) {
      throw new ProviderError(`La respuesta de "${operation}" no cumple el esquema esperado.`);
    }
    return response.parsed_output;
  }
}

function request<S extends z.ZodType>(input: StructuredRequest<S>) {
  const { settings } = input;
  return {
    model: settings.model,
    max_tokens: settings.maxTokens,
    ...(settings.fallbacks
      ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
      : {}),
    // El system prompt es estable entre llamadas: se cachea y abarata la ingesta masiva.
    system: [{ type: 'text' as const, text: input.system, cache_control: { type: 'ephemeral' as const } }],
    messages: [{ role: 'user' as const, content: input.user }],
    output_config: { effort: settings.effort, format: betaZodOutputFormat(input.schema) },
  };
}

function translate(error: unknown, operation: string): Error {
  // Cancelación pedida por quien llama: no es un fallo del proveedor.
  if (error instanceof Anthropic.APIUserAbortError) return error;
  // Sin credenciales el SDK falla antes de llamar a la API, con un Error genérico.
  if (error instanceof Error && /resolve authentication method/i.test(error.message)) {
    return new ProviderError('No hay credenciales de Anthropic: define ANTHROPIC_API_KEY en .env.', {
      cause: error,
      retryable: false,
    });
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError('Credenciales de Anthropic inválidas o ausentes (ANTHROPIC_API_KEY).', {
      cause: error,
      retryable: false,
    });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError(`Límite de uso de Anthropic alcanzado en "${operation}".`, { cause: error });
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new ProviderError(`Petición rechazada por Anthropic en "${operation}": ${error.message}`, {
      cause: error,
      retryable: false,
    });
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(`Error de Anthropic (${error.status ?? 'red'}) en "${operation}".`, {
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}
