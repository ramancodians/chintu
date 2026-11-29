export interface FormChoice {
  readonly id: string;
  readonly label: string;
  readonly enabled?: boolean;
}

export interface FormChoiceSource {
  readonly source: string;
  readonly preview: readonly FormChoice[];
}

export interface FormCondition {
  readonly fieldId: string;
  readonly equals: string | true;
}

interface FormFieldBase {
  readonly id: string;
  readonly label: string;
  readonly prompt?: string;
  readonly required?: boolean;
  readonly visibleWhen?: FormCondition;
}

export type FormField = FormFieldBase &
  (
    | { readonly kind: 'text'; readonly format?: 'email' | 'phone'; readonly maxLength?: number }
    | { readonly kind: 'longText'; readonly maxLength?: number }
    | { readonly kind: 'number' }
    | { readonly kind: 'date'; readonly minDate?: string; readonly maxDate?: string }
    | { readonly kind: 'select' | 'multiSelect'; readonly choices: readonly FormChoice[] | FormChoiceSource }
    | { readonly kind: 'optIn' }
  );

export interface FormDefinition {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly description?: string;
  readonly fields: readonly FormField[];
}

export type FormAnswer = string | number | boolean | readonly string[];
export type FormAnswers = Readonly<Record<string, FormAnswer>>;
export type FormChoiceLists = Readonly<Record<string, readonly FormChoice[]>>;
export type FormAnswerIssue = { fieldId: string; code: 'required' | 'invalid' | 'choices_unavailable' };

const fieldId = /^[a-z][a-z0-9_]*$/;
const choiceId = /^[A-Za-z0-9_-]+$/;

export function isFormChoiceSource(
  choices: readonly FormChoice[] | FormChoiceSource,
): choices is FormChoiceSource {
  return 'source' in choices;
}

export function validateFormChoices(choices: readonly FormChoice[], name: string): void {
  if (!choices.length) throw new Error(`Provide choices for ${name}.`);
  const ids = new Set<string>();
  for (const choice of choices) {
    if (!choiceId.test(choice.id) || ids.has(choice.id) || !choice.label.trim()) {
      throw new Error(`Choices for ${name} need distinct IDs and nonempty labels.`);
    }
    ids.add(choice.id);
  }
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function formTextLimit(field: Extract<FormField, { kind: 'text' | 'longText' }>): number {
  return field.maxLength ?? (field.kind === 'text' ? 80 : 600);
}

/** Check a definition before compiling it or saving it as a form version. */
export function defineForm<const Definition extends FormDefinition>(definition: Definition): Definition {
  if (
    !choiceId.test(definition.id) ||
    !Number.isSafeInteger(definition.version) ||
    definition.version < 1 ||
    !definition.title.trim() ||
    !definition.fields.length
  ) {
    throw new Error('Provide a form ID, positive version, title and at least one field.');
  }
  const seen = new Map<string, FormField>();
  for (const field of definition.fields) {
    if (!fieldId.test(field.id) || seen.has(field.id) || !field.label.trim()) {
      throw new Error(`Provide a unique lowercase field ID and label for ${field.id}.`);
    }
    if (field.visibleWhen) {
      const parent = seen.get(field.visibleWhen.fieldId);
      const equals = field.visibleWhen.equals;
      const matchesOptIn = parent?.kind === 'optIn' && equals === true;
      const matchesSelection =
        parent?.kind === 'select' &&
        typeof equals === 'string' &&
        choiceId.test(equals) &&
        (isFormChoiceSource(parent.choices) || parent.choices.some((choice) => choice.id === equals));
      if (!matchesOptIn && !matchesSelection) {
        throw new Error(
          `Visibility for ${field.id} must reference a valid choice or opt-in on an earlier field.`,
        );
      }
    }
    if (field.kind === 'select' || field.kind === 'multiSelect') {
      if (isFormChoiceSource(field.choices)) {
        if (!fieldId.test(field.choices.source)) throw new Error(`Invalid choice source for ${field.id}.`);
        validateFormChoices(field.choices.preview, field.id);
      } else {
        validateFormChoices(field.choices, field.id);
      }
    }
    if ((field.kind === 'text' || field.kind === 'longText') && field.maxLength !== undefined) {
      if (!Number.isSafeInteger(field.maxLength) || field.maxLength < 1) {
        throw new Error(`Invalid text limit for ${field.id}.`);
      }
    }
    if (field.kind === 'date') {
      const { minDate, maxDate } = field;
      if (
        (minDate !== undefined && !isDate(minDate)) ||
        (maxDate !== undefined && !isDate(maxDate)) ||
        (minDate !== undefined && maxDate !== undefined && minDate > maxDate)
      ) {
        throw new Error(`Invalid date range for ${field.id}.`);
      }
    }
    seen.set(field.id, field);
  }
  return definition;
}

/** Use only trusted, accepted answers from the earlier fields in the same form version. */
export function isFormFieldVisible(field: FormField, answers: FormAnswers): boolean {
  const condition = field.visibleWhen;
  return (
    !condition ||
    (Object.hasOwn(answers, condition.fieldId) && answers[condition.fieldId] === condition.equals)
  );
}

export function resolveFormChoices(
  field: Extract<FormField, { kind: 'select' | 'multiSelect' }>,
  choiceLists: FormChoiceLists,
): readonly FormChoice[] | undefined {
  const { choices } = field;
  if (!isFormChoiceSource(choices)) return choices;
  return Object.hasOwn(choiceLists, choices.source) ? choiceLists[choices.source] : undefined;
}

function normalizeAnswer(
  field: FormField,
  value: unknown,
  choiceLists: FormChoiceLists,
): FormAnswer | undefined {
  switch (field.kind) {
    case 'text':
    case 'longText': {
      if (typeof value !== 'string') return;
      const cleaned = value.trim();
      if (cleaned.length > formTextLimit(field)) return;
      if (field.kind === 'text' && field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned))
        return;
      if (field.kind === 'text' && field.format === 'phone' && !/^\+?[\d ()-]+$/.test(cleaned)) return;
      if (field.kind === 'text' && field.format === 'phone' && !/\d/.test(cleaned)) return;
      return cleaned;
    }
    case 'number': {
      const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof number === 'number' && Number.isSafeInteger(number) && number >= 0) return number;
      return;
    }
    case 'date':
      if (
        typeof value === 'string' &&
        isDate(value) &&
        (!field.minDate || value >= field.minDate) &&
        (!field.maxDate || value <= field.maxDate)
      )
        return value;
      return;
    case 'optIn':
      if (typeof value === 'boolean' && (!field.required || value)) return value;
      return;
    case 'select':
    case 'multiSelect': {
      const ids = new Set(
        resolveFormChoices(field, choiceLists)
          ?.filter((choice) => choice.enabled !== false)
          .map(({ id }) => id),
      );
      if (field.kind === 'select') return typeof value === 'string' && ids.has(value) ? value : undefined;
      if (
        Array.isArray(value) &&
        value.every((id) => typeof id === 'string' && ids.has(id)) &&
        new Set(value).size === value.length
      )
        return [...value];
      return;
    }
  }
}

/** Shared final validation for WhatsApp completions and voice answers. Hidden or unknown values are discarded. */
export function validateFormAnswers(
  definition: FormDefinition,
  input: Readonly<Record<string, unknown>>,
  choiceLists: FormChoiceLists = {},
): { answers: FormAnswers; issues: readonly FormAnswerIssue[] } {
  const answers: Record<string, FormAnswer> = Object.create(null);
  const issues: FormAnswerIssue[] = [];
  for (const field of definition.fields) {
    if (!isFormFieldVisible(field, answers)) continue;
    const value = Object.hasOwn(input, field.id) ? input[field.id] : undefined;
    const blank =
      value == null ||
      (typeof value === 'string' && !value.trim()) ||
      (Array.isArray(value) && !value.length);
    if (
      (field.kind === 'select' || field.kind === 'multiSelect') &&
      (!blank || field.required) &&
      !resolveFormChoices(field, choiceLists)?.some((choice) => choice.enabled !== false)
    ) {
      issues.push({ fieldId: field.id, code: 'choices_unavailable' });
      continue;
    }
    if (blank || (field.kind === 'optIn' && field.required && value === false)) {
      if (field.required) issues.push({ fieldId: field.id, code: 'required' });
      continue;
    }
    const answer = normalizeAnswer(field, value, choiceLists);
    if (answer === undefined) issues.push({ fieldId: field.id, code: 'invalid' });
    else answers[field.id] = answer;
  }
  return { answers: { ...answers }, issues };
}
