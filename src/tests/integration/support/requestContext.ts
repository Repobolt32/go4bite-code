/**
 * Mutable request boundary shared by integration tests and the Next.js mocks
 * registered in `src/tests/integration/setup.ts`.
 *
 * Server Actions run for real; only the framework request context (`cookies()`,
 * `headers()`) is supplied here. Auth verification, DB reads and writes all
 * execute against the hosted Supabase project configured in .env.
 */
export interface IntegrationRequestContext {
  setCookie(name: string, value: string): void;
  clearCookie(name: string): void;
  clearCookies(): void;
  setIp(ip: string): void;
  reset(): void;
}

const cookies = new Map<string, string>();
let currentIp = '10.0.0.1';

export const integrationRequest: IntegrationRequestContext = {
  setCookie(name, value) {
    cookies.set(name, value);
  },
  clearCookie(name) {
    cookies.delete(name);
  },
  clearCookies() {
    cookies.clear();
  },
  setIp(ip) {
    currentIp = ip;
  },
  reset() {
    cookies.clear();
    currentIp = '10.0.0.1';
  },
};

export function getRequestIp(): string {
  return currentIp;
}

export function createCookieStore() {
  return {
    get(name: string) {
      const value = cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    getAll() {
      return Array.from(cookies.entries()).map(([name, value]) => ({ name, value }));
    },
    has(name: string) {
      return cookies.has(name);
    },
    set(name: string, value: string) {
      cookies.set(name, value);
    },
    delete(name: string) {
      cookies.delete(name);
    },
  };
}

export function createRequestHeaders(): Headers {
  const headers = new Headers();
  headers.set('x-forwarded-for', currentIp);
  headers.set('x-real-ip', currentIp);
  return headers;
}
