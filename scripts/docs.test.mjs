import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { JSDOM } from "jsdom";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docs = resolve(root, "docs");
const html = readFileSync(resolve(docs, "index.html"), "utf8");
const document = new JSDOM(html).window.document;

test("documentation is readable static HTML with accessible landmarks and navigation", () => {
  assert.equal(document.documentElement.lang, "en");
  assert.equal(document.querySelectorAll("main").length, 1);
  assert.equal(document.querySelectorAll("h1").length, 1);
  assert.equal(document.querySelector(".skip-link").hash, "#main");
  assert.ok(document.querySelector('details[open] > summary'));
  assert.ok(document.querySelector('nav[aria-label="Documentation"]'));
  for (const section of document.querySelectorAll("main > section")) {
    const heading = document.getElementById(section.getAttribute("aria-labelledby"));
    assert.ok(heading && section.contains(heading), `Section ${section.id} needs its heading`);
    assert.ok(document.querySelector(`nav a[href="#${section.id}"]`), `Section ${section.id} needs navigation`);
  }
  for (const heading of document.querySelectorAll("h2, h3")) {
    assert.ok(heading.querySelector('a[href^="#"]'), `Heading needs permalink: ${heading.textContent}`);
  }
  for (const table of document.querySelectorAll("table")) {
    assert.ok(table.querySelector('thead th[scope="col"]'));
    assert.ok(table.closest('[role="region"][aria-label][tabindex="0"]'));
  }
  for (const codeBlock of document.querySelectorAll("pre")) {
    assert.ok(codeBlock.matches('[role="region"][aria-label][tabindex="0"]'), "Code scroll areas need keyboard access");
  }
});

test("all fragment targets, local assets, and repository reference links exist", () => {
  const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
  assert.equal(new Set(ids).size, ids.length, "Duplicate IDs break deep links");
  for (const element of document.querySelectorAll("[href], [src]")) {
    const target = element.getAttribute("href") ?? element.getAttribute("src");
    if (target.startsWith("#")) {
      assert.ok(ids.includes(target.slice(1)), `Missing anchor: ${target}`);
    } else if (!/^https:/.test(target)) {
      assert.ok(existsSync(resolve(docs, target)), `Missing local asset: ${target}`);
      assert.ok(!target.endsWith(".md"), `Site must not send readers to raw Markdown: ${target}`);
    } else if (target.startsWith("https://github.com/aasis21/weft/blob/main/")) {
      assert.ok(existsSync(resolve(root, target.split("/blob/main/")[1])), `Missing reference: ${target}`);
    }
  }
  for (const id of [
    "install", "advanced", "what", "action", "architecture", "commands",
    "quickstart", "install-laptop", "start-station", "connect-phone",
    "reconnect", "recovery", "pairing-lifetime", "revoke-pairing",
    "projects", "session-controls", "single-session", "supabase", "devtunnel",
    "self-hosting", "versions", "command-not-found", "scan-failed", "offline",
    "stalled-session", "notifications", "report-problem", "uninstall", "limitations",
    "source-install", "workspace-map", "handshake", "event-envelope", "runtime-modes",
  ]) {
    assert.ok(ids.includes(id), `Preserve legacy anchor #${id}`);
  }
  for (const image of document.querySelectorAll("img")) {
    assert.ok(image.alt.trim());
    assert.ok(Number(image.getAttribute("width")) > 0 && Number(image.getAttribute("height")) > 0,
      "Reserve image dimensions so lazy loading cannot shift later deep links");
  }
});

test("the handbook follows reader tasks in the same order as its navigation", () => {
  const sections = [
    "overview", "requirements", "quickstart", "sessions", "projects", "device-health",
    "updates", "pairing", "troubleshooting", "security", "commands", "transports",
    "development", "protocol", "guides",
  ];
  assert.deepEqual([...document.querySelectorAll("main > section")].map((section) => section.id), sections);
  assert.deepEqual([...document.querySelectorAll('nav[aria-label="Documentation"] a')]
    .map((link) => link.hash.slice(1)), sections);
  for (const id of sections.filter((id) => !["overview", "guides"].includes(id))) {
    assert.ok(document.querySelector(`#guides a[href="#${id}"]`), `Directory needs #${id}`);
  }
  const quickstart = document.querySelector("#quickstart").textContent;
  for (const cue of ["Outcome:", "You should see:", "You are connected when:"]) {
    assert.ok(quickstart.includes(cue), `Quickstart needs an explicit success cue: ${cue}`);
  }
  assert.ok(document.querySelector('#troubleshooting a[href="#diagnostics"]'));
  assert.ok(document.querySelector('#pairing a[href="#recovery"]'));
  assert.ok(document.querySelector("#connection-commands"));
  assert.ok(document.querySelector("#project-commands"));
  assert.ok(document.querySelector("#maintenance-commands"));
});

test("quickstart and command help distinguish opening the UI from starting workloads", () => {
  const quickstart = document.querySelector("#quickstart").textContent;
  assert.match(quickstart, /weft ui opens the same dashboard/);
  assert.match(quickstart, /Opening the UI does not start a worker or activate sessions/);
  assert.match(quickstart, /foreground/);
  const commands = document.querySelector("#commands").textContent;
  for (const command of ["weft ui status", "weft ui stop", "weft ui shortcut", "weft help", "weft --help", "weft status", "weft off", "weft on", "weft restart", "weft run"]) {
    assert.ok(commands.includes(command), `Missing command guidance: ${command}`);
  }
});

test("handbook includes operating-system setup, recovery, limitations, and all technical guides", () => {
  const content = document.querySelector("main").textContent;
  for (const required of [
    "Windows", "macOS", "Linux", "Node.js 20", "weft pair --new-phone",
    "weft update --check", "weft connection", "10 minutes", "previously trusted",
    "service-role key", "namespace", "private keys", "metadata", "does not currently publish",
  ]) assert.ok(content.includes(required), `Missing essential documentation: ${required}`);
  assert.ok(document.querySelector('a[href="https://useweft.netlify.app"]'));
  const pairing = document.querySelector("#single-session").nextElementSibling.textContent;
  assert.match(pairing, /terminal QR in CLI or a pairing canvas in the local GitHub Copilot app/);
  assert.match(pairing, /open Weft pairing/);
  const requirements = document.querySelector("#requirements").textContent;
  assert.match(requirements, /Device Station launches require an installed, signed-in Copilot CLI/);
  assert.match(document.querySelector("#sessions").textContent, /cloud and remote-host app sessions are not discovered/);
  for (const guide of ["setup", "advanced", "pairing", "hosting", "security", "releases", "mode-switching", "event-envelope", "terminal"]) {
    assert.ok(document.querySelector(`#guides a[href="https://github.com/aasis21/weft/blob/main/docs/${guide}.md"]`));
    assert.match(readFileSync(resolve(docs, `${guide}.md`), "utf8"), /https:\/\/aasis21\.github\.io\/weft\/#/);
  }
});

test("device guidance describes available actions and bounded diagnostics", () => {
  const sessions = document.querySelector("#sessions").textContent;
  for (const label of ["Start Copilot", "Resume Copilot", "Ask first", "Allow all",
    "Active Copilot sessions", "Inactive Copilot sessions", "Clipboard", "Keep Awake", "Open terminal"]) {
    assert.ok(sessions.includes(label), `Document the current UI label: ${label}`);
  }
  const health = document.querySelector("#device-health").textContent;
  for (const topic of ["Uptime", "Windows", "background", "Show all"]) {
    assert.ok(health.includes(topic), `Explain health availability: ${topic}`);
  }
  const diagnostics = document.querySelector("#diagnostics").parentElement.textContent;
  assert.ok(diagnostics.includes("control.device_snapshot"));
  assert.ok(diagnostics.includes("100 recent entries"));
  assert.ok(diagnostics.includes("75 per device or session channel"));
  assert.doesNotMatch(diagnostics, /snapshot.{0,60}(?:omitted|excluded)/i);
  assert.ok(document.querySelector("#projects").textContent.includes("Copilot workspaces"));
});

test("documentation runs locally without remote scripts, styles, fonts, or Markdown fetching", () => {
  assert.deepEqual([...document.querySelectorAll("script")].map((script) => script.getAttribute("src")), ["docs-theme.js", "docs.js"]);
  assert.equal(document.querySelector('link[rel="stylesheet"]').getAttribute("href"), "docs.css");
  const js = readFileSync(resolve(docs, "docs.js"), "utf8");
  const css = readFileSync(resolve(docs, "docs.css"), "utf8");
  assert.doesNotMatch(js, /\b(fetch|XMLHttpRequest|localStorage|sessionStorage|eval)\b/);
  assert.doesNotMatch(css, /@import|https?:/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media print/);
  assert.ok(document.querySelector('button#theme-toggle[aria-label="Switch to dark mode"]'));
});

test("terminal guidance explains authorization, lifecycle, and private output", () => {
  assert.ok(document.querySelector("#open-terminal"));
  const sessions = document.querySelector("#sessions").textContent;
  for (const requirement of ["weft on", "same shell", "Take control",
    "Close terminal", "enabled by default", "weft.config.json", "not a sandbox", "bounded scrollback"]) {
    assert.ok(sessions.includes(requirement), `Missing terminal guidance: ${requirement}`);
  }
  assert.doesNotMatch(sessions, /Open terminal.{0,70}(?:disabled|Coming soon)/);
  const guide = readFileSync(resolve(docs, "terminal.md"), "utf8");
  for (const requirement of ["ConPTY", "Ctrl+C", "does not automatically resend input",
    "diagnostic event logs", "shell's own history", "not supported", "build 18309", "Windows-only"]) {
    assert.ok(guide.includes(requirement), `Missing terminal limitation: ${requirement}`);
  }
});
