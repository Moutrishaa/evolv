// The HTML the supervisor itself returns. Plain template strings: no template engine.

/** @param {string} s */
export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Adds a loud, escaped banner to the console page. Used only when a banner is configured. @param {string} html @param {string} text */
export const withBanner = (html, text) =>
  html.replace('<title>', '<title>[DEMO] ').replace('<body>', `<body>
  <div class="demo-banner" role="alert"><strong>DEMO MODE</strong> ${escapeHtml(text)}</div>`);

/** Shown when the sandboxed app is not answering. */
export const appDownPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>App unavailable</title>
<style>body{font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem}</style></head>
<body><h1>The app isn't responding</h1>
<p>It may be starting up, restarting, or broken by a recent change.</p>
<p><a href="/_evolv">Open the recovery console</a></p></body></html>`;
