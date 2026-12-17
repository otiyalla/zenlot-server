// Credential-bearing workflows should not send request bodies or events to telemetry.
export function isPrivateAuthRoute(url: string): boolean {
  try {
    const pathname = decodeURIComponent(
      new URL(url, 'http://localhost').pathname,
    );
    return /^\/auth\/(?:email-change|email-verification|account-recovery)(?:\/|$)/.test(
      pathname,
    );
  } catch {
    return false;
  }
}

export function dropPrivateAuthEvent<
  T extends { request?: { url?: string }; transaction?: string },
>(event: T): T | null {
  const url = event.request?.url;
  const route = event.transaction?.replace(/^[A-Z]+\s+/, '');
  return (url && isPrivateAuthRoute(url)) ||
    (route && isPrivateAuthRoute(route))
    ? null
    : event;
}
