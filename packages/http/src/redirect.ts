const credentials = ["authorization", "cookie"];

export function carriesCredentials(headers: Record<string, string>) {
  return credentials.some((name) => name in headers);
}

/** Follow credentialed requests one hop at a time. TierFetcher headers are lower-case. */
export async function followRedirects<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  limit: number,
  send: (
    url: string,
    headers: Record<string, string>,
    timeout: number,
  ) => Promise<{
    response: T;
    status: number;
    location: string | null | undefined;
    dispose: () => Promise<unknown>;
  }>,
) {
  const deadline = performance.now() + timeoutMs;
  const current = { ...headers };
  for (let count = 0; ; count++) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new DOMException("Redirect timed out", "TimeoutError");
    const { response, status, location, dispose } = await send(url, current, remaining);
    if (![301, 302, 303, 307, 308].includes(status) || location == null) return response;
    await dispose();
    if (count >= limit) throw new Error("Too many redirects");
    const next = new URL(location, url);
    if (!["http:", "https:"].includes(next.protocol) || next.username || next.password) {
      throw new Error("Invalid redirect destination");
    }
    if (next.origin !== new URL(url).origin) {
      for (const name of credentials) delete current[name];
    }
    url = next.href;
  }
}
