import path from 'node:path';
import type { KnowledgeStore, NoteEntry } from './storage';

const maxGraphFiles = 160;
const maxNoteBytes = 128 * 1_024;
const maxReadBytes = 4 * 1_024 * 1_024;
const maxReferences = 1_600;
const maxReferencesPerEdge = 12;

type FileState = 'scanned' | 'partially-scanned' | 'not-scanned' | 'unreadable';
type Issue = 'missing' | 'ambiguous' | 'outside-vault' | 'invalid-path';
interface Reference {
  target: string;
  line: number;
  syntax: 'wiki' | 'markdown';
}
interface FileNode extends NoteEntry {
  id: string;
  kind: 'note' | 'base';
  state: FileState;
}
interface UnresolvedNode {
  id: string;
  kind: 'unresolved';
  path: string;
  issue: Issue;
  candidates: string[];
}
interface Edge {
  source: string;
  target: string;
  count: number;
  references: Reference[];
}

const inlineLink =
  /(?<!\\)!?\[((?:\\.|[^\]\\\r\n])+)\]\(\s*(?:<([^>\r\n]+)>|((?:\\[()]|[^\s()\\]|\([^()\r\n]+\))+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;
const referenceDefinition = /^\s{0,3}\[([^\]\r\n]+)\]:\s*(?:<([^>\r\n]+)>|(\S+))/;
const wikiLink = /(?<!\\)!?\[\[([^\]\r\n]+)\]\]/g;
const referenceLink = /(?<!\\)!?\[([^\]\r\n]+)\](?:\[([^\]\r\n]*)\])?/g;
const codeSpan = /(?<!\x60)(\x60+)(?!\x60)[^\r\n]*?(?<!\x60)\1(?!\x60)/g;
const fileExtension = /\.(?:md|base)$/i;
const key = (value: string) => value.normalize('NFC').toLowerCase();
const referenceKey = (value: string) => key(value.trim().replace(/\s+/g, ' '));
const blank = (value: string) => value.replace(/[^\r\n]/g, ' ');

function extractReferences(markdown: string): Reference[] {
  const lines = markdown.replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/g, blank).split(/\r?\n/);
  let fence: string | undefined;
  const definitions = new Map<string, string>();
  const visible = lines.map((line) => {
    const marker = line.match(/^\s{0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      return '';
    }
    if (marker) {
      fence = marker[1];
      return '';
    }
    const definition = line.match(referenceDefinition);
    if (definition) {
      const name = referenceKey(definition[1]!);
      if (!definitions.has(name)) definitions.set(name, (definition[2] ?? definition[3])!);
      return '';
    }
    return line.replace(codeSpan, blank);
  });

  const references: Reference[] = [];
  for (const [index, line] of visible.entries()) {
    const add = (target: string, syntax: Reference['syntax']) => {
      if (target.length <= 400) references.push({ target, line: index + 1, syntax });
    };
    const withoutWiki = line.replace(wikiLink, (whole, target: string) => {
      add(target.split('|', 1)[0]!.trim(), 'wiki');
      return blank(whole);
    });
    const withoutInline = withoutWiki.replace(
      inlineLink,
      (whole, _label: string, angle?: string, bare?: string) => {
        add((angle ?? bare)!, 'markdown');
        return blank(whole);
      },
    );
    for (const match of withoutInline.matchAll(referenceLink)) {
      const target = definitions.get(referenceKey(match[2] || match[1]!));
      if (target) add(target, 'markdown');
    }
  }
  return references;
}

function catalogFor(entries: NoteEntry[]) {
  const suffixes = new Map<string, Set<string>>();
  const exact = new Map<string, Set<string>>();
  function add(index: Map<string, Set<string>>, name: string, value: string) {
    const normalized = key(name);
    const matches = index.get(normalized);
    if (matches) matches.add(value);
    else index.set(normalized, new Set([value]));
  }
  for (const entry of entries) {
    const parts = entry.path.split('/');
    for (let offset = 0; offset < parts.length; offset++) {
      const name = parts.slice(offset).join('/');
      add(suffixes, name, entry.path);
      if (/\.md$/i.test(name)) add(suffixes, name.slice(0, -3), entry.path);
      if (offset === 0) {
        add(exact, name, entry.path);
        if (/\.md$/i.test(name)) add(exact, name.slice(0, -3), entry.path);
      }
    }
  }
  return { exact, suffixes };
}

type Resolution = { path: string } | { issue: Issue; target: string; candidates: string[] };

function resolveReference(
  source: string,
  reference: Reference,
  catalog: ReturnType<typeof catalogFor>,
): Resolution | null {
  const raw = reference.target.split('#', 1)[0]!.trim();
  if (!raw || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw)) return null;
  let target: string;
  try {
    target = decodeURIComponent(raw).replace(/\\([()])/g, '$1');
  } catch {
    return { issue: 'invalid-path', target: raw, candidates: [] };
  }
  if (/[\p{Cc}\\]/u.test(target) || target.startsWith('//'))
    return { issue: 'invalid-path', target: raw, candidates: [] };
  const root = target.startsWith('/');
  const relative = /^\.{1,2}\//.test(target);
  const localPath = path.posix.normalize(path.posix.join(path.posix.dirname(source), target));
  const rootPath = path.posix.normalize(target.replace(/^\//, ''));
  const normalized = root || !relative ? rootPath : localPath;
  if (normalized === '..' || normalized.startsWith('../'))
    return { issue: 'outside-vault', target: normalized, candidates: [] };
  const getExact = (name: string) => catalog.exact.get(key(name));
  let matches: Set<string> | undefined;
  if (relative || root) matches = getExact(normalized);
  else {
    const preferLocal = reference.syntax === 'markdown' || !target.includes('/');
    matches = preferLocal
      ? (getExact(localPath) ?? getExact(rootPath))
      : (getExact(rootPath) ?? getExact(localPath));
    if (!matches) matches = catalog.suffixes.get(key(rootPath));
  }
  if (matches?.size === 1) return { path: [...matches][0]! };
  if (matches) return { issue: 'ambiguous', target: normalized, candidates: [...matches].sort() };
  if (path.posix.extname(target) && !fileExtension.test(target)) return null;
  return { issue: 'missing', target: normalized, candidates: [] };
}

function nodeFor(entry: NoteEntry): FileNode {
  return {
    ...entry,
    id: entry.path,
    kind: /\.base$/i.test(entry.path) ? 'base' : 'note',
    state: 'not-scanned',
  };
}

export async function buildLocalVaultGraph(store: Pick<KnowledgeStore, 'list' | 'read'>, businessId: string) {
  const entries = (await store.list(businessId)).filter((entry) => fileExtension.test(entry.path));
  const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));
  const catalog = catalogFor(entries);
  const nodes = new Map<string, FileNode | UnresolvedNode>();
  const edges = new Map<string, Edge>();
  const indexed = entries.slice(0, maxGraphFiles).map(nodeFor);
  let scanned = 0;
  let unreadable = 0;
  let remainingBytes = maxReadBytes;
  let inspectedReferences = 0;
  let reachedReferenceLimit = false;
  for (const node of indexed) nodes.set(node.id, node);
  for (const node of indexed) {
    if (
      node.kind !== 'note' ||
      node.size > maxNoteBytes ||
      node.size > remainingBytes ||
      reachedReferenceLimit
    )
      continue;
    let source: string | null;
    try {
      source = await store.read(businessId, node.path);
    } catch {
      source = null;
    }
    if (source === null) {
      node.state = 'unreadable';
      unreadable++;
      continue;
    }
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > maxNoteBytes || bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    scanned++;
    node.state = 'scanned';
    for (const reference of extractReferences(source)) {
      if (inspectedReferences >= maxReferences) {
        reachedReferenceLimit = true;
        node.state = 'partially-scanned';
        scanned--;
        break;
      }
      inspectedReferences++;
      const result = resolveReference(node.path, reference, catalog);
      if (!result) continue;
      let target: string;
      if ('path' in result) {
        target = result.path;
        if (target === node.id) continue;
        if (!nodes.has(target)) nodes.set(target, nodeFor(entriesByPath.get(target)!));
      } else {
        target = ':' + result.issue + ':' + key(result.target);
        if (!nodes.has(target)) {
          nodes.set(target, {
            id: target,
            kind: 'unresolved',
            path: result.target,
            issue: result.issue,
            candidates: result.candidates,
          });
        }
      }
      const edgeId = node.id + '\0' + target;
      const edge = edges.get(edgeId) ?? { source: node.id, target, count: 0, references: [] };
      edge.count++;
      if (edge.references.length < maxReferencesPerEdge) edge.references.push(reference);
      edges.set(edgeId, edge);
    }
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    diagnostics: {
      files: entries.length,
      notes: entries.filter((entry) => /\.md$/i.test(entry.path)).length,
      scanned,
      unreadable,
      unresolved: [...nodes.values()].filter((node) => node.kind === 'unresolved').length,
      references: [...edges.values()].reduce((sum, edge) => sum + edge.count, 0),
      reachedReferenceLimit,
    },
  };
}
