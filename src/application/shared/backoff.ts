/**
 * Espera antes del reintento `attempt` (1 = primer reintento): exponencial con tope y "equal
 * jitter" (la mitad fija, la otra mitad aleatoria) para que varias réplicas que fallan a la vez no
 * reintenten todas en el mismo instante. Es la misma forma que usa pg-boss con `retryBackoff`.
 */
export function backoffDelayMs(
  attempt: number,
  settings: { baseMs: number; maxMs: number },
  random: () => number = Math.random,
): number {
  const exponential = Math.min(settings.maxMs, settings.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential / 2 + (exponential / 2) * random());
}
