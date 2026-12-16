import { vi } from 'vitest';

/**
 * Integration tests call real Server Actions, so only the Next.js request
 * boundary is mocked. `integrationRequest` is mutable and each test resets it
 * in `afterEach`.
 */
vi.mock('next/headers', async () => {
  const { createCookieStore, createRequestHeaders } = await import(
    '@/tests/integration/support/requestContext'
  );
  return {
    cookies: vi.fn(async () => createCookieStore()),
    headers: vi.fn(async () => createRequestHeaders()),
  };
});

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
}));
