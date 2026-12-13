import { build, file, serve, Transpiler } from 'bun';
import { fileURLToPath } from 'node:url';
import { formGalleryData } from './form-gallery-data';
import page from './index.html';

const contact = file(new URL('./chintu-ai.vcf', import.meta.url));
const indiaTimeSource = file(new URL('../shared/india-time.ts', import.meta.url));
const browserTypeScript = new Transpiler({ loader: 'ts', target: 'browser' });
const capabilityFiles = new Map(
  [
    ['/capability', './capability.html'],
    ['/capability/style.css', './capability.css'],
    ['/capability/console.js', './capability.js'],
  ].map(([path, source]) => [path, file(new URL(source, import.meta.url))]),
);
const adminFiles = new Map(
  [
    ['/admin', './admin.html'],
    ['/admin/style.css', './admin.css'],
    ['/admin/app.js', './admin.js'],
    ['/admin/admin-graph.js', './admin-graph.js'],
  ].map(([path, source]) => [path, file(new URL(source, import.meta.url))]),
);
const apiPort = process.env.CHINTU_CAPABILITY_API_PORT || process.env.PORT || '3000';
if (!/^[1-9]\d{0,4}$/.test(apiPort) || Number(apiPort) > 65_535) {
  throw new Error('CHINTU_CAPABILITY_API_PORT or PORT must be an integer between 1 and 65535.');
}
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const sessionToolsPath = '/api/mcp/session/tools';
const localHosts = new Set(['localhost:6173', '127.0.0.1:6173']);
const developmentPreview =
  process.env.NODE_ENV !== 'production' &&
  (!process.env.APP_ENV || process.env.APP_ENV.trim().toLowerCase() === 'development');
const adminToken = process.env.CHINTU_LOCAL_ADMIN_TOKEN?.trim();
const adminEnabled = developmentPreview && /^[a-zA-Z0-9_-]{32,256}$/.test(adminToken ?? '');
const productionAdmin = process.env.CHINTU_ADMIN_DATA_SOURCE === 'production';
const adminReadPath =
  /^\/api\/local-admin\/(?:settings|audit|directory|calls|reception|users\/[\w-]{1,64}|businesses\/[\w-]{1,64}(?:\/(?:note|graph))?|(?:calls|reception-calls)\/[\w-]{1,64}\/(?:media|recording))$/;
const adminUserPath = /^\/api\/local-admin\/users\/[\w-]{1,64}$/;
const adminBusinessPath = /^\/api\/local-admin\/businesses\/[\w-]{1,64}$/;
const adminNotePath = /^\/api\/local-admin\/businesses\/[\w-]{1,64}\/note$/;
const adminTranscriptionPath = /^\/api\/local-admin\/(?:calls|reception-calls)\/[\w-]{1,64}\/transcription$/;
const privateHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function localSessionToken(request) {
  const host = request.headers.get('host');
  return !productionAdmin && localHosts.has(host) ? process.env.CHINTU_CAPABILITY_JWT : undefined;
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
  if (productionAdmin) {
    return Response.json({ error: 'The tool console requires a development workspace.' }, { status: 404 });
  }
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

async function adminApi(request, url, server) {
  const { method } = request;
  const { pathname } = url;
  const host = request.headers.get('host');
  const transcription = method === 'POST' && adminTranscriptionPath.test(pathname);
  const recording = pathname.endsWith('/recording');
  const edit =
    ((method === 'PATCH' || method === 'DELETE') && adminUserPath.test(pathname)) ||
    (method === 'DELETE' && adminBusinessPath.test(pathname)) ||
    (method === 'PUT' && adminNotePath.test(pathname));
  const read = method === 'GET' && adminReadPath.test(pathname);
  if (!adminEnabled || !localHosts.has(host) || (!read && !edit && !transcription)) {
    return Response.json(
      { error: 'Local admin access is unavailable.' },
      { status: 404, headers: privateHeaders },
    );
  }
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (
    request.headers.get('x-chintu-local-admin') !== '1' ||
    (!read && !origin) ||
    (origin && origin !== `http://${host}`) ||
    (site && site !== 'same-origin')
  ) {
    return Response.json(
      { error: 'Open the local admin page to view this data.' },
      { status: 403, headers: privateHeaders },
    );
  }
  if (productionAdmin && transcription) {
    return Response.json(
      { error: 'Production transcription is unavailable.' },
      { status: 405, headers: privateHeaders },
    );
  }
  if (edit && request.headers.get('content-type')?.split(';', 1)[0].toLowerCase() !== 'application/json') {
    return Response.json({ error: 'Send a JSON request body.' }, { status: 415, headers: privateHeaders });
  }
  if (transcription) server.timeout(request, 115);
  try {
    const upstream = await fetch(new URL(pathname + url.search, apiOrigin), {
      method,
      headers: {
        Accept: recording ? 'audio/wav' : 'application/json',
        Authorization: `Bearer ${adminToken}`,
        ...(edit ? { 'Content-Type': 'application/json' } : {}),
      },
      body: edit ? request.body : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(transcription ? 110_000 : 10_000),
    });
    if (upstream.status === 204) {
      return new Response(null, { status: 204, headers: privateHeaders });
    }
    const contentType = upstream.headers.get('content-type');
    const isRecording = recording && upstream.ok && contentType?.startsWith('audio/wav');
    if (!isRecording && !contentType?.startsWith('application/json')) {
      return Response.json(
        { error: 'Local admin access is unavailable.' },
        { status: 502, headers: privateHeaders },
      );
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        ...privateHeaders,
        'Content-Type': isRecording ? 'audio/wav' : 'application/json; charset=utf-8',
      },
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError';
    return Response.json(
      {
        error: timedOut
          ? 'Transcription is taking longer than expected.'
          : 'The local Chintu API is unavailable.',
      },
      { status: timedOut ? 504 : 502, headers: privateHeaders },
    );
  }
}

async function formGallery(request, pathname) {
  if (!developmentPreview || !localHosts.has(request.headers.get('host')) || request.method !== 'GET') {
    return new Response('Not found', { status: 404, headers: privateHeaders });
  }
  if (pathname === '/ui/data.json') return Response.json(formGalleryData, { headers: privateHeaders });
  if (pathname === '/ui/app.js') {
    const bundle = await build({
      entrypoints: [fileURLToPath(new URL('./form-gallery.js', import.meta.url))],
      target: 'browser',
    });
    return new Response(bundle.outputs[0], {
      headers: { ...privateHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
    });
  }
  if (pathname !== '/ui' && pathname !== '/ui/style.css') {
    return new Response('Not found', { status: 404, headers: privateHeaders });
  }
  const asset = file(
    new URL(pathname === '/ui' ? './form-gallery.html' : './form-gallery.css', import.meta.url),
  );
  return new Response(asset, {
    headers: {
      ...privateHeaders,
      'Content-Type': asset.type,
      'Content-Security-Policy':
        "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    },
  });
}

const preview = serve({
  hostname: '127.0.0.1',
  port: 6173,
  // Bun's browser HMR cannot open the workspace's React directory symlink on Windows.
  development: { hmr: process.platform !== 'win32' },
  routes: {
    '/': page,
    '/assets/india-time.js': async () =>
      new Response(browserTypeScript.transformSync(await indiaTimeSource.text()), {
        headers: { ...privateHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
      }),
    '/chintu-ai.vcf': () =>
      new Response(contact, {
        headers: {
          'Content-Type': 'text/vcard; charset=utf-8',
          'Content-Disposition': 'attachment; filename="chintu-ai.vcf"',
        },
      }),
  },
  async fetch(request, server) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === '/ui' || pathname.startsWith('/ui/')) return formGallery(request, pathname);
    if (pathname.startsWith('/api/local-admin/')) return adminApi(request, url, server);
    if (pathname === '/admin/management-locales.js') {
      if (!adminEnabled || !localHosts.has(request.headers.get('host')) || request.method !== 'GET') {
        return new Response('Not found', { status: 404, headers: privateHeaders });
      }
      const bundle = await build({
        entrypoints: [fileURLToPath(new URL('./admin-management-locales.ts', import.meta.url))],
        target: 'browser',
      });
      return new Response(bundle.outputs[0], {
        headers: { ...privateHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
      });
    }
    if (adminFiles.has(pathname) && (!adminEnabled || !localHosts.has(request.headers.get('host')))) {
      return new Response('Local admin access is unavailable.', { status: 404, headers: privateHeaders });
    }
    const asset = adminFiles.get(pathname) ?? capabilityFiles.get(pathname);
    if (asset && request.method === 'GET') {
      let body = asset;
      if (pathname === '/admin' && productionAdmin) {
        body = (await asset.text())
          .replace('<body>', '<body data-admin-source="production">')
          .replace('Local development data', 'Production data · read-only');
      } else if (pathname === '/capability' && localSessionToken(request)) {
        body = (await asset.text()).replace('<body>', '<body data-local-session>');
      }
      return new Response(body, {
        headers: {
          'Content-Type': pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : asset.type,
          ...privateHeaders,
          'Content-Security-Policy':
            "default-src 'self'; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        },
      });
    }
    if (pathname === '/api/capability/local-session') return localSession(request);
    return capabilityApi(request, pathname);
  },
});

console.log(`Chintu preview running at ${preview.url}`);
