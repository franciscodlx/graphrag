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

/**
 * Envoltura mínima sobre el SDK oficial para llamadas con salida estructurada:
 *  - valida la respuesta contra un esquema Zod (`messages.parse` + `betaZodOutputFormat`),
 *  - trata `refusal` y `max_tokens` como errores tipados,
 *  - registra el uso de tokens (incluida la caché) de cada llamada.
 * Los reintentos ante 429/5xx/red los hace el propio SDK (`maxRetries`).
 */
export class ClaudeStructuredClient {
  constructor(
    private readonly client: Anthropic,
    private readonly logger: Logger,
  ) {}

  async parse<S extends z.ZodType>(input: {
    operation: string;
    settings: ClaudeSettings;
    system: string;
    user: string;
    schema: S;
  }): Promise<z.infer<S>> {
    const { operation, settings } = input;
    const started = Date.now();
    let response;
    try {
      response = await this.client.beta.messages.parse({
        model: settings.model,
        max_tokens: settings.maxTokens,
        ...(settings.fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
        // El system prompt es estable entre llamadas: se cachea y abarata la ingesta masiva.
        system: [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: input.user }],
        output_config: { effort: settings.effort, format: betaZodOutputFormat(input.schema) },
      });
    } catch (error) {
      throw translate(error, operation);
    }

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
      throw new ProviderError(`La respuesta de "${operation}" se truncó (max_tokens=${settings.maxTokens}).`);
    }
    if (response.parsed_output === null) {
      throw new ProviderError(`La respuesta de "${operation}" no cumple el esquema esperado.`);
    }
    return response.parsed_output;
  }
}

function translate(error: unknown, operation: string): Error {
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError('Credenciales de Anthropic inválidas o ausentes (ANTHROPIC_API_KEY).', {
      cause: error,
    });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError(`Límite de uso de Anthropic alcanzado en "${operation}".`, { cause: error });
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new ProviderError(`Petición rechazada por Anthropic en "${operation}": ${error.message}`, {
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(`Error de Anthropic (${error.status ?? 'red'}) en "${operation}".`, {
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}
