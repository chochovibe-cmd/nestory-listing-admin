export function gptPrepareRetryDelay(failure: unknown, retries: number): number | null {
  if (retries >= 2) return null;
  const retryable = failure instanceof TypeError ||
    (typeof failure === "number" && failure >= 500 && failure < 600 && failure !== 503);
  return retryable ? 4000 * 2 ** retries : null;
}
