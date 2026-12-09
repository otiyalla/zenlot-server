import type { Event } from '@sentry/nestjs';

/**
 * Skip HTTP breadcrumbs/spans for requests whose URL carries a market-data
 * credential. Error handling alone cannot scrub auto-instrumented requests.
 */
export function hasProviderKeyInUrl(url: string): boolean {
  const query = url.indexOf('?');
  if (query === -1) return false;
  const fragment = url.indexOf('#', query + 1);
  const params = new URLSearchParams(
    url.slice(query + 1, fragment === -1 ? undefined : fragment),
  );
  for (const name of params.keys()) {
    if (name.toLowerCase().replace(/[_-]/g, '') === 'apikey') return true;
  }
  return false;
}

const TRADE_DATE_RANGE_ROUTES = new Set([
  '/trade/range',
  '/trade/symbol/range',
]);

export function isTradeDateRangeUrl(url: string): boolean {
  try {
    const { pathname } = new URL(url, 'http://localhost');
    return TRADE_DATE_RANGE_ROUTES.has(pathname.replace(/\/$/, ''));
  } catch {
    return false;
  }
}

/** Keep the route and error, but never attach private history filters. */
export function redactTradeDateRangeQuery<T extends Event>(event: T): T {
  const url = event.request?.url;
  if (!url || !isTradeDateRangeUrl(url)) return event;
  const request = { ...event.request, url: url.split(/[?#]/, 1)[0] };
  delete request.query_string;
  return { ...event, request };
}
