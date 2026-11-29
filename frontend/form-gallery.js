/* global document, window */

import { isFormFieldVisible, validateFormAnswers } from '../packages/core/src/form-definition';

const catalogue = document.querySelector('#catalogue');
const phoneBody = document.querySelector('#phone-body');
const phone = document.querySelector('#phone');
const help = document.querySelector('#help');
const status = document.querySelector('#status');
const resultPanel = document.querySelector('#result-panel');
const flowJson = document.querySelector('#flow-json');
const modeButtons = document.querySelectorAll('[data-mode]');
const reset = document.querySelector('#reset');
const submit = document.querySelector('#submit');
const languageSelect = document.querySelector('#details-language');
const languagePicker = document.querySelector('#details-locale-picker');
const answers = {};
const pairs = new Map();
const nativeControls = new Map();

let gallery;
let mode = 'shared';
let nativeIndex = 0;
let detailsLanguage = 'en';

const fieldTitles = {
  name: 'Short text',
  email: 'Email',
  phone: 'Phone',
  notes: 'Long text',
  visitors: 'Number',
  date: 'Calendar',
  contact: 'Single choice',
  services: 'Multiple choices',
  consent: 'Opt-in',
  branch: 'Dynamic choices',
  time: 'Conditional field',
};

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function controlChoices(component) {
  const source = component['data-source'];
  if (Array.isArray(source)) return source;
  const key = /^\$\{data\.([a-z0-9_]+)\}$/.exec(source)?.[1];
  return activePresentation().launchData[key] ?? [];
}

function activePresentation() {
  return mode === 'details' ? gallery.details[detailsLanguage] : gallery;
}

function makeControl(component, prefix) {
  const { type, label, name } = component;
  const elementId = prefix + '-' + name;
  const group = ['CheckboxGroup', 'RadioButtonsGroup', 'ChipsSelector', 'OptIn'].includes(type);
  const wrapper = node(group ? 'fieldset' : 'div', 'control');
  wrapper.id = elementId + '-container';
  const title = node(group ? 'legend' : 'label', 'control-label', label);
  if (!group) title.htmlFor = elementId;
  if (component.required) {
    const required = node('span', 'required', ' *');
    required.setAttribute('aria-hidden', 'true');
    title.append(required);
  }
  let inputs;

  if (group) {
    if (type !== 'OptIn') wrapper.append(title);
    else wrapper.setAttribute('aria-label', label);
    const choices = type === 'OptIn' ? [{ id: 'opt-in', title: label }] : controlChoices(component);
    const options = node('div', type === 'ChipsSelector' ? 'options chips' : 'options');
    inputs = choices.map(({ id, title: optionTitle, enabled }) => {
      const row = node('label', 'option');
      const input = node('input');
      input.type = type === 'RadioButtonsGroup' ? 'radio' : 'checkbox';
      input.name = elementId;
      input.value = id;
      input.disabled = enabled === false;
      const optionLabel = node('span', '', optionTitle);
      if (type === 'OptIn' && component.required) {
        optionLabel.append(node('span', 'required', ' *'));
      }
      row.append(input, optionLabel);
      options.append(row);
      return input;
    });
    wrapper.append(options);
  } else {
    const input = node(type === 'TextArea' ? 'textarea' : type === 'Dropdown' ? 'select' : 'input', 'entry');
    input.id = elementId;
    input.name = name;
    if (type === 'Dropdown') {
      input.append(node('option', '', 'Select an option'));
      input.firstChild.value = '';
      for (const { id, title, enabled } of controlChoices(component)) {
        const option = node('option', '', title);
        option.value = id;
        option.disabled = enabled === false;
        input.append(option);
      }
    } else if (type === 'TextArea') {
      input.rows = 2;
      input.maxLength = component['max-length'];
    } else {
      const format = component['input-type'];
      input.type =
        type === 'CalendarPicker' || type === 'DatePicker'
          ? 'date'
          : type === 'PhotoPicker' || type === 'DocumentPicker'
            ? 'file'
            : format === 'phone'
              ? 'tel'
              : format === 'passcode'
                ? 'password'
                : (format ?? 'text');
      if (format === 'number') {
        input.min = '0';
        input.step = '1';
      }
      if (format === 'passcode') input.inputMode = 'numeric';
      if (type === 'PhotoPicker') input.accept = 'image/*';
      if (type === 'DocumentPicker') input.accept = '.pdf,.doc,.docx,.txt';
      if (component['max-chars']) input.maxLength = component['max-chars'];
      if (component['min-date']) input.min = component['min-date'];
      if (component['max-date']) input.max = component['max-date'];
    }
    wrapper.append(title, input);
    inputs = [input];
  }

  if (component['helper-text']) {
    const helper = node('p', 'hint', component['helper-text']);
    helper.id = elementId + '-hint';
    for (const input of inputs) input.setAttribute('aria-describedby', helper.id);
    wrapper.append(helper);
  }
  const error = node('p', 'field-error');
  error.id = elementId + '-error';
  error.lang = 'en';
  error.hidden = true;
  for (const input of inputs) {
    input.setAttribute('aria-errormessage', error.id);
    if (component.required && (!group || type === 'OptIn' || type === 'RadioButtonsGroup')) {
      input.setAttribute('aria-required', 'true');
    }
  }
  wrapper.append(error);
  const disabled = inputs.map((input) => input.disabled);
  return {
    wrapper,
    focus: () => inputs.find((input) => !input.disabled)?.focus({ preventScroll: true }),
    read: () => {
      if (type === 'OptIn') return inputs[0].checked;
      if (type === 'CheckboxGroup' || type === 'ChipsSelector') {
        return inputs.filter((input) => input.checked).map((input) => input.value);
      }
      if (type === 'RadioButtonsGroup') return inputs.find((input) => input.checked)?.value ?? '';
      return inputs[0].value;
    },
    write(value) {
      if (type === 'OptIn') inputs[0].checked = value === true;
      else if (type === 'CheckboxGroup' || type === 'ChipsSelector') {
        for (const input of inputs) input.checked = value?.includes(input.value) ?? false;
      } else if (type === 'RadioButtonsGroup') {
        for (const input of inputs) input.checked = value === input.value;
      } else if (inputs[0].type !== 'file') inputs[0].value = value ?? '';
    },
    setDisabled(value) {
      inputs.forEach((input, index) => (input.disabled = value || disabled[index]));
    },
    setError(message) {
      error.textContent = message;
      error.hidden = !message;
      for (const input of inputs) {
        if (message) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
      }
    },
    onInput(handler) {
      for (const input of inputs) input.addEventListener('input', handler);
    },
  };
}

function reveal(preview) {
  phone.scrollIntoView?.({ block: 'nearest' });
  phoneBody.scrollTop +=
    preview.wrapper.getBoundingClientRect().top - phoneBody.getBoundingClientRect().top - 16;
  preview.focus();
}

function fieldCard(title, component) {
  const card = node('article', 'card');
  const heading = node('div', 'card-heading');
  const code = component['input-type'] ? component.type + ' · ' + component['input-type'] : component.type;
  heading.append(node('h3', '', title), node('code', '', code));
  card.append(heading);
  return card;
}

function showForm() {
  const { definition, flow, launchData, locale = 'en-IN', direction = 'ltr' } = activePresentation();
  const screen = flow.screens[0];
  const components = new Map(screen.layout.children.map((component) => [component.name, component]));
  const formHeading = screen.layout.children.find((component) => component.type === 'TextHeading');
  const formBody = screen.layout.children.find((component) => component.type === 'TextBody');
  const formFooter = screen.layout.children.find((component) => component.type === 'Footer');
  submit.textContent = mode === 'details' ? formFooter.label : 'Submit preview';
  phoneBody.replaceChildren(node('h3', 'phone-title', formHeading?.text ?? screen.title));
  if (formBody) phoneBody.append(node('p', 'phone-description', formBody.text));
  const list = node('div', 'phone-fields');
  phoneBody.append(list);
  catalogue.replaceChildren();
  pairs.clear();
  for (const field of definition.fields) {
    const component = components.get(field.id);
    const card = fieldCard(fieldTitles[field.id] ?? field.label, component);
    const control = makeControl(component, 'field');
    const preview = makeControl(component, 'flow');
    const title = card.querySelector('h3');
    for (const element of [title, control.wrapper, preview.wrapper]) {
      element.lang = locale;
      element.dir = direction;
    }
    const see = node('button', 'show-control', 'Show in preview');
    see.type = 'button';
    see.setAttribute('aria-label', 'Show ' + field.label + ' in preview');
    see.addEventListener('click', () => reveal(preview));
    const note = field.visibleWhen
      ? node('p', 'hint', 'Appears when Contact preference is WhatsApp.')
      : field.id === 'branch'
        ? node('p', 'hint', 'Choices supplied when this Flow opens.')
        : null;
    card.append(control.wrapper);
    if (note) card.append(note);
    card.append(see);
    catalogue.append(card);
    list.append(preview.wrapper);
    pairs.set(field.id, { field, card, control, preview, see });
    control.write(answers[field.id]);
    preview.write(answers[field.id]);
    for (const [from, to] of [
      [control, preview],
      [preview, control],
    ]) {
      from.onInput(() => {
        answers[field.id] = from.read();
        to.write(answers[field.id]);
        control.setError('');
        preview.setError('');
        resetResult();
        updateVisibility();
      });
    }
  }
  flowJson.textContent = JSON.stringify({ flow, launchData }, null, 2);
  updateVisibility();
}

function updateVisibility() {
  const { definition, choiceLists } = activePresentation();
  const validated = validateFormAnswers(definition, answers, choiceLists);
  for (const { field, card, control, preview, see } of pairs.values()) {
    const visible = isFormFieldVisible(field, validated.answers);
    control.setDisabled(!visible);
    preview.wrapper.hidden = !visible;
    see.disabled = !visible;
    card.toggleAttribute('data-inactive', !visible);
  }
}

function showNative() {
  pairs.clear();
  nativeControls.clear();
  catalogue.replaceChildren();
  gallery.nativeInputs.forEach(({ title, component }, index) => {
    const card = fieldCard(title, component);
    const control = makeControl(component, 'native');
    nativeControls.set(index, control);
    const button = node('button', 'show-control', 'Show in preview');
    button.type = 'button';
    button.setAttribute('aria-label', 'Show ' + title + ' in preview');
    button.setAttribute('aria-pressed', String(index === nativeIndex));
    button.addEventListener('click', () => {
      nativeIndex = index;
      for (const other of catalogue.querySelectorAll('.show-control')) {
        other.setAttribute('aria-pressed', String(other === button));
      }
      showNativePreview();
      phone.scrollIntoView?.({ block: 'nearest' });
    });
    control.onInput(() => {
      if (index === nativeIndex) nativePreview.write(control.read());
    });
    card.append(control.wrapper, button);
    catalogue.append(card);
  });
  showNativePreview();
}

let nativePreview;

function showNativePreview() {
  const { title, component } = gallery.nativeInputs[nativeIndex];
  nativePreview = makeControl(component, 'flow-native');
  const control = nativeControls.get(nativeIndex);
  nativePreview.write(control.read());
  nativePreview.onInput(() => control.write(nativePreview.read()));
  phoneBody.replaceChildren(
    node('h3', 'phone-title', title),
    node('p', 'phone-description', 'Standalone Flow component'),
    nativePreview.wrapper,
  );
  flowJson.textContent = JSON.stringify(component, null, 2);
  phoneBody.scrollTop = 0;
}

function resetResult() {
  status.textContent = 'Answers stay in this preview.';
  status.classList.remove('field-error');
  resultPanel.hidden = true;
}

function showMode(next) {
  mode = next;
  const { locale = 'en-IN', direction = 'ltr' } = activePresentation();
  phone.lang = locale;
  phone.dir = direction;
  languagePicker.hidden = mode !== 'details';
  for (const button of modeButtons) button.setAttribute('aria-pressed', String(button.dataset.mode === next));
  help.textContent =
    next === 'native'
      ? 'These inputs are available through the Flow component helpers.'
      : 'Both views share the same answers.';
  submit.hidden = next === 'native';
  document.querySelector('#json-label').textContent =
    next === 'native' ? 'View component JSON' : 'View compiled Flow JSON';
  resetResult();
  if (mode === 'native') showNative();
  else showForm();
  phoneBody.scrollTop = 0;
}

for (const button of modeButtons) {
  button.addEventListener('click', () => {
    if (gallery && button.dataset.mode !== mode) showMode(button.dataset.mode);
  });
}

reset.addEventListener('click', () => {
  if (!gallery) return;
  if (mode !== 'native') for (const { id } of activePresentation().definition.fields) delete answers[id];
  showMode(mode);
});

languageSelect.addEventListener('change', () => {
  detailsLanguage = languageSelect.value;
  showMode('details');
});

phone.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!gallery || mode === 'native') return;
  const { definition, choiceLists } = activePresentation();
  const result = validateFormAnswers(definition, answers, choiceLists);
  const issues = new Map(result.issues.map((issue) => [issue.fieldId, issue.code]));
  for (const [id, { control, preview }] of pairs) {
    const issue = issues.get(id);
    const message = issue === 'required' ? 'This field is required.' : issue ? 'Check this answer.' : '';
    control.setError(message);
    preview.setError(message);
  }
  const first = result.issues[0];
  if (first) {
    status.textContent = 'Check the highlighted fields.';
    status.classList.add('field-error');
    resultPanel.hidden = true;
    reveal(pairs.get(first.fieldId).preview);
    return;
  }
  status.textContent = 'Preview passed validation.';
  status.classList.remove('field-error');
  document.querySelector('#result').textContent = JSON.stringify(result.answers, null, 2);
  resultPanel.hidden = false;
  resultPanel.open = true;
});

try {
  const response = await fetch('/ui/data.json');
  if (!response.ok) throw new Error('Gallery unavailable');
  gallery = await response.json();
  for (const [language, { label, locale, direction }] of Object.entries(gallery.details)) {
    const option = node('option', '', label);
    option.value = language;
    option.lang = locale;
    option.dir = direction;
    languageSelect.append(option);
  }
  const params = new URL(window.location.href).searchParams;
  const requestedLanguage = params.get('lang');
  if (Object.hasOwn(gallery.details, requestedLanguage)) detailsLanguage = requestedLanguage;
  languageSelect.value = detailsLanguage;
  showMode(params.get('example') === 'details' ? 'details' : 'shared');
} catch {
  catalogue.replaceChildren(
    node('p', 'field-error', 'Could not load the input library. Refresh this page to retry.'),
  );
  reset.disabled = true;
  submit.disabled = true;
}
catalogue.setAttribute('aria-busy', 'false');
