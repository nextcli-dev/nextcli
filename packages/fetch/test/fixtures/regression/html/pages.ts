/**
 * The pages the HTML extraction regression runs through the @url context
 * provider (core/test/regression/htmlExtraction.vitest.ts, real jsdom). The
 * CLI runs the same pages through its jsdom stub
 * (extensions/cli/stubs/jsdom.js) against the same golden output.
 */
const page = (body: string, head = "<title>Fixture page</title>") =>
  `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

const docsBody = `
  <nav><a href="/docs/">Home</a> <a href="/docs/start">Start</a></nav>
  <main>
    <h1>Indexing guide</h1>
    <p>nextcli builds a local index of your code so retrieval stays fast.</p>
    <h2>Embeddings</h2>
    <p>Each chunk is embedded once and cached by its content hash.</p>
    <pre><code class="language-ts">const index = await LanceDbIndex.create(provider, readFile);</code></pre>
    <h2>Docs sites</h2>
    <p>Docs are crawled, split by <strong>h2</strong> sections and embedded.</p>
    <ul><li>Cheerio for static pages</li><li>Chromium for apps that need JavaScript</li></ul>
    <h2>Limits</h2>
    <table><tr><th>Setting</th><th>Default</th></tr><tr><td>maxChunkSize</td><td>512</td></tr></table>
  </main>
  <footer>© nextcli</footer>
  <script>window.analytics = true;</script>
  <style>body { color: red }</style>`;

/** Bytes in a legacy encoding, decoded the way `response.text()` does: as UTF-8. */
const asFetchText = (bytes: number[]) =>
  new TextDecoder("utf-8").decode(new Uint8Array(bytes));

// "Привет, мир" in windows-1251, and "café" in ISO-8859-1.
const CP1251_BYTES = [
  0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x2c, 0x20, 0xec, 0xe8, 0xf0,
];
const LATIN1_BYTES = [0x63, 0x61, 0x66, 0xe9];

export const PAGES: Record<string, string> = {
  "docs page with h2 sections": page(docsBody),
  "article without h2": page(`
    <article><h1>Release notes</h1>
    <p>This release replaces the vector store and keeps existing indexes readable.</p>
    <p>Existing users do not need to re-embed anything; the migration copies rows.</p>
    <p>See the changelog for the full list of fixes and the upgrade notes.</p></article>`),
  "entities and whitespace": page(`
    <article><h2>Entities</h2><p>Tom&nbsp;&amp;&nbsp;Jerry &lt;b&gt; &quot;quoted&quot; &#x1F642; &copy;</p>
    <p>   lots    of
    whitespace   </p></article>`),
  "unicode text": page(`
    <article><h2>Unicode</h2><p>Ünïcödé — 日本語のテキスト — עברית — emoji 🙂</p>
    <p>Second paragraph so readability keeps the article together.</p></article>`),
  "windows-1251 page read as UTF-8": page(
    `<article><h2>Legacy</h2><p>${asFetchText(CP1251_BYTES)}</p><p>Recorded as today's behavior: response.text() always decodes UTF-8.</p></article>`,
    `<meta http-equiv="Content-Type" content="text/html; charset=windows-1251"><title>cp1251</title>`,
  ),
  "latin-1 page read as UTF-8": page(
    `<article><h2>Latin</h2><p>${asFetchText(LATIN1_BYTES)}</p><p>Recorded as today's behavior for ISO-8859-1 pages.</p></article>`,
    `<title>latin1</title>`,
  ),
  "malformed html": `<html><head><title>Broken</title><body><article><h2>Unclosed<p>paragraph one<p>paragraph two <b>bold <i>both</b> italic?</i><div>stray</article>`,
  "nested markup and code": page(`
    <article><h2>Code</h2>
    <p>Call <code>retrieve()</code> with <em>care</em> and <a href="https://x.dev/api">the API</a>.</p>
    <pre><code>line 1
  indented line 2
line 3 &lt;tag&gt;</code></pre>
    <blockquote>Quoted <strong>text</strong>.</blockquote></article>`),
};
