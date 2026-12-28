import { describe, test, expect, afterAll, spyOn } from 'bun:test';
import { BunHttpAdapter } from './bun-adapter';

const adapter = new BunHttpAdapter({ port: 0, hostname: '127.0.0.1', development: false });
adapter.addRoute('GET', '/files/*', (_req, params) => new Response(JSON.stringify({ params })));
adapter.addRoute('GET', '/users/:id/posts/:postId', (_req, params) => new Response(JSON.stringify(params)));
adapter.addRoute('ALL', '/any', (req) => new Response(JSON.stringify({ method: req.method })));
adapter.addRoute('GET', '/status-error', () => { throw Object.assign(new Error('teapot'), { status: 418 }); });
adapter.addRoute('GET', '/statuscode-error', () => { throw Object.assign(new Error('conflict'), { statusCode: 409 }); });
adapter.addRoute('GET', '/non-error', () => { throw 'plain string failure'; });
adapter.addRoute('GET', '/no-status', () => { throw new TypeError('no status here'); });
adapter.use(async (req, next) => {
  const res = await next();
  const headers = new Headers(res.headers);
  headers.set('x-powered-by', 'orbit');
  return new Response(res.body, { status: res.status, headers });
});

let base = '';
const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

afterAll(async () => {
  await adapter.close();
  errorSpy.mockRestore();
});

describe('BunHttpAdapter — deep routing and error handling', () => {
  test('listens with development:false and applies response middleware', async () => {
    const server = await adapter.listen();
    base = `http://${server.hostname}:${server.port}`;
    const res = await fetch(base + '/any');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-powered-by')).toBe('orbit');
  });

  test('wildcard route matches nested paths and the bare prefix', async () => {
    const nested = await fetch(base + '/files/a/b/c.txt');
    expect(await nested.json()).toEqual({ params: {} });
    const bare = await fetch(base + '/files');
    expect(bare.status).toBe(200);
    const miss = await fetch(base + '/other/deep/path');
    expect(miss.status).toBe(404);
  });

  test('extracts multiple named path parameters', async () => {
    const res = await fetch(base + '/users/7/posts/99');
    expect(await res.json()).toEqual({ id: '7', postId: '99' });
  });

  test('ALL method routes match every verb', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await fetch(base + '/any', { method });
      expect(await res.json()).toEqual({ method });
    }
  });

  test('error.status, error.statusCode, and plain Error map to HTTP statuses', async () => {
    const teapot = await fetch(base + '/status-error');
    expect(teapot.status).toBe(418);
    expect(await teapot.json()).toEqual({ statusCode: 418, message: 'teapot', error: 'Error' });

    const conflict = await fetch(base + '/statuscode-error');
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).statusCode).toBe(409);

    // Plain errors are masked unless development: true was explicitly set.
    const plain = await fetch(base + '/no-status');
    expect(plain.status).toBe(500);
    expect(await plain.json()).toEqual({ statusCode: 500, message: 'Internal Server Error' });
  });

  test('non-Error thrown values return the generic 500 payload', async () => {
    const res = await fetch(base + '/non-error');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ statusCode: 500, message: 'Internal Server Error' });
    expect(errorSpy).toHaveBeenCalled();
  });

  test('route handler returning a Response passes through with its own status and body', async () => {
    const direct = new BunHttpAdapter({ port: 0, hostname: '127.0.0.1' });
    direct.addRoute('POST', '/created', async (req) => new Response(JSON.stringify(await req.json()), { status: 201 }));
    const server = await direct.listen();
    try {
      const res = await fetch(`http://${server.hostname}:${server.port}/created`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ hello: 'world' });
    } finally {
      await direct.close();
    }
  });
});
