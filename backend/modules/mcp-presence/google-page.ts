import type { Response } from 'express';
import { googleBusinessHome, googlePresencePath } from './google';

const escapeMap: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (match) => escapeMap[match] ?? match);

export function googlePage(res: Response, title: string, inner: string, status = 200) {
  res.status(status).type('html').send(`<!doctype html>
    <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>${escapeHtml(title)} · D10 Lite</title><link rel="stylesheet" href="${googlePresencePath}/owner.css"></head>
    <body><main><h1>${escapeHtml(title)}</h1>${inner}<p><a href="${googleBusinessHome}" rel="noreferrer">Open Google Business Profile</a></p></main></body></html>`);
}

export function browseLink(business: string) {
  return `${googlePresencePath}?business=${encodeURIComponent(business)}`;
}

export function hidden(fields: Record<string, string | undefined>) {
  return Object.entries(fields)
    .flatMap(([name, value]) =>
      value === undefined
        ? []
        : [`<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`],
    )
    .join('');
}

export function form(
  path: string,
  csrf: string,
  label: string,
  fields: Record<string, string | undefined> = {},
) {
  return `<form method="post" action="${googlePresencePath}/${path}">${hidden({ ...fields, csrf })}<button>${escapeHtml(label)}</button></form>`;
}

export const ownerStyles = `
  :root{color-scheme:light;font:1rem/1.55 system-ui,sans-serif;background:#f4f7fb;color:#172236}
  body{margin:0;padding:1.25rem}main{max-width:56rem;margin:1.5rem auto;background:#fff;border-radius:1rem;padding:clamp(1rem,4vw,2.5rem)}
  h1,h2{line-height:1.2}a{color:#184c89}form{display:inline-block;margin:.25rem .5rem .25rem 0}
  button{background:#174777;color:#fff;border:0;border-radius:.5rem;padding:.65rem 1rem;font:inherit;cursor:pointer}
  pre{background:#eef3fa;padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:.5rem}
  table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.45rem;border-bottom:1px solid #dce5ef}
  article{border-bottom:1px solid #dce5ef;padding:.5rem 0}pre,p,td{overflow-wrap:anywhere}
`;

export const ownerSessionScript = `
  document.getElementById('start-session')?.addEventListener('click', async (event) => {
    const control = event.currentTarget;
    const status = document.getElementById('session-status');
    const token = localStorage.getItem('dn_token');
    if (!token) {
      status.textContent = 'Sign in to D10 Lite in this browser, then reopen the owner console.';
      return;
    }
    control.disabled = true;
    try {
      const response = await fetch('${googlePresencePath}/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ path: location.pathname + location.search }),
      });
      if (!response.ok) throw new Error();
      location.reload();
    } catch {
      control.disabled = false;
      status.textContent = 'D10 could not open an owner session for this business. Check your sign-in and try again.';
    }
  });
`;
