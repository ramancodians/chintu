import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { businessHermesProfile } from '../../backend/config/business-agents';
import { runHermesTurn } from '../../backend/modules/business-agents/hermes-client';

const loopback = '127.0.0.1';
const model = 'chintu-synthetic-inference';
const providerKey = 'chintu-synthetic-provider-only';
const modelContextLength = 65_536;
const sharedSession = 'chintu-smoke-shared-session';
const firstOnlySession = 'chintu-smoke-first-only-session';
const firstMarker = 'chintu-smoke-only-business-one';
const secondMarker = 'chintu-smoke-only-business-two';

const launcher = Bun.which('hermes');
assert(launcher, 'The Hermes v0.18 CLI must be installed and on PATH.');
const python = join(
  dirname(await realpath(launcher)),
  process.platform === 'win32' ? 'python.exe' : 'python',
);
assert(
  await Bun.file(python).exists(),
  'Use a Hermes installation with its virtual environment Python beside the CLI.',
);

type ModelRequest = {
  model: string;
  messages: { role: string; content: unknown }[];
  stream?: boolean;
  tools?: unknown[];
};

const requests: ModelRequest[] = [];
const failures: string[] = [];
const stub = Bun.serve({
  hostname: loopback,
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    try {
      if (request.method === 'GET' && path === '/v1/models') {
        return Response.json({
          object: 'list',
          data: [{ id: model, object: 'model', context_length: modelContextLength }],
        });
      }
      if (request.method === 'GET' && path === '/v1/models/' + model) {
        return Response.json({ id: model, object: 'model', context_length: modelContextLength });
      }
      if (
        request.method === 'GET' &&
        ['/api/v1/models', '/api/tags', '/v1/props', '/props', '/version'].includes(path)
      ) {
        // Hermes probes the local base URL for LM Studio, Ollama, llama.cpp, and vLLM.
        return new Response(null, { status: 404 });
      }
      assert.equal(request.method, 'POST');
      assert.equal(path, '/v1/chat/completions');
      assert.equal(request.headers.get('Authorization'), 'Bearer ' + providerKey);
      const turn = (await request.json()) as ModelRequest;
      assert.equal(turn.model, model);
      assert(Array.isArray(turn.messages));
      assert.deepEqual(turn.tools ?? [], [], 'A built-in tool reached the model request.');
      requests.push(turn);
      const id = 'chatcmpl-synthetic-' + requests.length;
      const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 };
      if (turn.stream) {
        const frames = [
          {
            choices: [
              { index: 0, delta: { role: 'assistant', content: 'Synthetic reply.' }, finish_reason: null },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          { choices: [], usage },
        ].map(
          (frame) =>
            'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, ...frame }),
        );
        return new Response([...frames, 'data: [DONE]', ''].join('\n\n'), {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({
        id,
        object: 'chat.completion',
        created: 1,
        model,
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Synthetic reply.' }, finish_reason: 'stop' },
        ],
        usage,
      });
    } catch (error) {
      failures.push(`${request.method} ${path} ${String(error)}`);
      return Response.json(
        { error: { message: 'Unexpected request to synthetic inference.' } },
        { status: 400 },
      );
    }
  },
});

const gatewayPorts = Array.from({ length: 2 }, () =>
  Bun.serve({ hostname: loopback, port: 0, fetch: () => new Response(null, { status: 503 }) }),
);
const tempRoot = await realpath(tmpdir());
const scratch = await mkdtemp(join(tempRoot, 'chintu-hermes-gateway-'));
const children: { process: ReturnType<typeof startGateway>; diagnostics: Promise<string> }[] = [];

function gatewayEnvironment(profile: string, key: string, port: number) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|pathext|systemroot|windir|comspec|lang)$/i.test(name),
    ),
  );
  return {
    ...inherited,
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    TEMP: profile,
    TMP: profile,
    HERMES_HOME: profile,
    PYTHONPATH: scratch,
    PYTHONNOUSERSITE: '1',
    API_SERVER_ENABLED: 'true',
    API_SERVER_HOST: loopback,
    API_SERVER_PORT: String(port),
    API_SERVER_KEY: key,
    OPENAI_API_KEY: providerKey,
  };
}

function startGateway(profile: string, key: string, port: number) {
  return Bun.spawn([python, '-m', 'hermes_cli.main', 'gateway', 'run'], {
    cwd: profile,
    env: gatewayEnvironment(profile, key, port),
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function startProfile(businessKey: string, port: number) {
  const profile = businessHermesProfile(businessKey);
  const home = join(scratch, profile.name);
  const key = randomUUID();
  await mkdir(home);
  await copyFile(new URL('./SOUL.md', import.meta.url), join(home, 'SOUL.md'));
  await writeFile(
    join(home, 'config.yaml'),
    [
      'model:',
      '  default: ' + model,
      '  provider: custom',
      '  base_url: ' + stub.url.href + 'v1',
      '  api_key: ' + providerKey,
      '  api_mode: chat_completions',
      '  context_length: ' + modelContextLength,
      'platform_toolsets:',
      '  api_server: []',
      'mcp_servers: {}',
      'memory:',
      '  memory_enabled: false',
      '  user_profile_enabled: false',
      'skills:',
      '  external_dirs: []',
      '',
    ].join('\n'),
  );

  const child = startGateway(home, key, port);
  const diagnostics = Promise.all(
    [child.stdout, child.stderr].map(async (stream) => new Response(stream).text()),
  ).then((parts) => parts.join('\n').trim().slice(-3500));
  children.push({ process: child, diagnostics });

  const url = 'http://' + loopback + ':' + port;
  const deadline = Date.now() + 30_000;
  let health: { status: string; version: string } | undefined;
  while (Date.now() < deadline && child.exitCode === null) {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(500) }).catch(
      () => undefined,
    );
    if (response?.ok) {
      health = (await response.json()) as typeof health;
      break;
    }
    await Bun.sleep(200);
  }
  assert(health?.status === 'ok', 'Hermes gateway did not start for ' + businessKey);
  assert.match(health.version, /^0\.18(?:\.|$)/, 'This smoke check targets Hermes v0.18.');
  assert.equal(await readFile(join(home, '.loopback-audit-enabled'), 'utf8'), 'enabled');

  const inventory = await fetch(url + '/v1/toolsets', {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(inventory.status, 200);
  const catalog = (await inventory.json()) as { platform: string; data: { enabled: boolean }[] };
  assert.equal(catalog.platform, 'api_server');
  assert(catalog.data.length > 0, 'Hermes did not return a toolset inventory.');
  assert.deepEqual(
    catalog.data.filter((toolset) => toolset.enabled),
    [],
    'An API toolset is enabled.',
  );

  return { url, key, home };
}

type ProfileGateway = Awaited<ReturnType<typeof startProfile>>;

function getSession(gateway: ProfileGateway, session: string, key = gateway.key) {
  return fetch(gateway.url + '/api/sessions/' + session, {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(5000),
  });
}

async function createSession(gateway: ProfileGateway, session: string) {
  const response = await fetch(gateway.url + '/api/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + gateway.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: session, model }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 201);
  const created = (await response.json()) as { session: { id: string } };
  assert.equal(created.session.id, session);
}

async function chat(gateway: ProfileGateway, session: string, text: string) {
  const start = requests.length;
  const reply = await runHermesTurn(
    { endpoint: new URL(gateway.url), apiKey: gateway.key },
    { sessionId: session, turnId: randomUUID(), text, timeoutMs: 30_000 },
  );
  assert.equal(reply, 'Synthetic reply.');
  const turn = requests
    .slice(start)
    .find((entry) => entry.messages.some(({ role, content }) => role === 'user' && content === text));
  assert(turn, 'The synthetic inference service did not receive the expected user turn.');
  return turn;
}

function hasUserText(turn: ModelRequest, text: string) {
  return turn.messages.some(({ role, content }) => role === 'user' && content === text);
}

async function stopGateways() {
  await Promise.all(
    children.map(async ({ process: child }) => {
      if (child.exitCode === null) {
        if (process.platform === 'win32') {
          // Windows virtual environment launchers can have a separate interpreter child.
          Bun.spawnSync(['taskkill.exe', '/PID', String(child.pid), '/T', '/F'], {
            stdout: 'ignore',
            stderr: 'ignore',
          });
        }
        if (child.exitCode === null) child.kill();
      }
      await child.exited;
    }),
  );
}

try {
  // The audit hook is a fixture guard for Python, independent of the Hermes tool policy.
  // Production isolation belongs at the process and network boundary.
  const auditHook = [
    'import ipaddress, os, pathlib, sys',
    '',
    'def local_address(value):',
    '    host = value[0] if isinstance(value, tuple) and value else value',
    '    try:',
    '        return ipaddress.ip_address(host).is_loopback',
    '    except (TypeError, ValueError):',
    '        return False',
    '',
    'def restrict_fixture(event, args):',
    "    if event in ('subprocess.Popen', 'os.system', 'os.exec', 'os.spawn', 'os.posix_spawn', 'os.startfile'):",
    "        raise PermissionError('Hermes smoke fixture cannot start child processes')",
    "    if event in ('socket.connect', 'socket.bind', 'socket.sendto') and not local_address(args[-1]):",
    "        raise PermissionError('Hermes smoke fixture only accepts loopback socket addresses')",
    "    if event in ('socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.getnameinfo') and not local_address(args[0]):",
    "        raise PermissionError('Hermes smoke fixture only resolves loopback addresses')",
    '',
    'sys.addaudithook(restrict_fixture)',
    'try:',
    "    sys.audit('socket.connect', None, ('192.0.2.1', 443))",
    'except PermissionError:',
    "    pathlib.Path(os.environ['HERMES_HOME'], '.loopback-audit-enabled').write_text('enabled', encoding='utf-8')",
    '',
  ].join('\n');
  await writeFile(join(scratch, 'sitecustomize.py'), auditHook);
  const accessPorts = gatewayPorts.map((reservation) => reservation.port);
  for (const reservation of gatewayPorts) reservation.stop(true);
  const [firstProfile, secondProfile] = await Promise.allSettled([
    startProfile('synthetic-business-one', accessPorts[0]!),
    startProfile('synthetic-business-two', accessPorts[1]!),
  ]);
  if (firstProfile.status === 'rejected') throw firstProfile.reason;
  if (secondProfile.status === 'rejected') throw secondProfile.reason;
  const first = firstProfile.value;
  const second = secondProfile.value;
  assert.equal(requests.length, 0, 'A model was contacted before the inventory check.');
  assert.notEqual(await realpath(first.home), await realpath(second.home));
  assert.notEqual(first.key, second.key);

  await createSession(first, sharedSession);
  await createSession(first, firstOnlySession);
  assert.equal((await getSession(first, firstOnlySession, second.key)).status, 401);
  assert.equal((await getSession(second, firstOnlySession)).status, 404);
  await createSession(second, sharedSession);

  await chat(first, sharedSession, firstMarker);
  const secondFirstTurn = await chat(second, sharedSession, secondMarker);
  assert(
    !hasUserText(secondFirstTurn, firstMarker),
    'The second profile received the first profile history.',
  );
  const firstReturn = await chat(first, sharedSession, 'First profile follow-up.');
  assert(hasUserText(firstReturn, firstMarker), 'The first profile lost its session history.');
  assert(!hasUserText(firstReturn, secondMarker), 'The first profile received the second profile history.');
  const secondReturn = await chat(second, sharedSession, 'Second profile follow-up.');
  assert(hasUserText(secondReturn, secondMarker), 'The second profile lost its session history.');
  assert(!hasUserText(secondReturn, firstMarker), 'The second profile received the first profile history.');
  assert.equal(requests.length, 4, 'Expected one synthetic inference request for each of the four turns.');
  assert.deepEqual(failures, []);
  console.log(
    'Two Hermes v0.18 gateways passed authenticated tool inventory, loopback-only inference, and isolated session continuity.',
  );
} catch (error) {
  await stopGateways();
  for (const child of children) {
    const output = await child.diagnostics;
    if (output) console.error(output);
  }
  throw error;
} finally {
  await stopGateways();
  await stub.stop(true);
  for (const reservation of gatewayPorts) await reservation.stop(true);
  const resolved = await realpath(scratch);
  assert.equal(dirname(resolved), tempRoot);
  assert.equal(resolved, scratch);
  await rm(resolved, { recursive: true, force: true });
}
