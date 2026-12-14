/** Build complete fresh in-memory results. Never swallow an unrelated failure. */
export async function rebuildWithOptionalDirectTransferRetry<T>(input: {
  build: (suppressedRouteIds: readonly number[]) => Promise<T>;
  retryRouteId: (error: unknown) => number | null;
  canSuppress: (routeId: number) => Promise<boolean>;
  onRetry?: (routeId: number, attempt: number) => void;
}): Promise<{ result: T; suppressedRouteIds: number[] }> {
  const suppressedRouteIds: number[] = [];
  for (;;) {
    try {
      const result = await input.build(suppressedRouteIds.slice());
      return { result, suppressedRouteIds: suppressedRouteIds.slice() };
    } catch (error) {
      const id = input.retryRouteId(error);
      if (id === null || !Number.isSafeInteger(id) || id <= 0 ||
          suppressedRouteIds.includes(id) || suppressedRouteIds.length >= 2 ||
          !(await input.canSuppress(id))) throw error;
      suppressedRouteIds.push(id);
      input.onRetry?.(id, suppressedRouteIds.length);
    }
  }
}
