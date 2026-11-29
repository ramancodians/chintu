/* global document, Option, HTMLInputElement, HTMLTextAreaElement */

import { formatIndiaDateTime } from '/assets/india-time.js';

const sessionTools = '/api/mcp/session/tools';
const sessionPrompt = 'Connect with the user token from your local Chintu sign-in or dev session.';
const presets = [
  ['Connection context', 'get_connection_context'],
  [
    'Recent calls',
    'list_call_history',
    () => ({
      from_utc: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      to_utc: new Date().toISOString(),
    }),
  ],
  ['Prepare a call', 'prepare_outbound_call'],
  ['Transcribe a recording', 'transcribe_call_recording'],
  ['Available AI models', 'list_ai_model_levels'],
  ['WhatsApp inbox', 'list_inbox', () => ({ channel: 'WHATSAPP' })],
  ['Channel readiness', 'get_channel_readiness'],
  ['Prepare a message', 'prepare_message_send', () => ({ channel: 'WHATSAPP' })],
  ['Find contacts', 'search_customers'],
];

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  $(id).textContent = value;
};
const toggle = (id, visible) => {
  $(id).hidden = !visible;
};
const json = (value) => JSON.stringify(value, null, 2);
const title = (tool) => tool.annotations?.title || tool.name.replaceAll('_', ' ');
const commitTool = 'commit_operation';
const statusTool = 'get_operation';

let token = '';
let tools = [];
let tool = null;
let category = 'all';
let editor = 'fields';
let fields = [];
let busy = false;
let prepared = null;
let confirmAction = null;

function kind(tool) {
  if (tool.name === commitTool) return 'Commit';
  if (tool.name.startsWith('prepare_')) return 'Prepare';
  return tool.annotations?.readOnlyHint === true ? 'Read' : 'Action';
}

function isInCategory(tool) {
  if (category === 'all') return true;
  if (category === 'contacts') return /customer|contact/.test(`${tool.name} ${tool.scope}`);
  if (category === 'calls') return /call|reception|voice|phone_number|ivr/.test(`${tool.name} ${tool.scope}`);
  return /whatsapp|message|inbox|conversation|delivery|channel/.test(`${tool.name} ${tool.scope}`);
}

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function setFeedback(id, message, error = false) {
  text(id, message);
  $(id).dataset.error = String(error);
  if (id !== 'response-status') toggle(id, Boolean(message));
}

async function api(path, options = {}) {
  const { bearer = token, args } = options;
  const call = args !== undefined;
  const res = await fetch(path, {
    method: call ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(call ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(call ? { body: JSON.stringify({ arguments: args }) } : {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message || body?.error || `Request failed (HTTP ${res.status}).`);
  if (!body) throw new Error('The local API returned an empty response.');
  return body;
}

function setBusy(value) {
  busy = value;
  for (const id of ['connect', 'local-session', 'refresh', 'disconnect', 'run-tool', 'check-operation'])
    $(id).disabled = value;
  syncOperation();
}

function setConnected(user) {
  const connected = Boolean(user);
  const badge = $('connection-badge');
  badge.dataset.state = connected ? 'online' : 'offline';
  badge.textContent = connected ? 'Connected' : 'Disconnected';
  text(
    'session-description',
    connected ? [user.business?.name, user.email].filter(Boolean).join(' · ') : sessionPrompt,
  );
  toggle('session-form', !connected);
  toggle('session-actions', connected);
  $('tool-search').disabled = !connected;
  for (const filter of $('tool-filters').querySelectorAll('button')) filter.disabled = !connected;
  if (!connected) {
    $('tool-search').value = '';
    setCategory('all');
  }
}

function renderPresets() {
  const buttons = presets.flatMap(([label, name, defaults]) => {
    const match = tools.find((item) => item.name === name);
    if (!match) return [];
    const button = node('button', label);
    button.type = 'button';
    button.addEventListener('click', () => {
      $('tool-search').value = '';
      setCategory('all');
      selectTool(match, defaults?.());
      $('tool-name').focus();
    });
    return [button];
  });
  $('preset-list').replaceChildren(...buttons);
  toggle('presets', Boolean(buttons.length));
}

function renderList() {
  const search = $('tool-search').value.trim().toLowerCase();
  const visible = tools.filter(
    (item) =>
      isInCategory(item) &&
      `${item.name} ${title(item)} ${item.description ?? ''} ${item.scope ?? ''}`
        .toLowerCase()
        .includes(search),
  );
  const rows = visible.map((item) => {
    const row = node('li');
    const button = node('button');
    button.type = 'button';
    button.setAttribute('aria-current', String(tool?.name === item.name));
    button.dataset.toolName = item.name;
    button.append(node('span', title(item)), node('span', kind(item), 'tool-label'));
    button.addEventListener('click', () => {
      selectTool(item);
      $('tool-name').focus();
    });
    row.append(button);
    return row;
  });
  $('tool-list').replaceChildren(...rows);
  text(
    'tool-count',
    visible.length === tools.length ? String(tools.length) : `${visible.length}/${tools.length}`,
  );
  toggle('catalog-empty', !rows.length);
  text(
    'catalog-empty',
    !token
      ? 'Connect a workspace to load its tools.'
      : tools.length
        ? 'No tools match these filters.'
        : 'This workspace has no available tools.',
  );
}

function setCategory(next) {
  category = next;
  for (const button of $('tool-filters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.category === category));
  }
  renderList();
}

function addField(name, schema, initial, required) {
  const wrapper = node('div', undefined, 'field');
  const label = node('label', name);
  label.htmlFor = `arg-${name}`;
  if (!required) label.append(node('span', 'optional', 'optional'));
  wrapper.append(label);

  let control;
  let read = (value) => value;
  const options = schema.enum || (schema.type === 'boolean' ? [true, false] : null);
  if (options) {
    control = node('select');
    control.append(new Option(required ? 'Select…' : 'Use default', ''));
    options.forEach((option, index) => control.append(new Option(String(option), String(index))));
    const index = options.indexOf(initial);
    control.value = index >= 0 ? String(index) : '';
    read = (value) => options[Number(value)];
  } else if (schema.type === 'number' || schema.type === 'integer') {
    control = node('input');
    control.type = 'number';
    control.step = schema.type === 'integer' ? '1' : 'any';
    if (schema.minimum !== undefined) control.min = schema.minimum;
    if (schema.maximum !== undefined) control.max = schema.maximum;
    control.value = initial ?? '';
    read = Number;
  } else if (schema.type === 'string') {
    control =
      name === 'body' || name === 'message' || name.endsWith('_text') ? node('textarea') : node('input');
    if (schema.format === 'email' && control instanceof HTMLInputElement) control.type = 'email';
    if (control instanceof HTMLTextAreaElement) control.rows = 3;
    control.placeholder = schema.format === 'date-time' ? 'YYYY-MM-DDTHH:mm:ssZ' : '';
    if (schema.maxLength !== undefined) control.maxLength = schema.maxLength;
    control.value = initial ?? '';
  } else {
    control = node('textarea', undefined, 'code-field');
    control.rows = 3;
    control.spellcheck = false;
    control.placeholder = schema.type === 'array' ? '[]' : 'JSON value';
    control.value = initial === undefined ? '' : json(initial);
    read = JSON.parse;
  }

  control.id = label.htmlFor;
  control.required = required;
  wrapper.append(control);
  if (schema.description) {
    const hint = node('p', schema.description, 'field-hint');
    hint.id = `${control.id}-hint`;
    control.setAttribute('aria-describedby', hint.id);
    wrapper.append(hint);
  }
  fields.push({ name, read, control });
  return wrapper;
}

function renderFields(args) {
  fields = [];
  const schema = tool.inputSchema ?? {};
  const properties = Object.entries(schema.properties ?? {});
  const inputs = properties.map(([name, property]) =>
    addField(name, property, args[name], schema.required?.includes(name) ?? false),
  );
  const empty = node('p', 'This tool takes no arguments.', 'field-hint');
  $('fields').replaceChildren(...(inputs.length ? inputs : [empty]));
}

function setEditor(next) {
  editor = next;
  const raw = next === 'json';
  toggle('raw-editor', raw);
  toggle('fields', !raw);
  text('toggle-editor', raw ? 'Edit fields' : 'Edit JSON');
  $('toggle-editor').setAttribute('aria-pressed', String(raw));
  for (const field of fields) field.control.disabled = raw;
}

function readArgs() {
  if (editor === 'json') {
    const args = JSON.parse($('raw-arguments').value);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('Arguments must be a JSON object.');
    }
    return args;
  }
  return Object.fromEntries(
    fields.flatMap(({ name, read, control }) => {
      if (control.value === '') return [];
      try {
        return [[name, read(control.value)]];
      } catch {
        throw new Error(`Enter valid JSON for ${name}.`);
      }
    }),
  );
}

function selectTool(selected, values = {}) {
  tool = selected;
  toggle('tool-detail', Boolean(selected));
  toggle('request-empty', !selected);
  toggle('tool-kind', Boolean(selected));
  setFeedback('request-error', '');
  renderList();
  if (!selected) return;
  const commit = selected.name === commitTool;
  toggle('request-form', !commit);
  toggle('commit-help', commit);
  text('tool-kind', kind(selected));
  text('tool-name', selected.name);
  text('tool-description', selected.description ?? '');
  text('tool-scope', selected.scope ?? '');
  text('input-schema', json(selected.inputSchema ?? {}));
  text('run-tool', kind(selected) === 'Prepare' ? 'Prepare operation' : 'Run tool');
  if (Object.hasOwn(selected.inputSchema?.properties ?? {}, 'idempotency_key') && !values.idempotency_key) {
    values = { ...values, idempotency_key: crypto.randomUUID() };
  }
  renderFields(values);
  $('raw-arguments').value = json(values);
  setEditor('fields');
}

function syncOperation() {
  toggle('operation', Boolean(prepared));
  if (!prepared) return;
  const expired = Date.parse(prepared.expires_at) <= Date.now();
  const canCommit = tools.some(({ name }) => name === commitTool);
  const canCheck = tools.some(({ name }) => name === statusTool);
  text('operation-title', prepared.action || 'Prepared operation');
  text(
    'operation-expiry',
    expired ? 'Operation expired.' : `Expires ${formatIndiaDateTime(prepared.expires_at)}`,
  );
  text('operation-preview', json(prepared.preview));
  toggle('check-operation', canCheck);
  $('review-operation').disabled = busy || !canCommit || expired || prepared.uncertain;
}

function showResult(name, result, failed = false) {
  const payload = JSON.stringify(result, (key, value) => (key === 'operation_token' ? '[hidden]' : value), 2);
  const feedback = failed ? `${name} failed` : `${name} succeeded`;
  setFeedback('response-status', feedback, failed);
  text('response-body', payload);
  text('copy-response', 'Copy JSON');
  toggle('response-body', true);
  toggle('copy-response', true);
}

async function callTool(selected, args) {
  if (busy) return;
  setBusy(true);
  setFeedback('request-error', '');
  setFeedback('response-status', `Running ${selected.name}…`);
  try {
    const body = await api(`${sessionTools}/${selected.name}`, { args });
    if (body.error) {
      showResult(selected.name, body.error, true);
      if (selected.name === commitTool && body.error.code === 'OPERATION_EXPIRED') prepared = null;
      return;
    }
    const result = body.result;
    if (
      selected.name.startsWith('prepare_') &&
      result?.requires_confirmation === true &&
      typeof result.operation_id === 'string' &&
      typeof result.operation_token === 'string' &&
      typeof result.expires_at === 'string' &&
      result.preview !== undefined
    ) {
      prepared = { ...result, uncertain: false };
    }
    if (
      selected.name === commitTool ||
      (selected.name === statusTool &&
        prepared &&
        result?.operation_id === prepared.operation_id &&
        ['executed', 'expired'].includes(result.status))
    ) {
      prepared = null;
    } else if (
      selected.name === statusTool &&
      prepared &&
      result?.operation_id === prepared.operation_id &&
      result.status === 'pending'
    ) {
      prepared.uncertain = false;
    }
    showResult(selected.name, result);
  } catch (error) {
    showResult(selected.name, { error: error.message }, true);
    if (selected.name === commitTool && prepared) {
      prepared.uncertain = true;
      setFeedback('response-status', 'Commit result is unknown. Check the operation status.', true);
    }
  } finally {
    setBusy(false);
  }
}

function confirm(textValue, payload, action, buttonText = 'Commit operation') {
  text('confirmation-description', textValue);
  text('confirmation-payload', json(payload));
  text('confirm-operation', buttonText);
  confirmAction = action;
  $('confirmation').showModal();
}

async function connect(getToken) {
  if (busy) return;
  setBusy(true);
  setFeedback('session-feedback', 'Connecting…');
  try {
    const bearer = await getToken();
    const [{ user }, catalog] = await Promise.all([
      api('/api/auth/me', { bearer }),
      api(sessionTools, { bearer }),
    ]);
    if (!user || !Array.isArray(catalog.tools)) throw new Error('The local API returned an invalid session.');
    token = bearer;
    tools = catalog.tools;
    $('session-token').value = '';
    setConnected(user);
    setFeedback('session-feedback', '');
    renderList();
    renderPresets();
  } catch (error) {
    setFeedback('session-feedback', error.message, true);
  } finally {
    setBusy(false);
  }
}

$('tool-name').tabIndex = -1;
toggle('local-session', document.body.hasAttribute('data-local-session'));
$('tool-search').addEventListener('input', renderList);
$('tool-filters').addEventListener('click', (event) => {
  if (event.target.dataset.category) setCategory(event.target.dataset.category);
});
$('session-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const bearer = $('session-token')
    .value.trim()
    .replace(/^Bearer\s+/i, '');
  if (bearer) void connect(() => bearer);
});
$('local-session').addEventListener('click', () => {
  void connect(async () => {
    const response = await fetch('/api/capability/local-session', { method: 'POST', cache: 'no-store' });
    const body = await response.json();
    if (!response.ok || typeof body.token !== 'string') {
      throw new Error(body.error || 'Local test workspace unavailable.');
    }
    return body.token;
  });
});

$('refresh').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  try {
    tools = (await api(sessionTools)).tools;
    const selected = tool && tools.find(({ name }) => name === tool.name);
    if (!selected) selectTool(null);
    else tool = selected;
    renderList();
    renderPresets();
    setFeedback('session-feedback', 'Tool list refreshed.');
  } catch (error) {
    setFeedback('session-feedback', error.message, true);
  } finally {
    setBusy(false);
  }
});

$('disconnect').addEventListener('click', () => {
  token = '';
  tools = [];
  prepared = null;
  selectTool(null);
  setConnected(null);
  renderPresets();
  syncOperation();
  setFeedback('session-feedback', '');
  setFeedback('response-status', 'Tool results and receipts appear here.');
  text('response-body', '');
  toggle('response-body', false);
  toggle('copy-response', false);
  $('session-token').focus();
});

$('toggle-editor').addEventListener('click', () => {
  setFeedback('request-error', '');
  try {
    const args = readArgs();
    if (editor === 'json') {
      const extra = Object.keys(args).find((key) => !Object.hasOwn(tool.inputSchema?.properties ?? {}, key));
      if (extra !== undefined) throw new Error(`Keep the JSON editor to include ${extra}.`);
      renderFields(args);
      setEditor('fields');
    } else {
      $('raw-arguments').value = json(args);
      setEditor('json');
      $('raw-arguments').focus();
    }
  } catch (error) {
    setFeedback('request-error', error.message, true);
  }
});

$('request-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!tool || busy || tool.name === commitTool || !token) return;
  try {
    const selected = tool;
    const args = readArgs();
    if (kind(selected) === 'Action') {
      confirm(
        `Run ${title(selected)} with these arguments?`,
        args,
        () => callTool(selected, args),
        'Run action',
      );
    } else {
      void callTool(selected, args);
    }
  } catch (error) {
    setFeedback('request-error', error.message, true);
  }
});

$('review-operation').addEventListener('click', () => {
  syncOperation();
  const operation = prepared;
  const selected = tools.find(({ name }) => name === commitTool);
  if (!operation || !selected || $('review-operation').disabled) return;
  confirm(
    'Review this exact preview. Committing applies the change in the connected workspace.',
    operation.preview,
    () => {
      syncOperation();
      if (prepared !== operation || $('review-operation').disabled) return;
      void callTool(selected, {
        operation_id: operation.operation_id,
        operation_token: operation.operation_token,
      });
    },
  );
});

$('check-operation').addEventListener('click', () => {
  const selected = tools.find(({ name }) => name === statusTool);
  if (prepared && selected) void callTool(selected, { operation_id: prepared.operation_id });
});

$('cancel-confirmation').addEventListener('click', () => $('confirmation').close());
$('confirmation').addEventListener('close', () => {
  confirmAction = null;
});
$('confirm-operation').addEventListener('click', () => {
  const action = confirmAction;
  $('confirmation').close();
  action?.();
});
$('copy-response').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('response-body').textContent);
    text('copy-response', 'Copied');
  } catch {
    text('copy-response', 'Copy unavailable');
  }
});
