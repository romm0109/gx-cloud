import { apiFetch, ApiError, queryClient } from './client';
import { mockFetch } from '../test/render';

describe('apiFetch', () => {
  it('returns the parsed JSON', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: { id: 'usr_1' } }),
    });
    await expect(apiFetch('/api/v1/me')).resolves.toEqual({ id: 'usr_1' });
  });

  it('throws ApiError with the code and message from the error body', async () => {
    mockFetch({
      'POST /api/v1/runs': () => ({
        status: 409,
        body: {
          error: {
            code: 'run_active',
            message: 'Finish your current run first.',
            details: { runId: 'run_1' },
          },
        },
      }),
    });
    const err = await apiFetch('/api/v1/runs', {
      method: 'POST',
      json: {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409,
      code: 'run_active',
      message: 'Finish your current run first.',
      details: { runId: 'run_1' },
    });
  });

  it('sends cookies and JSON', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/things': () => ({ status: 201, body: { ok: true } }),
    });
    await apiFetch('/api/v1/things', { method: 'POST', json: { a: 1 } });
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('Content-Type')).toBe(
      'application/json',
    );
    expect(init?.body).toBe('{"a":1}');
  });

  it('returns undefined for 204', async () => {
    mockFetch({ 'DELETE /api/v1/things/1': () => ({ status: 204 }) });
    await expect(
      apiFetch('/api/v1/things/1', { method: 'DELETE' }),
    ).resolves.toBeUndefined();
  });

  it('turns a non-JSON error body or a network failure into network_error', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({
        status: 502,
        body: '<html>Bad gateway</html>',
      }),
    });
    await expect(apiFetch('/api/v1/me')).rejects.toMatchObject({
      code: 'network_error',
      message: "Couldn't reach gx Cloud. Check your connection and try again.",
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
    );
    await expect(apiFetch('/api/v1/me')).rejects.toMatchObject({
      code: 'network_error',
    });
  });

  it('the query client does not retry 4xx errors', () => {
    const retry = queryClient.getDefaultOptions().queries!.retry as (
      n: number,
      e: unknown,
    ) => boolean;
    expect(retry(0, new ApiError(404, 'not_found', 'x'))).toBe(false);
    expect(retry(0, new ApiError(503, 'x', 'x'))).toBe(true);
    expect(retry(2, new ApiError(503, 'x', 'x'))).toBe(false);
  });
});

describe('VITE_API_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('prefixes every request with the API origin and sends credentials', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.example.com/');
    vi.resetModules();
    const fetchMock = vi.fn(
      async () => new Response('{"id":"usr_1"}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const mod = await import('./client');
    expect(mod.API_URL).toBe('https://api.example.com');
    await expect(mod.apiFetch('/api/v1/me')).resolves.toEqual({ id: 'usr_1' });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://api.example.com/api/v1/me');
    expect(init.credentials).toBe('include');
    vi.unstubAllGlobals();
  });

  it('defaults to relative URLs (the Vite dev proxy)', async () => {
    vi.resetModules();
    const mod = await import('./client');
    expect(mod.apiUrl('/api/v1/me')).toBe('/api/v1/me');
  });
});
