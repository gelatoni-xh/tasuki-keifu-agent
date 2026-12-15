export function positiveInteger(
  value: string | undefined,
  fallback: number,
  max = 100_000,
) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max)
    return fallback;
  return parsed;
}

export function nonNegativeInteger(
  value: string | undefined,
  fallback: number,
  max = 100_000,
) {
  if (value === undefined || !value.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max)
    return fallback;
  return parsed;
}

// Missing pricing is unknown, distinct from an explicitly configured free rate.
export function nonNegative(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export const DEFAULT_RESEARCH_CONCURRENCY = 4;
export const MAX_RESEARCH_CONCURRENCY = 8;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = Math.max(
    1,
    Math.min(MAX_RESEARCH_CONCURRENCY, Math.floor(concurrency || 1), items.length),
  );
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
