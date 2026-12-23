/**
 * Stands in for Prisma Accelerate by stubbing global `fetch`, so a real Prisma
 * client builds its errors exactly as it does in production.
 */

/** The body Cloudflare returned in production (trimmed to the fields Prisma keeps). */
export const CLOUDFLARE_1102 = {
  type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1102/',
  title: 'Error 1102: Worker exceeded resource limits',
  status: 503,
  error_code: 1102,
  error_name: 'worker_exceeded_resources',
  cloudflare_error: true,
  zone: 'accelerate.prisma-data.net',
};

export const ACCELERATE_TEST_URL =
  'prisma://accelerate.prisma-data.net/?api_key=test';

/**
 * An HTTP reply, or an error for `fetch` to reject with (a dropped socket).
 * `delayMs` holds the reply back, like a query that runs into a timeout.
 */
export type AccelerateReply =
  | { status: number; body: unknown; delayMs?: number }
  | Error;

export const outage1102: AccelerateReply = {
  status: 503,
  body: CLOUDFLARE_1102,
};

export const ok = (data: unknown): AccelerateReply => ({
  status: 200,
  body: { data },
});

/**
 * Connection info and transaction start/commit/rollback always succeed. Each
 * query takes the next of `replies`; `queries` records `model.operation` for
 * each one, with ` (tx)` appended inside an interactive transaction.
 */
export function stubAccelerate(replies: AccelerateReply[]): {
  queries: string[];
  restore: () => void;
} {
  const realFetch = global.fetch;
  const queries: string[] = [];

  global.fetch = jest.fn((url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/connection-info') {
      return Promise.resolve(
        Response.json({
          provider: 'postgres',
          connectionInfo: { supportsRelationJoins: true },
        }),
      );
    }
    if (path === '/transaction/start') {
      return Promise.resolve(Response.json({ id: 'tx-1' }));
    }
    if (/^\/transaction\/[^/]+\/(commit|rollback)$/.test(path)) {
      return Promise.resolve(Response.json({}));
    }

    const { model, operation } = JSON.parse(init?.body as string) as {
      model: string;
      operation: string;
    };
    const inTx = path.startsWith('/transaction/');
    queries.push(`${model}.${operation}${inTx ? ' (tx)' : ''}`);

    const reply = replies.shift() ?? new Error('no reply stubbed');
    if (reply instanceof Error) return Promise.reject(reply);
    const response = Response.json(reply.body, { status: reply.status });
    if (!reply.delayMs) return Promise.resolve(response);
    return new Promise<Response>((resolve) =>
      setTimeout(() => resolve(response), reply.delayMs),
    );
  }) as unknown as typeof fetch;

  return {
    queries,
    restore: () => {
      global.fetch = realFetch;
    },
  };
}
