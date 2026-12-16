import { setTimeout as delay } from 'node:timers/promises';
import { tripAdvisorMarkdown } from './trip-advisor-luna';

export type Proposal = { order: number[]; reason: string };
type Details = { planId: number; routeId: number; selected: number; model: string };

// Keep both attempts inside the old single-request timeout, leaving time for road validation.
const timeouts = [30_000, 20_000];

export function requestManualRoutes(body: string, details: Details, warn: (message: string) => void) {
  return requestRouteProposals(body, details, warn, reply => {
    const routes = reply?.routes;
    const usable = Array.isArray(routes) ? routes.slice(0, 4).filter(route =>
      Array.isArray(route?.order) && route.order.includes(details.selected) &&
      route.order.every(Number.isSafeInteger) && typeof route.reason === 'string') : [];
    return usable.length ? usable as Proposal[] : null;
  });
}

export async function requestRouteProposals<T>(body: string, details: Details | Omit<Details, 'selected'>,
  warn: (message: string) => void, decode: (reply: Record<string, unknown>) => T | null, attempts = timeouts) {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    warn(JSON.stringify({ ...details, failure: 'missing_key', action: 'local_schedule', attempt: 0 }));
    return { routes: null, apiRequests: 0 };
  }
  let apiRequests = 0;
  for (const timeoutMs of attempts) {
    apiRequests++;
    const started = Date.now();
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response | undefined;
    let failure = 'network';
    let retryable = true;
    let waitMs = 400;
    try {
      response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', redirect: 'error', signal, body,
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      });
      if (!response.ok) {
        failure = 'http';
        retryable = [408, 409, 429].includes(response.status) || response.status >= 500;
        const retryAfter = response.headers?.get('retry-after');
        if (retryAfter) {
          const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          if (Number.isFinite(ms)) waitMs = Math.max(waitMs, ms);
        }
        await response.body?.cancel();
      } else {
        failure = 'invalid_response';
        const reply = await response.json();
        if (reply?.status !== 'completed') {
          failure = reply?.incomplete_details?.reason === 'max_output_tokens' ? 'output_limit' : 'incomplete';
        } else {
          failure = 'invalid_routes';
          const routes = decode(JSON.parse(tripAdvisorMarkdown(reply)));
          if (routes) return { routes, apiRequests };
        }
      }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) failure = 'timeout';
    }
    const retry = retryable && apiRequests < attempts.length && waitMs <= 2000;
    // Never log the provider body, exception message, passenger data or authorization headers.
    const requestId = response?.headers?.get('x-request-id');
    warn(JSON.stringify({ ...details, failure, attempt: apiRequests, timeoutMs, elapsedMs: Date.now() - started,
      httpStatus: response?.status, requestId: /^req_[\w-]{1,100}$/.test(requestId ?? '') ? requestId : undefined,
      action: retry ? 'retry' : 'local_schedule', retryAfterMs: retry ? waitMs : undefined }));
    if (!retry) break;
    await delay(waitMs);
  }
  return { routes: null, apiRequests };
}
