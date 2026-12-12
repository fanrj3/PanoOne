#!/usr/bin/env node
// Renders every tracked Markdown file to self-contained HTML under docs/offline/,
// so the design, guides and findings can be read without network or a Markdown viewer.
//
//   node scripts/docs/build-offline-docs.mjs
//
// Output mirrors the repository paths (docs/offline/<path>.html) with an index.html.
// Links between Markdown files point at their HTML pages; links to other repository
// files point back at the files themselves. Nothing is loaded from the network.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

const root = fileURLToPath(new URL("../..", import.meta.url));
const outRoot = join(root, "docs", "offline");
const OUT = "docs/offline";

const files = execFileSync("git", ["-c", "safe.directory=*", "ls-files", "--cached", "--others", "--exclude-standard", "*.md"], { cwd: root, encoding: "utf8" })
  .split("\n").map((line) => line.trim()).filter((file) => file && !file.startsWith(`${OUT}/`)).sort();

const escape = (text) => text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
const plain = (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
// GitHub's heading anchors: lowercase, drop punctuation, spaces become hyphens.
const slug = (text) => plain(text).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
const htmlPath = (file) => `${OUT}/${file.replace(/\.md$/i, ".html")}`;

const style = `
:root{--bg:#fff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--code:#f6f8fa;--link:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--code:#151b23;--link:#4493f8}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:980px;margin:0 auto;padding:24px 16px 64px}
nav.crumb{font-size:14px;color:var(--muted);margin-bottom:16px;word-break:break-all}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
h1,h2{border-bottom:1px solid var(--line);padding-bottom:.3em}h1,h2,h3,h4{line-height:1.25;margin:1.5em 0 .6em}
code{font:85% ui-monospace,Consolas,monospace;background:var(--code);padding:.2em .4em;border-radius:6px}
pre{background:var(--code);padding:16px;border-radius:6px;overflow:auto}pre code{padding:0;background:none}
table{border-collapse:collapse;display:block;overflow:auto;max-width:100%}th,td{border:1px solid var(--line);padding:6px 13px;vertical-align:top}
blockquote{margin:0;padding:0 1em;color:var(--muted);border-left:4px solid var(--line)}img{max-width:100%}
hr{border:0;border-top:1px solid var(--line)}ul.index{padding-left:1.2em}ul.index li{margin:2px 0}`;

function page(title, crumb, body) {
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escape(title)}</title><style>${style}</style></head><body><main>${crumb}${body}</main></body></html>\n`;
}

function render(file) {
  const source = readFileSync(join(root, file), "utf8");
  let html = micromark(source, { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] });
  const seen = new Map();
  html = html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_, level, inner) => {
    const base = slug(inner);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return `<h${level} id="${count ? `${base}-${count}` : base}">${inner}</h${level}>`;
  });
  const from = posix.dirname(htmlPath(file));
  html = html.replace(/(href|src)="([^"]*)"/g, (whole, attr, url) => {
    if (!url || /^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(url)) return whole;
    const [path, hash = ""] = url.split(/(?=#)/);
    const target = posix.normalize(posix.join(posix.dirname(file), decodeURI(path)));
    const mapped = /\.md$/i.test(target) && files.includes(target) ? htmlPath(target) : target;
    return `${attr}="${encodeURI(posix.relative(from, mapped) || posix.basename(mapped))}${hash}"`;
  });
  const title = plain((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) ?? [, file])[1]);
  const up = posix.relative(from, `${OUT}/index.html`);
  const original = posix.relative(from, file);
  const crumb = `<nav class="crumb"><a href="${up}">Offline docs</a> · ${escape(file)} · <a href="${encodeURI(original)}">source</a></nav>`;
  return { title, html: page(title, crumb, html) };
}

rmSync(outRoot, { recursive: true, force: true });
const titles = new Map();
for (const file of files) {
  const { title, html } = render(file);
  titles.set(file, title);
  const target = join(root, htmlPath(file));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, html);
}

const first = ["docs/architecture/all-in-plugin.md", "docs/architecture/all-in-plugin-code-map.md",
  "docs/architecture/all-in-plugin-dev-notes.md", "docs/plugins/findings.md", "plugins/README.md", "baselines/goldens/README.md", "README.md"]
  .filter((file) => files.includes(file));
const link = (file) => `<li><a href="${encodeURI(htmlPath(file).slice(OUT.length + 1))}">${escape(titles.get(file))}</a> <code>${escape(file)}</code></li>`;
const groups = new Map();
for (const file of files) {
  const group = file.includes("/") ? file.split("/").slice(0, file.startsWith("docs/") ? 2 : 1).join("/") : "(root)";
  groups.set(group, [...(groups.get(group) ?? []), file]);
}
let body = `<h1>PanoOne offline docs</h1><p>${files.length} Markdown files rendered by <code>scripts/docs/build-offline-docs.mjs</code>` +
  ` from commit <code>${execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim()}</code>.` +
  ` Run it again after changing a document.</p><h2>Start here</h2><ul class="index">${first.map(link).join("")}</ul>`;
for (const [group, list] of groups) body += `<h2>${escape(group)}</h2><ul class="index">${list.map(link).join("")}</ul>`;
writeFileSync(join(outRoot, "index.html"), page("PanoOne offline docs", "", body));
console.log(`rendered ${files.length} files into ${relative(root, outRoot)}`);
