import { Fragment, createElement, useMemo, type ReactNode } from 'react';
import { marked, type MarkedToken, type Token } from 'marked';

/**
 * Read-only Markdown (GFM via Marked), rendered as React elements only, never raw HTML.
 * Ported from D10 frontend/src/components/assistant/AssistantMarkdown.tsx; HTML comments are dropped.
 */
function safeLink(href: string): string | undefined {
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function renderTokens(tokens: readonly Token[], prefix = 'md'): ReactNode[] {
  return tokens.map((value, index) => {
    // This lexer has no custom extensions; all tokens use Marked's built-in grammar.
    const token = value as MarkedToken;
    const key = `${prefix}-${index}`;
    const children = 'tokens' in token && token.tokens ? renderTokens(token.tokens, key) : null;
    switch (token.type) {
      case 'space':
      case 'def':
        return null;
      case 'heading':
        return createElement(
          `h${token.depth}`,
          {
            key,
            className: `font-semibold ${token.depth <= 2 ? 'text-lg' : 'text-base'}`,
          },
          children,
        );
      case 'paragraph':
        return (
          <p key={key} className="whitespace-pre-wrap">
            {children}
          </p>
        );
      case 'strong':
        return (
          <strong key={key} className="font-semibold">
            {children}
          </strong>
        );
      case 'em':
        return <em key={key}>{children}</em>;
      case 'del':
        return <del key={key}>{children}</del>;
      case 'br':
        return <br key={key} />;
      case 'hr':
        return <hr key={key} className="border-border" />;
      case 'blockquote':
        return (
          <blockquote key={key} className="space-y-3 border-l-2 border-border pl-3 text-muted-foreground">
            {children}
          </blockquote>
        );
      case 'code':
        return (
          <pre key={key} className="max-w-full overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs">
            <code>{token.text}</code>
          </pre>
        );
      case 'codespan':
        return (
          <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">
            {token.text}
          </code>
        );
      case 'list': {
        const items = token.items.map((item, itemIndex) => (
          <li key={`${key}-${itemIndex}`} className="space-y-1">
            {item.task ? (
              <input
                type="checkbox"
                checked={Boolean(item.checked)}
                disabled
                aria-label={item.checked ? 'Completed' : 'Not completed'}
                className="mr-2 align-middle"
              />
            ) : null}
            {renderTokens(item.tokens, `${key}-${itemIndex}`)}
          </li>
        ));
        return token.ordered ? (
          <ol
            key={key}
            start={typeof token.start === 'number' ? token.start : undefined}
            className="list-decimal space-y-1 pl-5 marker:text-muted-foreground"
          >
            {items}
          </ol>
        ) : (
          <ul key={key} className="list-disc space-y-1 pl-5 marker:text-muted-foreground">
            {items}
          </ul>
        );
      }
      case 'table':
        return (
          <div
            key={key}
            role="region"
            aria-label="Scrollable table"
            tabIndex={0}
            className="max-w-full overflow-x-auto rounded-lg border border-border"
          >
            <table className="w-full border-collapse text-left text-sm">
              <thead className="bg-muted">
                <tr>
                  {token.header.map((cell, column) => (
                    <th
                      key={column}
                      scope="col"
                      style={{ textAlign: cell.align ?? undefined }}
                      className="min-w-32 border-b border-border px-3 py-2 font-semibold"
                    >
                      {renderTokens(cell.tokens, `${key}-head-${column}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {token.rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="border-b border-border last:border-0">
                    {row.map((cell, column) => (
                      <td
                        key={column}
                        style={{ textAlign: cell.align ?? undefined }}
                        className="min-w-32 px-3 py-2 align-top"
                      >
                        {renderTokens(cell.tokens, `${key}-${rowIndex}-${column}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'link': {
        const href = safeLink(token.href);
        return href ? (
          <a
            key={key}
            href={href}
            title={token.title ?? undefined}
            className="text-primary underline underline-offset-2"
            target={href.startsWith('/') ? undefined : '_blank'}
            rel="noopener noreferrer"
          >
            {children}
          </a>
        ) : (
          <Fragment key={key}>{children}</Fragment>
        );
      }
      // Like native, images remain labels and HTML stays literal reply text.
      case 'image':
        return (
          <span key={key} className="text-muted-foreground">
            {token.text || token.title || '[Image]'}
          </span>
        );
      case 'html':
        return /^\s*<!--[\s\S]*-->\s*$/.test(token.text) ? null : <Fragment key={key}>{token.text}</Fragment>;
      case 'escape':
        return <Fragment key={key}>{token.text}</Fragment>;
      case 'text':
        return <Fragment key={key}>{children ?? token.text}</Fragment>;
      default:
        return <Fragment key={key}>{token.raw}</Fragment>;
    }
  });
}

export default function Markdown({ text }: { text: string }) {
  const tokens = useMemo(() => marked.lexer(text, { gfm: true }), [text]);
  return (
    <div className="min-w-0 space-y-3 text-sm leading-relaxed [overflow-wrap:anywhere]">
      {renderTokens(tokens)}
    </div>
  );
}
