/** WhatsApp Flow JSON building blocks. WhatsApp renders these components inside its native Flow client. */
export type FlowValue = string | number | boolean | null | FlowObject | readonly FlowValue[];
export type FlowObject = { readonly [key: string]: FlowValue };

export const FLOW_JSON_VERSION = '7.3';
export const FLOW_DATA_API_VERSION = '4.0';

export type DataReference = `\${data.${string}}`;
export type FormReference = `\${form.${string}}`;
type DynamicBoolean = boolean | DataReference | FormReference;

export type FlowAction =
  | { name: 'navigate'; next: { type: 'screen'; name: string }; payload: FlowObject }
  | { name: 'complete' | 'data_exchange' | 'update_data'; payload: FlowObject }
  | { name: 'open_url'; url: string };

export type FlowComponent = FlowObject & { readonly type: string };
export type FlowChoice = { id: string; title: string; description?: string; enabled?: boolean };
type Choices = readonly FlowChoice[] | DataReference;
type Visibility = { visible?: DynamicBoolean };
type FieldOptions = Visibility & {
  required?: DynamicBoolean;
  enabled?: DynamicBoolean;
  'helper-text'?: string;
};
type SelectOptions = FieldOptions & { 'on-select-action'?: FlowAction; 'on-unselect-action'?: FlowAction };

/** Add an official Meta component whose props are outside these convenience builders. */
export function metaComponent<const Type extends string>(type: Type, props: FlowObject = {}) {
  return { ...props, type } as FlowObject & { readonly type: Type };
}

export const action = {
  navigate: (screen: string, payload: FlowObject = {}): FlowAction => ({
    name: 'navigate',
    next: { type: 'screen', name: screen },
    payload,
  }),
  complete: (payload: FlowObject = {}): FlowAction => ({ name: 'complete', payload }),
  dataExchange: (payload: FlowObject = {}): FlowAction => ({ name: 'data_exchange', payload }),
  updateData: (payload: FlowObject = {}): FlowAction => ({ name: 'update_data', payload }),
  openUrl: (url: string): FlowAction => ({ name: 'open_url', url }),
};

export function data(name: string): DataReference {
  return `\${data.${name}}`;
}

export function field(name: string): FormReference {
  return `\${form.${name}}`;
}

export const ui = {
  heading: (text: string, options?: Visibility) => metaComponent('TextHeading', { ...options, text }),
  subheading: (text: string, options?: Visibility) => metaComponent('TextSubheading', { ...options, text }),
  body: (text: string | readonly string[], options?: Visibility & { markdown?: boolean }) =>
    metaComponent('TextBody', { ...options, text }),
  caption: (text: string | readonly string[], options?: Visibility & { markdown?: boolean }) =>
    metaComponent('TextCaption', { ...options, text }),
  richText: (text: readonly string[]) => metaComponent('RichText', { text }),
  textInput: (
    name: string,
    label: string,
    options?: FieldOptions & {
      'input-type'?: 'text' | 'number' | 'email' | 'password' | 'passcode' | 'phone';
      'min-chars'?: number;
      'max-chars'?: number;
      pattern?: string;
    },
  ) => metaComponent('TextInput', { ...options, name, label }),
  textArea: (name: string, label: string, options?: FieldOptions & { 'max-length'?: number }) =>
    metaComponent('TextArea', { ...options, name, label }),
  dropdown: (name: string, label: string, choices: Choices, options?: SelectOptions) =>
    metaComponent('Dropdown', { ...options, name, label, 'data-source': choices }),
  radioGroup: (name: string, label: string, choices: Choices, options?: SelectOptions) =>
    metaComponent('RadioButtonsGroup', { ...options, name, label, 'data-source': choices }),
  checkboxGroup: (name: string, label: string, choices: Choices, options?: SelectOptions) =>
    metaComponent('CheckboxGroup', { ...options, name, label, 'data-source': choices }),
  chips: (name: string, label: string, choices: Choices, options?: SelectOptions) =>
    metaComponent('ChipsSelector', { ...options, name, label, 'data-source': choices }),
  datePicker: (
    name: string,
    label: string,
    options?: FieldOptions & { 'min-date'?: string; 'max-date'?: string; 'on-select-action'?: FlowAction },
  ) => metaComponent('DatePicker', { ...options, name, label }),
  calendar: (name: string, label: string, options?: FlowObject) =>
    metaComponent('CalendarPicker', { ...options, name, label }),
  optIn: (name: string, label: string, options?: FieldOptions & { 'on-click-action'?: FlowAction }) =>
    metaComponent('OptIn', { ...options, name, label }),
  image: (src: string, alt: string, options?: Visibility & { width?: number; height?: number }) =>
    metaComponent('Image', { ...options, src, 'alt-text': alt }),
  carousel: (images: readonly { src: string; 'alt-text': string }[]) =>
    metaComponent('ImageCarousel', { images }),
  photoPicker: (name: string, label: string, options?: FlowObject) =>
    metaComponent('PhotoPicker', { ...options, name, label }),
  documentPicker: (name: string, label: string, options?: FlowObject) =>
    metaComponent('DocumentPicker', { ...options, name, label }),
  navigationList: (name: string, items: readonly FlowObject[] | DataReference, options?: FlowObject) =>
    metaComponent('NavigationList', { ...options, name, 'list-items': items }),
  link: (text: string, click: FlowAction) =>
    metaComponent('EmbeddedLink', { text, 'on-click-action': click }),
  footer: (label: string, click: FlowAction) => metaComponent('Footer', { label, 'on-click-action': click }),
  form: (name: string, children: readonly FlowComponent[], options?: FlowObject) =>
    metaComponent('Form', { ...options, name, children }),
  when: (condition: string, then: readonly FlowComponent[], otherwise?: readonly FlowComponent[]) =>
    metaComponent('If', { condition, then, ...(otherwise ? { else: otherwise } : {}) }),
  switch: (value: string, cases: Readonly<Record<string, readonly FlowComponent[]>>) =>
    metaComponent('Switch', { value, cases }),
};

export interface FlowScreen {
  id: string;
  title?: string;
  terminal?: boolean;
  success?: boolean;
  refresh_on_back?: boolean;
  data?: FlowObject;
  layout: { type: 'SingleColumnLayout'; children: readonly FlowComponent[] };
}

export interface FlowJson {
  version: string;
  screens: readonly FlowScreen[];
  data_api_version?: '3.0' | '4.0';
  routing_model?: Readonly<Record<string, readonly string[]>>;
}

export function screen(
  id: string,
  children: readonly FlowComponent[],
  options: Omit<FlowScreen, 'id' | 'layout'> = {},
): FlowScreen {
  return { ...options, id, layout: { type: 'SingleColumnLayout', children } };
}

export function flow(
  screens: readonly FlowScreen[],
  options?: {
    version?: string;
    endpoint?: { routing: Readonly<Record<string, readonly string[]>>; version?: '3.0' | '4.0' };
  },
): FlowJson {
  const ids = new Set(screens.map(({ id }) => id));
  if (
    !screens.length ||
    ids.size !== screens.length ||
    screens.some(({ id }) => !id.trim() || id === 'SUCCESS')
  ) {
    throw new Error('Provide at least one uniquely named screen. SUCCESS is reserved.');
  }
  if (!screens.some(({ terminal }) => terminal)) throw new Error('Mark at least one screen as terminal.');
  for (const [from, targets] of Object.entries(options?.endpoint?.routing ?? {})) {
    if (!ids.has(from) || targets.some((target) => !ids.has(target))) {
      throw new Error('Endpoint routing must reference an existing screen.');
    }
  }
  return {
    version: options?.version ?? FLOW_JSON_VERSION,
    screens,
    ...(options?.endpoint && {
      data_api_version: options.endpoint.version ?? FLOW_DATA_API_VERSION,
      routing_model: options.endpoint.routing,
    }),
  };
}
