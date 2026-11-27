/**
 * YAML frontmatter for Obsidian properties (https://obsidian.md/help/properties).
 * Emitting is hand-rolled so the output is deterministic and every value has the right Obsidian type:
 * text is always double-quoted (so phone numbers never turn into numbers), numbers are bare, dates are bare
 * YYYY-MM-DD, lists are block lists, empty values are left blank. Parsing uses Bun's YAML parser.
 */

/** A Date property: rendered bare as YYYY-MM-DD. */
export class DateValue {
  constructor(readonly value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Invalid date property: ${value}`);
  }
}

export type PropertyValue = string | number | boolean | DateValue | string[] | null;
export type Properties = Array<[key: string, value: PropertyValue]>;

const quote = (text: string) => JSON.stringify(text.replace(/[\r\n]+/g, ' ').trim());

export function emitFrontmatter(properties: Properties): string {
  const lines = ['---'];
  for (const [key, value] of properties) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new Error(`Invalid property name: ${key}`);
    if (value === null || value === '') lines.push(`${key}:`);
    else if (value instanceof DateValue) lines.push(`${key}: ${value.value}`);
    else if (typeof value === 'number') lines.push(Number.isFinite(value) ? `${key}: ${value}` : `${key}:`);
    else if (typeof value === 'boolean') lines.push(`${key}: ${value}`);
    else if (Array.isArray(value)) {
      if (!value.length) lines.push(`${key}: []`);
      else lines.push(`${key}:`, ...value.map((item) => `  - ${quote(item)}`));
    } else lines.push(`${key}: ${quote(value)}`);
  }
  lines.push('---');
  return lines.join('\n');
}

/** Split a note into its parsed frontmatter and body. Invalid YAML yields `{}`. */
export function parseNote(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) return { frontmatter: {}, body: markdown };
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = Bun.YAML.parse(match[1]!) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      frontmatter = parsed as Record<string, unknown>;
  } catch {
    frontmatter = {};
  }
  return { frontmatter, body: markdown.slice(match[0].length) };
}

export const toDate = (value: Date | string) =>
  new DateValue((typeof value === 'string' ? new Date(value) : value).toISOString().slice(0, 10));
