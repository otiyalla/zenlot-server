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

/** Auth routes whose bodies carry email addresses, passwords, or one-time tokens. */
export function isSensitiveAuthRequestUrl(url: string): boolean {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return /^\/auth\/(?:email-change|email-verification|account-recovery)(?:\/|$)/.test(
      path,
    );
  } catch {
    return false;
  }
}

/** Keep diagnostic context, but omit app credentials and private trade filters. */
export function redactSensitiveRequestData<T extends Event>(event: T): T {
  const { request } = event;
  if (!request) return event;

  // Sentry recognizes standard Authorization headers, but Zenlot's auth
  // guard uses the custom accessToken header. Match every casing.
  let headers = request.headers;
  if (
    headers &&
    Object.keys(headers).some((name) => name.toLowerCase() === 'accesstoken')
  ) {
    headers = Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => name.toLowerCase() !== 'accesstoken',
      ),
    );
  }

  const url = request.url;
  if (url && isTradeDateRangeUrl(url)) {
    const redactedRequest = { ...request, url: url.split(/[?#]/, 1)[0] };
    delete redactedRequest.query_string;
    if (headers !== request.headers) redactedRequest.headers = headers;

    // Fastify can use the raw URL as a fallback trace name, even when
    // inbound tracing is suppressed. Sentry serializes this metadata in
    // the envelope header, separately from the already-redacted request.
    const redactedEvent = { ...event, request: redactedRequest };
    if (event.transaction) {
      redactedEvent.transaction = event.transaction.split(/[?#]/, 1)[0];
    }
    const trace = event.sdkProcessingMetadata?.dynamicSamplingContext;
    if (trace?.transaction) {
      redactedEvent.sdkProcessingMetadata = {
        ...event.sdkProcessingMetadata,
        dynamicSamplingContext: {
          ...trace,
          transaction: trace.transaction.split(/[?#]/, 1)[0],
        },
      };
    }
    return redactedEvent;
  }

  const redactBody = url && isSensitiveAuthRequestUrl(url) && 'data' in request;
  if (headers === request.headers && !redactBody) return event;
  const redactedRequest = { ...request };
  if (headers !== request.headers) redactedRequest.headers = headers;
  if (redactBody) delete redactedRequest.data;
  return { ...event, request: redactedRequest };
}
