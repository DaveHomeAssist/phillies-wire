// Hot Stove splash: guards the Dec 15 2026 Lighthouse fixes (main landmark, meta description, AA text contrast).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../hot-stove/index.html", import.meta.url), "utf8");

function luminance(hex) {
  const [r, g, b] = hex.replace("#", "").match(/../g).map((pair) => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const token = (name) => html.match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`))?.[1];

test("hot stove page has exactly one main landmark", () => {
  assert.equal((html.match(/<main\b/g) ?? []).length, 1);
  assert.equal((html.match(/<\/main>/g) ?? []).length, 1);
});

test("hot stove page has a non-empty meta description", () => {
  const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1] ?? "";
  assert.ok(description.length >= 50 && description.length <= 160, `description length ${description.length}`);
});

test("red text on cream clears WCAG AA for normal text", () => {
  const cream = token("cream");
  const redText = token("red-text");
  assert.ok(cream && redText, "cream and red-text tokens must exist");
  assert.ok(ratio(redText, cream) >= 4.5, `red-text contrast ${ratio(redText, cream).toFixed(2)}`);
  assert.doesNotMatch(html, /^\s*color:\s*var\(--red\);/m, "text colour must use --red-text, not the brand --red");
});
