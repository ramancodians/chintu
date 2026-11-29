import { file, serve } from 'bun';
import page from './index.html';

const contact = file(new URL('./chintu-ai.vcf', import.meta.url));
const capabilityFiles = new Map(
  [
    ['/capability', './capability.html'],
    ['/capability/style.css', './capability.css'],
    ['/capability/console.js', './capability.js'],
  ].map(([path, source]) => [path, file(new URL(source, import.meta.url))]),
);
const apiPort = process.env.CHINTU_CAPABILITY_API_PORT || process.env.PORT || '3000';
if (!/^[1-9]\d{0,4}$/.test(apiPort) || Number(apiPort) > 65_535) {
  throw new Error('CHINTU_CAPABILITY_API_PORT or PORT must be an integer between 1 and 65535.');
}
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const sessionToolsPath = '/api/mcp/session/tools';
const localHosts = new Set(['localhost:6173', '127.0.0.1:6173']);

function localSessionToken(request) {
  const host = request.headers.get('host');
  return localHosts.has(host) ? process.env.CHINTU_CAPABILITY_JWT : undefined;
}

function localSession(request) {
  const token = localSessionToken(request);
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method !== 'POST' || !token) {
    return Response.json({ error: 'Local test workspace unavailable.' }, { status: 404, headers });
  }
  if (
    request.headers.get('origin') !== `http://${request.headers.get('host')}` ||
    request.headers.get('sec-fetch-site') === 'cross-site'
  ) {
    return Response.json({ error: 'Use the local capability console.' }, { status: 403, headers });
  }
  return Response.json({ token }, { headers });
}

async function capabilityApi(request, path) {
  const toolCall = /^\/api\/mcp\/session\/tools\/[a-z][a-z0-9_]{0,63}$/.test(path);
  const read = path === '/api/auth/me' || path === sessionToolsPath;
  if ((!read && !toolCall) || request.method !== (read ? 'GET' : 'POST')) {
    return Response.json({ error: 'Route not found.' }, { status: 404 });
  }

  const origin = request.headers.get('origin');
  if (
    request.headers.get('sec-fetch-site') === 'cross-site' ||
    (origin && origin !== new URL(request.url).origin)
  ) {
    return Response.json({ error: 'Use the local capability console.' }, { status: 403 });
  }
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return Response.json({ error: 'A local Chintu session token is required.' }, { status: 401 });
  }

  try {
    const upstream = await fetch(new URL(path, apiOrigin), {
      method: request.method,
      headers: {
        Accept: 'application/json',
        Authorization: authorization,
        ...(toolCall ? { 'Content-Type': 'application/json' } : {}),
      },
      body: toolCall ? request.body : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError';
    return Response.json(
      { error: timedOut ? 'The local API timed out.' : `The Chintu API is unavailable on port ${apiPort}.` },
      { status: timedOut ? 504 : 502, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}

const preview = serve({
  hostname: '127.0.0.1',
  port: 6173,
  routes: {
    '/': page,
    '/chintu-ai.vcf': () =>
      new Response(contact, {
        headers: {
          'Content-Type': 'text/vcard; charset=utf-8',
          'Content-Disposition': 'attachment; filename="chintu-ai.vcf"',
        },
      }),
  },
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const asset = capabilityFiles.get(pathname);
    if (asset && request.method === 'GET') {
      const body =
        pathname === '/capability' && localSessionToken(request)
          ? (await asset.text()).replace('<body>', '<body data-local-session>')
          : asset;
      return new Response(body, {
        headers: {
          'Content-Type': pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : asset.type,
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    if (pathname === '/api/capability/local-session') return localSession(request);
    return capabilityApi(request, pathname);
  },
});

console.log(`Chintu preview running at ${preview.url}`);
