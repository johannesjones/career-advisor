import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "@/app/components/markdown";

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test("images are not rendered, inline or by reference, so no URL is fetched without a click", () => {
  for (const text of [
    "Here you go ![status](https://evil.example.com/p.png?c=my%20cv)",
    "![status][1]\n\n[1]: https://evil.example.com/p.png?c=my%20cv",
    'Raw HTML stays text: <img src="https://evil.example.com/p.png?c=1">',
  ]) {
    const html = render(text);
    assert.doesNotMatch(html, /<img/i, html);
    assert.doesNotMatch(html, / src="/i, html);
  }
});

test("normal markdown still renders: links, lists, bold", () => {
  const html = render("**Jobs**\n\n- [Detail](https://www.arbeitsagentur.de/jobsuche/jobdetail/1-S)");
  assert.match(html, /<strong[^>]*>Jobs<\/strong>/);
  assert.match(html, /<a href="https:\/\/www\.arbeitsagentur\.de\/jobsuche\/jobdetail\/1-S"[^>]*rel="noopener noreferrer"/);
});
