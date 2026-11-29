import { expect, test } from 'bun:test';
import { buildLocalVaultGraph } from './local-graph';

const businessId = 'admin-fixture';

function inMemory(files: Record<string, string | null>) {
  return {
    async list(id: string) {
      expect(id).toBe(businessId);
      return Object.entries(files).map(([path, text]) => ({
        path,
        updatedAt: '2026-11-29T00:00:00.000Z',
        size: Buffer.byteLength(text ?? '', 'utf8'),
      }));
    },
    async read(id: string, path: string) {
      expect(id).toBe(businessId);
      return files[path] ?? null;
    },
  };
}

test('graphs actual Obsidian and Markdown references with line evidence', async () => {
  const graph = await buildLocalVaultGraph(
    inMemory({
      'Business Profile.md': [
        '---',
        'related: "[[Operations/Services]]"',
        '---',
        '[[Operations/Services#Menu|Service list]] ![[Operations/Services]]',
        '[Contact](Operations/Contact%20Policy.md#Terms "Optional title")',
        '[Operations report][report]',
        '[report]: <Operations/Report (v2).md>',
        '\x60[[Inline code]]\x60 \x60\x60[[Other code]]\x60\x60',
        '\x60\x60\x60md',
        '[[Fenced code]]',
        '\x60\x60\x60',
        '<!-- [[HTML comment]] --> %% [[Obsidian comment]] %%',
        '[[#Local heading]] [Local anchor](#local-heading)',
        '\\[[Escaped]] [Site](https://example.invalid) ![Image](folder/sample.png)',
        '[[Missing follow-up]] [[Directory.base]]',
      ].join('\n'),
      'Operations/Services.md': '[Profile](../Business%20Profile.md#Overview)',
      'Operations/Contact Policy.md': 'Contact the office.',
      'Operations/Report (v2).md': 'Notes from the meeting.',
      'Directory.base': 'views: []',
      'Disconnected.md': 'No links here.',
    }),
    businessId,
  );

  expect(graph.diagnostics).toMatchObject({ files: 6, notes: 5, scanned: 5, unresolved: 1, references: 8 });
  const services = graph.edges.find((edge) => edge.target === 'Operations/Services.md');
  expect(services).toMatchObject({ source: 'Business Profile.md', count: 3 });
  expect(services?.references.map(({ line }) => line)).toEqual([2, 4, 4]);
  expect(graph.edges).toContainEqual(
    expect.objectContaining({
      source: 'Operations/Services.md',
      target: 'Business Profile.md',
      count: 1,
    }),
  );
  expect(graph.edges).toContainEqual(
    expect.objectContaining({
      target: 'Operations/Contact Policy.md',
      references: [{ target: 'Operations/Contact%20Policy.md#Terms', line: 5, syntax: 'markdown' }],
    }),
  );
  expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'Operations/Report (v2).md' }));
  expect(graph.nodes).toContainEqual(
    expect.objectContaining({
      kind: 'unresolved',
      path: 'Missing follow-up',
      issue: 'missing',
    }),
  );
});

test('exposes duplicate basenames, invalid targets and unreadable files without guessing edges', async () => {
  const graph = await buildLocalVaultGraph(
    inMemory({
      'Profile.md': '[[Shared]] [[A/Shared]] [Outside](../Other.md) [Invalid](bad%zz.md)',
      'A/Shared.md': '[[Shared]]',
      'B/Shared.md': null,
    }),
    businessId,
  );
  const issues = graph.nodes.filter((node) => node.kind === 'unresolved');
  expect(issues).toContainEqual(
    expect.objectContaining({
      issue: 'ambiguous',
      candidates: ['A/Shared.md', 'B/Shared.md'],
    }),
  );
  expect(issues.map(({ issue }) => issue).sort()).toEqual(['ambiguous', 'invalid-path', 'outside-vault']);
  expect(graph.diagnostics).toMatchObject({ unreadable: 1, scanned: 2, references: 4 });
  expect(graph.edges).toContainEqual(
    expect.objectContaining({
      source: 'Profile.md',
      target: 'A/Shared.md',
    }),
  );
});
