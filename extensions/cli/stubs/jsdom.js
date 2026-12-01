// The CLI's "jsdom". The only core code the CLI bundle reaches that imports
// jsdom is the Fetch tool's page reading (URLContextProvider with Readability,
// and fetchFavicon), which needs a parsed document and nothing else. build.mjs
// aliases "jsdom" to this file, so the bundle gets linkedom, a small DOM with
// no CSS engine, no resource loading and no script execution, instead of
// jsdom and its dependencies (about 5.7 MB). The VS Code extension keeps jsdom.
import { parseHTML } from "linkedom";

// What the HTML parser puts in <head> when a page leaves the tag out
const HEAD_ELEMENTS = new Set([
  "BASE",
  "LINK",
  "META",
  "NOSCRIPT",
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "TITLE",
]);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * linkedom keeps the tree as written, while a browser's HTML parser (and
 * jsdom) always builds <html>, <head> and <body>. Readability needs them, and
 * minified pages often leave the tags out. This adds the missing ones and
 * moves the content in: head elements before the first other content into
 * <head>, the rest into <body>.
 */
function addImpliedElements(document) {
  const root = document.documentElement;
  const children = [...root.children];
  let head = children.find((node) => node.tagName === "HEAD");
  let body = children.find((node) => node.tagName === "BODY");
  if (!head) {
    head = document.createElement("head");
    root.insertBefore(head, root.firstChild);
  }
  if (!body) {
    body = document.createElement("body");
    root.appendChild(body);
  }
  let inBody = false;
  const beforeBody = [];
  for (const node of [...root.childNodes]) {
    if (node === head) continue;
    if (node === body) {
      inBody = true;
      continue;
    }
    const blank = node.nodeType === TEXT_NODE && !node.textContent.trim();
    const headElement =
      node.nodeType === ELEMENT_NODE && HEAD_ELEMENTS.has(node.tagName);
    if (blank) {
      continue;
    }
    if (headElement && !inBody && beforeBody.length === 0) {
      head.appendChild(node);
    } else if (inBody) {
      body.appendChild(node);
    } else {
      beforeBody.push(node);
    }
  }
  for (const node of beforeBody.reverse()) {
    body.insertBefore(node, body.firstChild);
  }
}

export class JSDOM {
  constructor(html = "") {
    let window = parseHTML(html);
    // A fragment, or a page without <html>, parses with another root
    if (window.document.documentElement?.tagName !== "HTML") {
      const content = html.replace(/^\s*<!doctype[^>]*>/i, "");
      window = parseHTML(`<!doctype html><html>${content}</html>`);
    }
    addImpliedElements(window.document);
    this.window = window;
  }
}
