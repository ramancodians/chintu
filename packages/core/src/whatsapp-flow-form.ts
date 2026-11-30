import {
  defineForm,
  formTextLimit,
  isFormChoiceSource,
  validateFormAnswers,
  validateFormChoices,
  type FormAnswers,
  type FormChoice,
  type FormChoiceLists,
  type FormDefinition,
  type FormField,
} from './form-definition';
import {
  action,
  data,
  field,
  flow,
  screen,
  ui,
  type FlowComponent,
  type FlowJson,
  type FlowObject,
  type FlowValue,
} from './whatsapp-flow-ui';

export const WHATSAPP_FORM_SCREEN = 'FORM';

export interface WhatsAppFormCopy {
  readonly submit: string;
  readonly wholeNumberHint: string;
}

export interface WhatsAppFormOptions {
  /** Compile a Flow asset that accepts a sparse map of confirmed voice answers at launch. */
  readonly resume?: boolean;
}

const defaultCopy: WhatsAppFormCopy = {
  submit: 'Submit',
  wholeNumberHint: 'Enter a whole number.',
};
const resumeDataKey = 'resume_values';
type ResumeField = Exclude<FormField, { kind: 'optIn' }>;

function resumableFields(definition: FormDefinition) {
  const fields: ResumeField[] = [];
  const ids = new Set<string>();
  for (const field of definition.fields) {
    // A fresh check is needed on WhatsApp before displaying fields gated by consent.
    if (field.kind === 'optIn' || (field.visibleWhen && !ids.has(field.visibleWhen.fieldId))) continue;
    fields.push(field);
    ids.add(field.id);
  }
  return fields;
}

function resumeExample(field: ResumeField): string | string[] | undefined {
  switch (field.kind) {
    case 'number':
      return '1';
    case 'date':
      return field.minDate ?? field.maxDate ?? '2030-01-01';
    case 'select':
    case 'multiSelect': {
      const choices = isFormChoiceSource(field.choices) ? field.choices.preview : field.choices;
      const id = choices.find((choice) => choice.enabled !== false)?.id;
      return field.kind === 'multiSelect' ? (id ? [id] : []) : id;
    }
    case 'text':
    case 'longText': {
      const sample =
        field.kind === 'text' && field.format === 'email'
          ? 'a@example.com'
          : field.kind === 'text' && field.format === 'phone'
            ? '5550100'
            : field.label.trim().slice(0, formTextLimit(field));
      return sample.length <= formTextLimit(field) ? sample : undefined;
    }
  }
}

function resumeDataModel(fields: readonly ResumeField[]): FlowObject {
  const properties: Record<string, FlowObject> = {};
  const example: Record<string, string | string[]> = {};
  for (const field of fields) {
    properties[field.id] =
      field.kind === 'multiSelect' ? { type: 'array', items: { type: 'string' } } : { type: 'string' };
    const value = resumeExample(field);
    if (value !== undefined) example[field.id] = value;
  }
  return { type: 'object', properties, __example__: example };
}

function choicesKey(fieldId: string): string {
  return `choices_${fieldId}`;
}

function whatsappChoices(choices: readonly FormChoice[], formField: FormField) {
  const limit = formField.kind === 'multiSelect' ? 20 : 200;
  if (choices.length > limit || choices.some(({ label }) => label.length > 30)) {
    throw new Error(`WhatsApp choices for ${formField.id} allow up to ${limit} labels of 30 characters.`);
  }
  return choices.map(({ id, label, enabled = true }) => ({ id, title: label, enabled }));
}

function component(formField: FormField, copy: WhatsAppFormCopy): FlowComponent {
  const { id, label, required } = formField;
  switch (formField.kind) {
    case 'text':
      return ui.textInput(id, label, {
        'input-type': formField.format ?? 'text',
        'max-chars': formTextLimit(formField),
        required,
      });
    case 'longText':
      return ui.textArea(id, label, { 'max-length': formTextLimit(formField), required });
    case 'number':
      return ui.textInput(id, label, {
        'input-type': 'number',
        'helper-text': copy.wholeNumberHint,
        pattern: '^[0-9]+$',
        required,
      });
    case 'date':
      return ui.calendar(id, label, {
        mode: 'single',
        ...(required === undefined ? {} : { required }),
        ...(formField.minDate ? { 'min-date': formField.minDate } : {}),
        ...(formField.maxDate ? { 'max-date': formField.maxDate } : {}),
      });
    case 'optIn':
      return ui.optIn(id, label, { required });
    case 'select':
    case 'multiSelect': {
      const choices = isFormChoiceSource(formField.choices)
        ? data(choicesKey(id))
        : whatsappChoices(formField.choices, formField);
      return formField.kind === 'select'
        ? ui.dropdown(id, label, choices, { required })
        : ui.checkboxGroup(id, label, choices, { required });
    }
  }
}

/** Compile the typed form to a Flow JSON asset for the existing draft upload route. */
export function compileWhatsAppForm(
  definition: FormDefinition,
  copy: WhatsAppFormCopy = defaultCopy,
  { resume = false }: WhatsAppFormOptions = {},
): FlowJson {
  defineForm(definition);
  const description = definition.description?.trim();
  if (definition.title.length > 80 || (description && description.length > 4096)) {
    throw new Error('WhatsApp allows an 80-character heading and a 4096-character description.');
  }
  if (
    !copy.submit.trim() ||
    copy.submit.length > 35 ||
    !copy.wholeNumberHint.trim() ||
    copy.wholeNumberHint.length > 80
  ) {
    throw new Error(
      'WhatsApp form copy requires a submit label up to 35 characters and a number hint up to 80.',
    );
  }
  const labelLimits: Partial<Record<FormField['kind'], number>> = {
    select: 20,
    multiSelect: 30,
    date: 40,
    optIn: 120,
  };
  // Component references use Meta 7.3 nested expressions. Carry parent gates forward
  // so editing a previous answer hides all descendants, even if the client retains their values.
  const conditions = new Map<string, string>();
  const dataModel: Record<string, FlowObject> = {};
  const inputs = definition.fields.map((formField) => {
    const { id, visibleWhen } = formField;
    const limit = labelLimits[formField.kind];
    if (limit && formField.label.length > limit) {
      throw new Error(`WhatsApp allows labels of up to ${limit} characters for ${id}.`);
    }
    if (formField.kind === 'select' || formField.kind === 'multiSelect') {
      const { choices } = formField;
      if (isFormChoiceSource(choices)) {
        dataModel[choicesKey(id)] = {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              enabled: { type: 'boolean' },
            },
          },
          __example__: whatsappChoices(choices.preview, formField),
        };
      }
    }
    const input = component(formField, copy);
    if (!visibleWhen) return input;
    const parentGate = conditions.get(visibleWhen.fieldId);
    const expected = typeof visibleWhen.equals === 'string' ? `'${visibleWhen.equals}'` : 'true';
    const ownGate = `${field(visibleWhen.fieldId)} == ${expected}`;
    const gate = parentGate ? `${parentGate} && (${ownGate})` : `(${ownGate})`;
    conditions.set(id, gate);
    const expression = `\`${gate}\``;
    return { ...input, visible: expression, ...(formField.required && { required: expression }) };
  });
  const formChildren = [
    ...inputs,
    ui.footer(
      copy.submit,
      action.complete(Object.fromEntries(definition.fields.map(({ id }) => [id, field(id)]))),
    ),
  ];
  const resumeFields = resume ? resumableFields(definition) : [];
  const resumeEnabled = resumeFields.length > 0;
  if (resumeEnabled) dataModel[resumeDataKey] = resumeDataModel(resumeFields);
  const children = [
    ui.heading(definition.title),
    ...(description ? [ui.body(description)] : []),
    ...(resumeEnabled
      ? [ui.form('form', formChildren, { 'init-values': data(resumeDataKey) })]
      : formChildren),
  ];
  if (children.length + (resumeEnabled ? formChildren.length : 0) > 50) {
    throw new Error('A WhatsApp form screen supports at most 50 components.');
  }
  if (definition.fields.filter(({ kind }) => kind === 'optIn').length > 5) {
    throw new Error('A WhatsApp form screen supports at most five opt-in fields.');
  }
  return flow([
    screen(WHATSAPP_FORM_SCREEN, children, {
      title: definition.title,
      terminal: true,
      success: true,
      ...(Object.keys(dataModel).length && { data: dataModel }),
    }),
  ]);
}

/** Pass real choices and, for a resume-enabled asset, the allowed confirmed answers. */
export function whatsappFormLaunchData(
  definition: FormDefinition,
  choiceLists: FormChoiceLists,
  answers?: FormAnswers,
): FlowObject {
  defineForm(definition);
  const launchData: Record<string, FlowValue> = {};
  for (const formField of definition.fields) {
    if (formField.kind !== 'select' && formField.kind !== 'multiSelect') continue;
    const { choices } = formField;
    if (!isFormChoiceSource(choices)) continue;
    const runtimeChoices = Object.hasOwn(choiceLists, choices.source)
      ? choiceLists[choices.source]
      : undefined;
    if (!runtimeChoices) throw new Error(`Missing launch choices for ${choices.source}.`);
    validateFormChoices(runtimeChoices, choices.source);
    launchData[choicesKey(formField.id)] = whatsappChoices(runtimeChoices, formField);
  }
  if (answers === undefined) return launchData;

  const fields = resumableFields(definition);
  if (!fields.length) return launchData;
  const requested = Object.fromEntries(
    fields.filter(({ id }) => Object.hasOwn(answers, id)).map(({ id }) => [id, answers[id]]),
  );
  const checked = validateFormAnswers(definition, requested, choiceLists).answers;
  // Meta Text Entry fields take string values, including digit strings for number inputs.
  launchData[resumeDataKey] = Object.fromEntries(
    Object.entries(checked).map(([id, value]) => [id, typeof value === 'number' ? String(value) : value]),
  );
  return launchData;
}
