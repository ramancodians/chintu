/* global document, history, location, Node, window */

import { createVaultGraph } from './admin-graph.js';
import { adminLanguage, adminLanguages } from './management-locales.js';
import { formatIndiaDateTime } from '/assets/india-time.js';

const preferredLanguage = new URLSearchParams(location.search).get('lang') ?? '';
const { copy, businessDeletion, language, locale, direction } = adminLanguage([
  preferredLanguage,
  ...navigator.languages,
]);
const directory = document.querySelector('#directory');
const results = document.querySelector('#directory-results');
const search = document.querySelector('#directory-search');
const selection = document.querySelector('#selection');
const reception = document.querySelector('#reception');
const receptionResults = document.querySelector('#reception-results');
const receptionNumber = document.querySelector('#reception-number');
const audit = document.querySelector('#audit');
const auditLink = document.querySelector('#audit-link');
const auditFilters = document.querySelector('#audit-filters');
const auditStatus = document.querySelector('#audit-status');
const auditResults = document.querySelector('#audit-results');
const auditMore = document.querySelector('#audit-more');
const pageRequests = new WeakMap();
let directoryRequest;
let selectionRequest;
let receptionRequest;
let lastReceptionLookup;

document.documentElement.lang = locale;
document.documentElement.dir = direction;
const languageMenu = document.querySelector('#admin-language');
languageMenu.setAttribute('aria-label', copy.language);
for (const { value, label } of adminLanguages) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  option.dir = 'auto';
  languageMenu.append(option);
}
languageMenu.value = language;
languageMenu.addEventListener('change', () => {
  const url = new URL(location.href);
  url.searchParams.set('lang', languageMenu.value);
  location.assign(url);
});
for (const node of document.querySelectorAll('[data-copy]')) {
  const key = node.dataset.copy;
  if (Object.hasOwn(copy, key)) node.textContent = copy[key];
}
const environmentBadge = document.querySelector('.environment');
const productionData = document.body.dataset.adminSource === 'production';
environmentBadge.textContent = productionData ? copy.envProductionReadOnly : copy.envLocal;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function message(text, error = false) {
  const node = el('p', text, error ? 'admin-muted admin-error' : 'admin-muted');
  if (error) node.setAttribute('role', 'alert');
  return node;
}

function panel(title) {
  const section = el('section', undefined, 'card admin-panel');
  if (title) section.append(el('h2', title));
  return section;
}

function date(value) {
  return value ? formatIndiaDateTime(value, { locale }) : '—';
}

function duration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  const seconds = Math.round(value);
  return seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's' : seconds + 's';
}

function label(value) {
  const lower = String(value || '')
    .replaceAll('_', ' ')
    .toLowerCase();
  return lower ? lower.charAt(0).toUpperCase() + lower.slice(1) : '—';
}

function userName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
}

function facts(values) {
  const list = el('dl', undefined, 'admin-facts');
  for (const [name, value] of values) {
    const item = el('div');
    const description = el('dd');
    description.append(value instanceof Node ? value : value || '—');
    item.append(el('dt', name), description);
    list.append(item);
  }
  return list;
}

function recordLink(type, id, title, subtitle, className = 'admin-record') {
  const link = el('a', undefined, className);
  link.href = '#' + type + '=' + encodeURIComponent(id);
  link.append(el('strong', title));
  if (subtitle) link.append(el('small', subtitle));
  return link;
}

async function adminRequest(path, params = {}, signal, method = 'GET', data) {
  const query = new URLSearchParams(params);
  const headers = { 'X-Chintu-Local-Admin': '1' };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/local-admin/' + path + (query.size ? '?' + query : ''), {
    method,
    headers,
    cache: 'no-store',
    signal,
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'Local data is unavailable.');
    error.code = data.code;
    error.deleteDetails = data.deleteDetails;
    throw error;
  }
  return response;
}

async function api(path, params = {}, signal, method = 'GET', data) {
  const response = await adminRequest(path, params, signal, method, data);
  return response.status === 204 ? null : response.json();
}

const adminSettings = api('settings').catch(() => ({ canManage: false, canAudit: false }));
void adminSettings.then(({ canManage, canAudit }) => {
  auditLink.hidden = !canAudit;
  if (canManage && productionData) environmentBadge.textContent = copy.envProduction;
});

function pageSignal(container, signal) {
  pageRequests.get(container)?.abort();
  const request = new AbortController();
  pageRequests.set(container, request);
  return AbortSignal.any([signal, request.signal]);
}

function markSelected() {
  for (const link of results.querySelectorAll('a')) {
    if (link.hash === window.location.hash.split('&', 1)[0]) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function directoryGroup(title, rows, more) {
  const group = el('div', undefined, 'admin-group');
  group.append(el('h3', title));
  if (rows.length) group.append(...rows);
  else group.append(message('No matches.'));
  if (more) group.append(message('Refine your search to see more matches.'));
  return group;
}

async function loadDirectory(q, selectInitial = false) {
  directoryRequest?.abort();
  directoryRequest = new AbortController();
  const { signal } = directoryRequest;
  results.replaceChildren(message('Loading directory…'));
  try {
    const data = await api('directory', { q }, signal);
    if (signal.aborted) return;
    const users = data.users.map((user) => recordLink('user', user.id, userName(user), user.email));
    const businesses = data.businesses.map((business) =>
      recordLink('business', business.id, business.name, label(business.industry)),
    );
    results.replaceChildren(
      directoryGroup('Users', users, data.moreUsers),
      directoryGroup('Businesses', businesses, data.moreBusinesses),
    );
    if (selectInitial && !location.hash && (businesses[0] || users[0])) {
      history.replaceState(null, '', (businesses[0] || users[0]).hash);
      void showRoute();
    }
    markSelected();
  } catch (error) {
    if (!signal.aborted) results.replaceChildren(message(error.message, true));
  }
}

function expandable(title, subtitle) {
  const details = el('details', undefined, 'admin-row');
  const summary = el('summary');
  summary.append(el('span', title), el('span', subtitle, 'admin-muted'));
  details.append(summary);
  return details;
}

function appendCallMedia(row, path, signal) {
  const section = el('section', undefined, 'admin-call-media');
  const audioPanel = el('div');
  const transcriptPanel = el('div');
  const recording = el('div');
  const transcription = el('div');
  recording.setAttribute('aria-live', 'polite');
  transcription.setAttribute('aria-live', 'polite');
  audioPanel.append(el('h4', 'Recording'), recording);
  transcriptPanel.append(el('h4', 'Transcription'), transcription);
  section.append(audioPanel, transcriptPanel);
  row.append(section);
  let audioUrl;
  let mediaView;

  function releaseRecording() {
    if (!audioUrl) return;
    URL.revokeObjectURL(audioUrl);
    audioUrl = undefined;
  }

  function showTranscript(data) {
    transcription.replaceChildren();
    if (data.summary) {
      const summary = el('p', data.summary, 'admin-content');
      summary.dir = 'auto';
      transcription.append(summary);
    }
    if (data.transcript) {
      const body = el('pre', data.transcript, 'admin-content');
      body.dir = 'auto';
      transcription.append(body);
    } else {
      transcription.append(message('There is no transcript text for this call.'));
    }
    transcription.append(
      message(
        data.source === 'local-sample'
          ? 'Local sample transcript'
          : data.source === 'calling-service'
            ? 'From Calling Service'
            : 'Generated with OpenRouter',
      ),
    );
    if (data.truncated) transcription.append(message('This transcript is truncated.'));
  }

  function renderMedia(media, viewSignal) {
    recording.replaceChildren();
    if (media.audioAvailable) {
      const load = el('button', 'Load recording');
      load.type = 'button';
      load.addEventListener('click', async () => {
        load.disabled = true;
        const status = message('Loading recording…');
        recording.append(status);
        try {
          const response = await adminRequest(path + '/recording', {}, viewSignal);
          const blob = await response.blob();
          if (viewSignal.aborted || signal.aborted || !row.open) return;
          if (blob.type !== 'audio/wav') throw new Error('The call recording could not be read.');
          audioUrl = URL.createObjectURL(blob);
          const audio = el('audio');
          audio.controls = true;
          audio.src = audioUrl;
          audio.setAttribute('aria-label', 'Call recording');
          recording.replaceChildren(audio);
        } catch (error) {
          if (!viewSignal.aborted && !signal.aborted && row.open) {
            status.replaceWith(message(error.message, true));
            load.disabled = false;
          }
        }
      });
      recording.append(load);
    } else {
      recording.append(message(media.audioReason || 'No recording is available for this call.'));
    }

    if (media.transcript) {
      showTranscript(media.transcript);
      return;
    }
    transcription.replaceChildren();
    if (!media.canTranscribe) {
      transcription.append(message(media.transcriptReason || 'No transcript is available for this call.'));
      return;
    }
    const generate = el('button', 'Generate transcript');
    generate.type = 'button';
    generate.addEventListener('click', async () => {
      generate.disabled = true;
      const status = message('Transcribing recording…');
      transcription.append(status);
      try {
        const result = await api(path + '/transcription', {}, viewSignal, 'POST');
        if (!viewSignal.aborted && row.open) showTranscript(result.transcript);
      } catch (error) {
        if (!viewSignal.aborted && row.open) {
          status.replaceWith(message(error.message, true));
          generate.disabled = false;
        }
      }
    });
    transcription.append(generate);
  }

  signal.addEventListener(
    'abort',
    () => {
      mediaView?.abort();
      recording.querySelector('audio')?.pause();
      releaseRecording();
      recording.replaceChildren();
      transcription.replaceChildren();
    },
    { once: true },
  );
  row.addEventListener('toggle', async () => {
    mediaView?.abort();
    if (!row.open) {
      recording.querySelector('audio')?.pause();
      releaseRecording();
      recording.replaceChildren();
      transcription.replaceChildren();
      return;
    }
    if (signal.aborted) return;
    mediaView = new AbortController();
    const viewSignal = mediaView.signal;
    recording.replaceChildren(message('Checking call media…'));
    try {
      const media = await api(path + '/media', {}, viewSignal);
      if (row.open && !viewSignal.aborted) renderMedia(media, viewSignal);
    } catch (error) {
      if (row.open && !viewSignal.aborted) recording.replaceChildren(message(error.message, true));
    }
  });
}

function callRow(call, signal) {
  const party =
    call.displayName ||
    call.remoteNumber ||
    (call.direction === 'INBOUND' ? call.fromNumber : call.toNumber) ||
    'Unknown caller';
  const row = expandable(
    party,
    [date(call.createdAt), label(call.direction), label(call.status)].join(' · '),
  );
  row.append(
    facts([
      ['Call ID', call.id],
      ['Business', call.businessName],
      ['From', call.fromNumber],
      ['To', call.toNumber],
      ['Provider', call.provider],
      ['Duration', duration(call.durationSeconds)],
      ['Disconnect reason', label(call.disconnectReason)],
      ['Started', date(call.startedAt)],
      ['Answered', date(call.answeredAt)],
      ['Completed', date(call.completedAt)],
    ]),
  );
  appendCallMedia(row, 'calls/' + encodeURIComponent(call.id), signal);
  row.append(el('h4', 'Events'));
  if (!call.events.length) {
    row.append(message('No call events were stored.'));
    return row;
  }
  const events = el('ul', undefined, 'admin-list');
  for (const event of call.events)
    events.append(el('li', date(event.occurredAt) + ' · ' + label(event.type), 'admin-muted'));
  row.append(events);
  return row;
}

function appendPager(container, page, more, load) {
  if (page <= 1 && !more) return;
  const pager = el('div', undefined, 'admin-pager');
  const previous = el('button', 'Previous');
  previous.disabled = page === 1;
  previous.addEventListener('click', () => void load(page - 1));
  const next = el('button', 'Next');
  next.disabled = !more;
  next.addEventListener('click', () => void load(page + 1));
  pager.append(previous, el('span', 'Page ' + page, 'admin-muted'), next);
  container.append(pager);
}

async function loadCalls(container, scope, id, page, parentSignal) {
  const signal = pageSignal(container, parentSignal);
  container.replaceChildren(message('Loading calls…'));
  try {
    const data = await api('calls', { [scope]: id, page }, signal);
    if (signal.aborted) return;
    if (!data.calls.length) container.replaceChildren(message('No calls in this local view.'));
    else container.replaceChildren(...data.calls.map((call) => callRow(call, signal)));
    appendPager(container, data.page, data.more, (next) =>
      loadCalls(container, scope, id, next, parentSignal),
    );
  } catch (error) {
    if (!signal.aborted) container.replaceChildren(message(error.message, true));
  }
}

function formControl(title, control) {
  const labelElement = el('label', undefined, 'admin-control');
  labelElement.append(el('span', title), control);
  return labelElement;
}

function formStatus() {
  const status = el('p', undefined, 'admin-muted');
  status.setAttribute('role', 'status');
  return status;
}

function managementError(error, fallback) {
  switch (error.code) {
    case 'USER_OWNS_BUSINESS':
      return copy.deleteOwner;
    case 'BUSINESS_HAS_DEPENDENCIES':
    case 'BUSINESS_DELETE_UNAVAILABLE':
      return businessDeletionReason(error.code, error.deleteDetails);
    case 'DELETE_CONFIRMATION_REQUIRED':
      return copy.invalidInput;
    case 'NOTE_CONFLICT':
    case 'NOTE_READ_ONLY':
      return copy.staleNote;
    case 'INVALID_USER_NAMES':
    case 'INVALID_NOTE':
    case 'INVALID_NOTE_PATH':
    case 'NOTE_TOO_LARGE':
    case 'REQUEST_TOO_LARGE':
      return copy.invalidInput;
    default:
      return language === 'en' ? error.message : fallback;
  }
}

function bindSubmit(
  form,
  submit,
  status,
  run,
  pending = copy.saving,
  failure = copy.saveFailed,
  canSubmit = () => true,
) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || !canSubmit()) return;
    submit.disabled = true;
    status.classList.remove('admin-error');
    status.textContent = pending;
    try {
      await run();
    } catch (error) {
      status.classList.add('admin-error');
      status.textContent = managementError(error, failure);
    } finally {
      submit.disabled = !canSubmit();
    }
  });
}

function closeButton(dialog) {
  const button = el('button', copy.cancel);
  button.type = 'button';
  button.addEventListener('click', () => dialog.close());
  return button;
}

function businessDeletionReason(code, details) {
  if (code !== 'BUSINESS_HAS_DEPENDENCIES') return businessDeletion.unavailable;
  const labels = Array.isArray(details)
    ? details
        .filter((key) => Object.hasOwn(businessDeletion.dependencies, key))
        .map((key) => businessDeletion.dependencies[key])
    : [];
  if (labels.length === 0) return businessDeletion.blocked;
  return businessDeletion.blocked + ' ' + new Intl.ListFormat(locale).format(labels) + '.';
}

function recordDeletion(profile, type, record, management, signal) {
  const isBusiness = type === 'business';
  const force = isBusiness && !management.canDelete && management.canForceDelete === true;
  const button = el(
    'button',
    isBusiness ? (force ? businessDeletion.force : businessDeletion.button) : copy.deleteUser,
    'admin-danger',
  );
  button.type = 'button';
  button.disabled = !management.canDelete && !force;
  profile.append(button);
  if (!management.canDelete) {
    const reason = message(
      isBusiness
        ? businessDeletionReason(management.deleteCode, management.deleteDetails)
        : management.deleteCode === 'USER_OWNS_BUSINESS'
          ? copy.deleteOwner
          : copy.deleteUnavailable,
    );
    reason.id = 'delete-' + type + '-reason';
    button.setAttribute('aria-describedby', reason.id);
    profile.append(reason);
  }
  if (button.disabled) return;
  const dialog = el('dialog', undefined, 'admin-dialog');
  dialog.setAttribute('role', 'alertdialog');
  const title = el('h2', isBusiness ? businessDeletion.title : copy.deleteTitle);
  title.id = 'delete-' + type + '-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const detail = el(
    'p',
    isBusiness
      ? force
        ? businessDeletion.forceDescription
        : businessDeletion.description
      : copy.deleteDescription,
  );
  detail.id = 'delete-' + type + '-details';
  dialog.setAttribute('aria-describedby', detail.id);
  const form = el('form', undefined, 'admin-edit-form');
  const status = formStatus();
  const submit = el(
    'button',
    isBusiness ? (force ? businessDeletion.force : businessDeletion.confirm) : copy.deleteConfirm,
    'admin-danger',
  );
  submit.type = 'submit';
  const confirmation = isBusiness ? el('input') : null;
  const acknowledge = force ? el('input') : null;
  const canConfirm = () =>
    (!confirmation || confirmation.value === record.id) && (!acknowledge || acknowledge.checked);
  const updateConfirmation = () => {
    submit.disabled = !canConfirm();
  };
  if (confirmation) {
    confirmation.required = true;
    confirmation.maxLength = 64;
    confirmation.dir = 'ltr';
    confirmation.autocomplete = 'off';
    confirmation.autocapitalize = 'none';
    confirmation.spellcheck = false;
    confirmation.addEventListener('input', updateConfirmation);
    form.append(formControl(businessDeletion.typeId, confirmation));
  }
  if (acknowledge) {
    acknowledge.type = 'checkbox';
    acknowledge.required = true;
    acknowledge.addEventListener('change', updateConfirmation);
    const label = el('label', undefined, 'admin-delete-acknowledge');
    label.append(acknowledge, el('span', businessDeletion.forceAccept));
    form.append(label);
  }
  const cancel = closeButton(dialog);
  cancel.autofocus = true;
  const actions = el('div', undefined, 'admin-actions');
  actions.append(cancel, submit);
  form.append(status, actions);
  const identity = el('div');
  dialog.append(title, detail, identity, form);
  dialog.addEventListener('cancel', (event) => {
    if (cancel.disabled) event.preventDefault();
  });
  button.addEventListener('click', () => {
    if (confirmation) confirmation.value = '';
    if (acknowledge) acknowledge.checked = false;
    updateConfirmation();
    status.textContent = '';
    identity.replaceChildren(
      facts(
        isBusiness
          ? [
              [copy.business, el('bdi', record.name)],
              [copy.businessId, el('bdi', record.id)],
            ]
          : [
              [copy.user, el('bdi', userName(record))],
              [copy.email, el('bdi', record.email)],
              [copy.userId, el('bdi', record.id)],
            ],
      ),
    );
    dialog.showModal();
  });
  bindSubmit(
    form,
    submit,
    status,
    async () => {
      cancel.disabled = true;
      if (confirmation) confirmation.disabled = true;
      if (acknowledge) acknowledge.disabled = true;
      try {
        const path = (isBusiness ? 'businesses/' : 'users/') + encodeURIComponent(record.id);
        await api(path, {}, undefined, 'DELETE', {
          confirmation: confirmation?.value ?? record.id,
          ...(force ? { force: true } : {}),
        });
      } finally {
        cancel.disabled = false;
        if (confirmation) confirmation.disabled = false;
        if (acknowledge) acknowledge.disabled = false;
      }
      dialog.close();
      void loadDirectory(document.querySelector('#directory-query').value);
      if (!signal.aborted) location.hash = 'directory';
    },
    copy.deleting,
    isBusiness ? businessDeletion.unavailable : copy.deleteUnavailable,
    canConfirm,
  );
  profile.append(dialog);
}

function userManagement(profile, user, management, signal) {
  if (management.canEdit) {
    const disclosure = el('details', undefined, 'admin-group');
    disclosure.append(el('summary', copy.editUser));
    const form = el('form', undefined, 'admin-edit-form');
    const fields = el('div', undefined, 'admin-profile-fields');
    const first = el('input');
    first.value = user.firstName || '';
    first.maxLength = 100;
    first.dir = 'auto';
    const last = el('input');
    last.value = user.lastName || '';
    last.maxLength = 100;
    last.dir = 'auto';
    fields.append(formControl(copy.firstName, first), formControl(copy.lastName, last));
    const submit = el('button', copy.saveProfile, 'primary');
    submit.type = 'submit';
    const status = formStatus();
    form.append(fields, submit, status);
    disclosure.append(form);
    bindSubmit(form, submit, status, async () => {
      const { user: updated } = await api('users/' + encodeURIComponent(user.id), {}, undefined, 'PATCH', {
        firstName: first.value.trim() || null,
        lastName: last.value.trim() || null,
      });
      Object.assign(user, updated);
      profile.querySelector('h2').textContent = userName(user);
      status.textContent = copy.profileSaved;
      void loadDirectory(document.querySelector('#directory-query').value);
    });
    profile.append(disclosure);
  }
  recordDeletion(profile, 'user', user, management, signal);
}

function showUser(data, signal, canManage) {
  const { user, businesses } = data;
  const profile = panel(userName(user));
  profile.append(
    facts([
      [copy.userId, el('bdi', user.id)],
      ['Email', user.email],
      ['Phone', user.phone],
      ['Created', date(user.createdAt)],
      ['Email verification', user.isVerified ? 'Verified' : 'Pending'],
      ['Phone verification', user.isPhoneVerified ? 'Verified' : 'Pending'],
    ]),
  );
  if (canManage && data.management) userManagement(profile, user, data.management, signal);
  const linked = panel('Businesses');
  const links = el('div', undefined, 'admin-links');
  for (const business of businesses) {
    links.append(recordLink('business', business.id, business.name, business.relationship));
  }
  linked.append(businesses.length ? links : message('This user has no linked businesses.'));
  const callPanel = panel('Call logs');
  const callList = el('div', undefined, 'admin-list');
  callPanel.append(callList);
  selection.replaceChildren(profile, callPanel, linked);
  void loadCalls(callList, 'user', user.id, 1, signal);
  if (user.phone) {
    const receptionPanel = panel('Reception calls');
    const receptionList = el('div', undefined, 'admin-list');
    receptionPanel.append(receptionList);
    callPanel.after(receptionPanel);
    void loadReception(receptionList, { user: user.id }, 1, signal, false);
  }
}

function noteEditor(note, save, dismiss) {
  const form = el('form', undefined, 'admin-edit-form');
  const path = el('input');
  path.required = true;
  path.maxLength = 300;
  path.placeholder = 'folder/Note.md';
  path.value = note?.path || '';
  path.dir = 'auto';
  if (!note) form.append(formControl(copy.notePath, path));
  const markdown = el('textarea');
  markdown.rows = 12;
  markdown.value = note?.markdown ?? '';
  markdown.dir = 'auto';
  markdown.maxLength = 1_000_000;
  const status = formStatus();
  const actions = el('div', undefined, 'admin-actions');
  const cancel = el('button', copy.cancel);
  const submit = el('button', copy.saveNote, 'primary');
  cancel.type = 'button';
  submit.type = 'submit';
  cancel.addEventListener('click', dismiss);
  actions.append(submit, cancel);
  form.append(formControl(copy.markdown, markdown), actions, status);
  bindSubmit(form, submit, status, async () => {
    cancel.disabled = true;
    try {
      await save({
        path: path.value.trim(),
        markdown: markdown.value,
        expectedVersion: note?.version ?? null,
      });
    } finally {
      cancel.disabled = false;
    }
  });
  return form;
}

function knowledgeView(data, signal, canManage) {
  const view = el('div');
  const notes = el('section', undefined, 'admin-group');
  const heading = el('div', undefined, 'admin-section-heading');
  heading.append(el('h3', 'Vault notes'));
  notes.append(heading);
  const emptyNotes = message('This business has no stored vault notes.');
  emptyNotes.hidden = Boolean(data.notes.length);
  notes.append(emptyNotes);
  const noteList = el('div', undefined, 'admin-note-list');
  const preview = el('div', undefined, 'note-preview');
  preview.hidden = true;
  const businessNotePath = 'businesses/' + encodeURIComponent(data.business.id) + '/note';
  const canEditNotes = canManage && data.management?.canEditNotes === true;
  const noteButtons = new Map();
  let requestId = 0;

  function selectNote(path) {
    for (const [key, button] of noteButtons) button.setAttribute('aria-pressed', String(key === path));
  }

  async function saveNote(input, id) {
    const { note } = await api(businessNotePath, {}, undefined, 'PUT', input);
    if (signal.aborted) return;
    if (!noteButtons.has(note.path)) addNote(note.path);
    if (id !== requestId) return;
    selectNote(note.path);
    renderNote(note, id, true);
    const status = formStatus();
    status.textContent = copy.noteSaved;
    preview.append(status);
  }

  function renderNote(note, id, focusTitle = false) {
    const content = el('pre', note.markdown, 'admin-content');
    content.dir = 'auto';
    const title = el('h4', note.path);
    title.tabIndex = -1;
    preview.replaceChildren(title, content);
    if (canEditNotes && note.editable && note.version) {
      const edit = el('button', copy.editMarkdown);
      edit.type = 'button';
      edit.addEventListener('click', () => {
        const editor = noteEditor(
          note,
          (input) => saveNote(input, id),
          () => renderNote(note, id, true),
        );
        preview.replaceChildren(title, editor);
        editor.querySelector('textarea').focus();
      });
      preview.append(edit);
    }
    if (focusTitle) title.focus();
  }

  function addNote(path) {
    const button = el('button', path);
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', async () => {
      const id = ++requestId;
      selectNote(path);
      preview.hidden = false;
      preview.replaceChildren(el('h4', path), message('Loading note…'));
      try {
        const response = await api(businessNotePath, { path }, signal);
        if (id === requestId && !signal.aborted) renderNote(response.note, id);
      } catch (error) {
        if (id === requestId && !signal.aborted) preview.replaceChildren(message(error.message, true));
      }
    });
    noteButtons.set(path, button);
    noteList.append(button);
    emptyNotes.hidden = true;
  }

  for (const note of data.notes) addNote(note.path);
  if (canEditNotes) {
    const create = el('button', copy.newNote);
    create.type = 'button';
    create.addEventListener('click', () => {
      const id = ++requestId;
      selectNote();
      const editor = noteEditor(
        null,
        (input) => saveNote(input, id),
        () => {
          preview.hidden = true;
          create.focus();
        },
      );
      preview.hidden = false;
      preview.replaceChildren(el('h4', copy.newNote), editor);
      editor.querySelector('input').focus();
    });
    heading.append(create);
  }
  notes.append(noteList, preview);
  const entries = el('section', undefined, 'admin-group');
  entries.append(el('h3', 'Business knowledge entries'));
  if (!data.entries.length) entries.append(message('This business has no structured knowledge entries.'));
  for (const entry of data.entries) {
    const row = expandable(
      entry.title,
      [
        label(entry.kind),
        label(entry.visibility),
        'Version ' + entry.version,
        entry.active ? 'Active' : 'Inactive',
      ].join(' · '),
    );
    row.append(
      el('p', 'Updated ' + date(entry.updatedAt), 'admin-muted'),
      el('pre', entry.content, 'admin-content'),
    );
    entries.append(row);
  }
  if (data.moreEntries) entries.append(message('Showing the 100 most recently updated entries.'));
  view.append(notes, entries);
  return view;
}

function showBusiness(data, signal, initialView, canManage) {
  const business = data.business;
  const profile = panel(business.name);
  const owner = el('a', userName(business.user), 'admin-owner');
  owner.href = '#user=' + encodeURIComponent(business.user.id);
  profile.append(
    facts([
      ['Owner', owner],
      ['Industry', label(business.industry)],
      ['Phone', business.phone],
      ['Email', business.email],
      ['Address', business.address],
      ['Website', business.website],
    ]),
  );
  if (business.about) profile.append(el('p', business.about, 'admin-muted'));
  if (canManage && typeof data.management?.canDelete === 'boolean') {
    recordDeletion(profile, 'business', business, data.management, signal);
  }

  const details = panel();
  const buttons = el('div', undefined, 'admin-tabs');
  buttons.setAttribute('role', 'group');
  buttons.setAttribute('aria-label', 'Business records');
  const callButton = el('button', 'Call logs');
  const knowledgeButton = el('button', 'Knowledge base');
  const graphButton = el('button', 'Vault graph');
  const callList = el('div', undefined, 'admin-list');
  callList.setAttribute('aria-live', 'polite');
  const knowledge = knowledgeView(data, signal, canManage);
  const businessPath = 'businesses/' + encodeURIComponent(business.id);
  const graph = createVaultGraph(
    () => api(businessPath + '/graph', {}, signal),
    (path) => api(businessPath + '/note', { path }, signal),
    signal,
  );
  const tabs = new Map([
    ['calls', { button: callButton, section: callList }],
    ['knowledge', { button: knowledgeButton, section: knowledge }],
    ['graph', { button: graphButton, section: graph.root }],
  ]);
  function toggle(view) {
    for (const [id, { button, section }] of tabs) {
      const active = view === id;
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('primary', active);
      section.hidden = !active;
    }
    if (view === 'graph') graph.open();
  }
  for (const [id, { button }] of tabs) {
    button.addEventListener('click', () => {
      history.replaceState(null, '', '#business=' + business.id + (id === 'calls' ? '' : '&view=' + id));
      toggle(id);
    });
    buttons.append(button);
  }
  details.append(buttons, callList, knowledge, graph.root);
  toggle(initialView || 'calls');
  selection.replaceChildren(profile, details);
  void loadCalls(callList, 'business', business.id, 1, signal);
}

async function loadReception(container, filters, page, parentSignal, showProfile = true) {
  const signal = pageSignal(container, parentSignal);
  container.replaceChildren(message('Looking up caller…'));
  try {
    const data = await api('reception', { ...filters, page }, signal);
    if (signal.aborted) return;
    const profile = el('section', undefined, 'admin-group');
    profile.append(el('h3', 'Voice signup'));
    if (data.profile) {
      profile.append(
        facts([
          ['Caller ID', data.number],
          ['Confirmed name', data.profile.name],
          ['Confirmed location', data.profile.location],
          ['WhatsApp handoff', label(data.profile.handoffStatus)],
        ]),
      );
    } else profile.append(message('No voice signup details for this number.'));
    const calls = el('section', undefined, 'admin-group');
    calls.append(el('h3', 'Call history · ' + data.callCount));
    for (const call of data.calls) {
      const status = call.recording ? label(call.recording.status) : 'Recording status unavailable';
      const row = expandable('Call ' + call.ordinal, [date(call.recording?.createdAt), status].join(' · '));
      row.append(
        facts([
          ['Call ID', call.id],
          ['Recording status', status],
          [
            'Duration',
            duration(
              typeof call.recording?.durationMs === 'number' ? call.recording.durationMs / 1000 : null,
            ),
          ],
          ['Last updated', date(call.recording?.updatedAt)],
        ]),
      );
      appendCallMedia(row, 'reception-calls/' + encodeURIComponent(call.id), signal);
      calls.append(row);
    }
    if (!data.calls.length) calls.append(message('No local reception calls for this number.'));
    appendPager(calls, data.page, data.more, (next) =>
      loadReception(container, filters, next, parentSignal, showProfile),
    );
    container.replaceChildren(...(showProfile ? [profile, calls] : [calls]));
  } catch (error) {
    if (!signal.aborted) container.replaceChildren(message(error.message, true));
  }
}

function lookupReception(number) {
  lastReceptionLookup = number;
  receptionRequest?.abort();
  receptionRequest = new AbortController();
  return loadReception(receptionResults, { number }, 1, receptionRequest.signal);
}

function auditTable() {
  const table = el('table', undefined, 'admin-audit-table');
  table.setAttribute('aria-label', copy.auditLog);
  const heading = table.createTHead().insertRow();
  for (const title of [copy.time, copy.source, copy.action, copy.outcome, copy.context, copy.latency]) {
    const cell = el('th', title);
    cell.scope = 'col';
    heading.append(cell);
  }
  table.createTBody();
  return table;
}

function auditRow(event) {
  const row = el('tr');
  row.insertCell().textContent = date(event.createdAt);
  const sources = { admin: copy.admin, mcp: 'MCP', agent: copy.agent };
  row.insertCell().textContent = sources[event.source] ?? event.source;
  const action = el('code', event.action);
  action.dir = 'ltr';
  row.insertCell().append(action);
  const outcome = row.insertCell();
  const outcomes = { success: copy.success, failure: copy.failure, denied: copy.denied };
  outcome.append(el('span', outcomes[event.outcome] ?? event.outcome, 'admin-audit-outcome'));
  if (event.errorCode) {
    const code = el('small');
    code.append(el('bdi', event.errorCode));
    outcome.append(code);
  }
  const context = row.insertCell();
  const targetTitles = { user: copy.user, business: copy.business };
  const identifiers = [
    [copy.actor, event.actorUserId],
    [copy.business, event.businessId],
    [targetTitles[event.targetType] ?? copy.target, event.targetId],
    [copy.request, event.requestId],
  ];
  for (const [title, id] of identifiers) {
    if (id) {
      const identifier = el('small', title + ' ');
      identifier.append(el('bdi', id));
      context.append(identifier);
    }
  }
  if (!context.children.length) context.textContent = '—';
  row.insertCell().textContent =
    typeof event.durationMs === 'number'
      ? new Intl.NumberFormat(locale, { style: 'unit', unit: 'millisecond' }).format(event.durationMs)
      : '—';
  return row;
}

async function loadAudit(parentSignal, filters, before) {
  const signal = pageSignal(auditResults, parentSignal);
  if (!before) auditResults.replaceChildren();
  auditStatus.classList.remove('admin-error');
  auditStatus.textContent = copy.loadingAudit;
  auditMore.disabled = true;
  try {
    const { events, nextCursor } = await api(
      'audit',
      before ? { ...filters, limit: 50, before } : { ...filters, limit: 50 },
      signal,
    );
    if (signal.aborted) return;
    if (events.length) {
      let table = auditResults.querySelector('table');
      if (!table) {
        table = auditTable();
        auditResults.append(table);
      }
      table.tBodies[0].append(...events.map(auditRow));
    }
    auditStatus.textContent = auditResults.children.length ? '' : copy.noAudit;
    auditMore.hidden = !nextCursor;
    auditMore.onclick = nextCursor ? () => void loadAudit(parentSignal, filters, nextCursor) : null;
  } catch (error) {
    if (!signal.aborted) {
      auditStatus.classList.add('admin-error');
      auditStatus.textContent = managementError(error, copy.auditUnavailable);
    }
  } finally {
    if (!signal.aborted) auditMore.disabled = false;
  }
}

function refreshAudit(signal) {
  const filters = {};
  for (const { name, value } of auditFilters.elements) {
    if (name && value.trim()) filters[name] = value.trim();
  }
  auditMore.hidden = true;
  void loadAudit(signal, filters);
}

async function showRoute() {
  selectionRequest?.abort();
  selectionRequest = new AbortController();
  const { signal } = selectionRequest;
  const hash = location.hash.slice(1);
  const inReception = hash === 'reception';
  const inAudit = hash === 'audit';
  if (!inReception) receptionRequest?.abort();
  reception.hidden = !inReception;
  audit.hidden = !inAudit;
  directory.hidden = inReception || inAudit;
  const activeLink = document.querySelector(
    inReception ? '#reception-link' : inAudit ? '#audit-link' : '#directory-link',
  );
  for (const link of document.querySelectorAll('.admin-nav a')) link.removeAttribute('aria-current');
  activeLink.setAttribute('aria-current', 'page');
  markSelected();
  if (inReception) {
    if (lastReceptionLookup) void lookupReception(lastReceptionLookup);
    return;
  }
  if (inAudit) {
    const { canAudit } = await adminSettings;
    if (signal.aborted) return;
    auditFilters.hidden = !canAudit;
    if (canAudit) {
      auditFilters.onsubmit = (event) => {
        event.preventDefault();
        refreshAudit(signal);
      };
      refreshAudit(signal);
    } else {
      auditStatus.textContent = copy.auditUnavailable;
    }
    return;
  }
  const match = /^(user|business)=([a-zA-Z0-9_-]{1,64})(?:&view=(knowledge|graph))?$/.exec(hash);
  if (!match) {
    const empty = panel();
    empty.append(message('Select a user or business in the directory.'));
    selection.replaceChildren(empty);
    return;
  }
  const [, type, id, view] = match;
  const pending = panel();
  pending.append(message('Loading ' + type + '…'));
  selection.replaceChildren(pending);
  try {
    const [data, { canManage }] = await Promise.all([
      api((type === 'user' ? 'users/' : 'businesses/') + id, {}, signal),
      adminSettings,
    ]);
    if (signal.aborted) return;
    if (type === 'user') showUser(data, signal, canManage);
    else showBusiness(data, signal, view, canManage);
  } catch (error) {
    if (!signal.aborted) pending.replaceChildren(message(error.message, true));
  }
}

search.addEventListener('submit', (event) => {
  event.preventDefault();
  void loadDirectory(document.querySelector('#directory-query').value);
});
document.querySelector('#reception-search').addEventListener('submit', (event) => {
  event.preventDefault();
  void lookupReception(receptionNumber.value);
});
window.addEventListener('hashchange', () => void showRoute());
void showRoute();
void loadDirectory('', true);
