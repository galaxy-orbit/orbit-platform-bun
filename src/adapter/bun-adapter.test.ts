import { describe, test, expect, afterAll, spyOn } from 'bun:test';
import { getAttachedPeerIp, resolveClientIp } from '@galaxy-stack/orbit-common';
import { BunHttpAdapter } from './bun-adapter';

const adapter = new BunHttpAdapter({ port: 0, hostname: '127.0.0.1' });

adapter.addRoute('GET', '/', async () => new Response(JSON.stringify({ hello: 'orbit' }), { headers: { 'content-type': 'application/json' } }));
adapter.addRoute('GET', '/users/:id', (_req, params) => new Response(JSON.stringify({ id: params.id })));
adapter.addRoute('POST', '/echo', async (req) => new Response(JSON.stringify({ echoed: await req.json() })));
adapter.addRoute('GET', '/error', () => { throw new Error('boom'); });
adapter.addRoute('GET', '/timeout', () => { throw Object.assign(new Error('Request timeout'), { name: 'TimeoutError' }); });
adapter.addRoute('GET', '/ip', (req) => {
  // The peer resolver is lazy: resolving the IP attaches the peer.
  const clientIp = resolveClientIp(req);
  return new Response(JSON.stringify({
    peer: getAttachedPeerIp(req) ?? null,
    clientIp,
    trustedIp: resolveClientIp(req, { trustProxy: true }),
  }));
});
adapter.addRoute('GET', '/lazy', () => new Response('ok'));
adapter.use(async (req, next) => {
  if (new URL(req.url).pathname === '/middleware') {
    return new Response('middleware says hi');
  }
  return next();
});
adapter.addRoute('GET', '/middleware', () => new Response('direct'));

let baseUrl = '';

afterAll(async () => {
  await adapter.close();
});

describe('BunHttpAdapter', () => {
  test('listens on ephemeral port and routes GET /', async () => {
    const server = await adapter.listen();
    baseUrl = `http://${server.hostname}:${server.port}`;
    const res = await fetch(baseUrl + '/');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hello: 'orbit' });
  });

  test('extracts path params', async () => {
    const res = await fetch(baseUrl + '/users/42');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: '42' });
  });

  test('parses JSON body on POST', async () => {
    const res = await fetch(baseUrl + '/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echoed: { a: 1 } });
  });

  test('returns 404 JSON for unknown routes', async () => {
    const res = await fetch(baseUrl + '/missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ statusCode: 404, message: 'Not Found' });
  });

  test('handles thrown errors as 500 and masks details by default', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(baseUrl + '/error');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ statusCode: 500, message: 'Internal Server Error' });
      // The real error is still logged server-side.
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0])).toBe('Request error:');
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('development: true exposes plain error details', async () => {
    const devAdapter = new BunHttpAdapter({ port: 0, hostname: '127.0.0.1', development: true });
    devAdapter.addRoute('GET', '/error', () => { throw new TypeError('dev boom'); });
    const server = await devAdapter.listen();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(`http://${server.hostname}:${server.port}/error`);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ statusCode: 500, message: 'dev boom', error: 'TypeError' });
    } finally {
      errorSpy.mockRestore();
      await devAdapter.close();
    }
  });

  test('maps TimeoutError to 408', async () => {
    const res = await fetch(baseUrl + '/timeout');
    expect(res.status).toBe(408);
  });

  test('attaches a lazy peer resolver so resolveClientIp sees the socket peer', async () => {
    // Default: XFF is ignored; the client IP is the direct socket peer.
    const spoofed = await fetch(baseUrl + '/ip', { headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' } });
    expect(await spoofed.json()).toEqual({ peer: '127.0.0.1', clientIp: '127.0.0.1', trustedIp: '9.9.9.9' });

    // No peer metadata: only trustProxy:true consumes XFF.
    const bare = new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '8.8.8.8' } });
    expect(getAttachedPeerIp(bare)).toBeUndefined();
    expect(resolveClientIp(bare)).toBe('unknown');
    expect(resolveClientIp(bare, { trustProxy: true })).toBe('8.8.8.8');
  });

  test('peer lookup is lazy: routes that never resolve an IP do not call requestIP', async () => {
    const lazyAdapter = new BunHttpAdapter({ port: 0, hostname: '127.0.0.1' });
    lazyAdapter.addRoute('GET', '/lazy', () => new Response('ok'));
    lazyAdapter.addRoute('GET', '/ip', (req) => new Response(resolveClientIp(req)));
    const server = await lazyAdapter.listen();
    let calls = 0;
    const original = server.requestIP.bind(server);
    (server as any).requestIP = (req: Request) => { calls++; return original(req); };
    try {
      const base = `http://${server.hostname}:${server.port}`;
      expect(await (await fetch(base + '/lazy')).text()).toBe('ok');
      expect(calls).toBe(0);
      expect(await (await fetch(base + '/ip')).text()).toBe('127.0.0.1');
      expect(calls).toBe(1);
    } finally {
      await lazyAdapter.close();
    }
  });

  test('middleware runs before routing and can short-circuit', async () => {
    const res = await fetch(baseUrl + '/middleware');
    expect(await res.text()).toBe('middleware says hi');
  });

  test('server instance accessible', () => {
    expect(adapter.getServer()).not.toBeNull();
  });

  test('close stops the server', async () => {
    await adapter.close();
    expect(adapter.getServer()).toBeNull();
    // reopen for subsequent tests / teardown consistency
    await adapter.listen();
  });
});
