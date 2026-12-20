// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { renderControlCenterPage } from "../src/controlCenterPage.mjs";

test("Control Center is self-contained, builds nodes without injected HTML, and its script parses", () => {
  const html = renderControlCenterPage();
  assert.match(html, /<title>Weft \| Control Center<\/title>/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="192x192" href="\/favicon.png">/);
  for (const name of ["control", "sessions", "access", "pairing", "settings", "diagnostics"]) {
    assert.match(html, new RegExp(`id="panel-${name}"`));
  }
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:/);
  assert.doesNotMatch(html, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|console\./);
  assert.match(html, /aria-labelledby="confirmation-title"/);
  assert.match(html, /prefers-color-scheme:dark/);
  const source = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(source);
  assert.doesNotThrow(() => new Script(source));
});

test("the phone access editor offers every policy control", () => {
  const html = renderControlCenterPage();
  for (const id of ["access-folders", "access-new-path", "access-terminal", "access-launch-mode", "access-exclude", "access-pinned", "access-hidden", "access-save"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  // Saving uses the management action with optimistic concurrency.
  assert.match(html, /"access\.save"/);
  assert.match(html, /expectedRevision: state\.phoneAccessRevision/);
});
