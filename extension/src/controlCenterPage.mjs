// SPDX-License-Identifier: Apache-2.0
//
// Weft Control Center: one self-contained page served on loopback by controlCenter.mjs. It reads
// /api/state (management.mjs) and runs explicit operations; it never starts anything on its own.
// Panels: Overview (Station, connection, phone), Sessions (live from Station), Phone access (the
// policy editor), Pairing, Settings and Diagnostics. The script builds every node with
// textContent; no HTML is injected.

export function renderControlCenterPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>Weft | Control Center</title>
<link rel="icon" type="image/png" sizes="192x192" href="/favicon.png">
<style>${styles}${operationalStyles}${accessStyles}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<div class="shell">
  <aside class="sidebar" aria-label="Control Center navigation">
    <div class="brand"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M7 8l8 16M15 8l8 16M8 24L24 8M8 16l8-8M16 24l8-8" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg></span><span>weft<span class="brand-caption">CONTROL CENTER</span></span></div>
    <p class="nav-label">YOUR WORKSPACE</p>
    <nav id="navigation" aria-label="Main"></nav>
    <div class="sidebar-bottom"><span class="local-dot"></span><div>On this computer<small>Private, local control</small></div></div>
  </aside>
  <div class="workspace">
    <header class="topbar"><div class="breadcrumb">WEFT <span>/</span> LOCAL WORKSPACE</div><div class="toolbar"><span id="freshness" class="badge">Loading status</span><button id="refresh" class="button compact" type="button">Refresh status</button></div></header>
    <main id="main" tabindex="-1">
      <div class="page-heading"><div><p class="eyebrow">CONTROL CENTER</p><h1 id="page-title" tabindex="-1">Overview</h1><p id="page-description" class="muted"></p></div><span id="device-chip" class="device-chip">This computer</span></div>
      <div id="connection-error" class="notice error" role="alert" hidden><strong>Status unavailable</strong><p id="connection-message"></p><button id="retry" type="button" class="button compact">Try again</button></div>
      <div id="operation" class="operation" role="status" aria-live="polite" hidden><span id="operation-dot" class="activity-dot"></span><div><strong id="operation-title"></strong><p id="operation-detail"></p></div><button id="operation-dismiss" class="button compact" type="button" hidden>Dismiss</button></div>

      <section id="panel-control" class="panel" aria-labelledby="page-title">
        <div id="health" class="hero health-summary"><div><p class="eyebrow">THIS COMPUTER</p><h2 id="health-summary" class="health-title">Checking Weft…</h2><p id="health-detail">Waiting for verified local status.</p></div><div class="actions"><button id="station-start" class="button primary" type="button">Start Station</button><button id="station-restart" class="button" type="button">Restart</button><button id="station-stop" class="button danger-quiet" type="button">Stop</button></div></div>
        <div class="service-grid">
          <article class="card service"><div class="card-heading"><h3>Station</h3><span id="station-badge" class="badge">Unknown</span></div><p>The one background service your phone talks to. Starts at sign-in and restarts itself.</p>
            <dl class="service-details"><div><dt>Status</dt><dd id="station-status">Not reported</dd></div><div><dt>Version</dt><dd id="station-version">Not reported</dd></div><div><dt>Running since</dt><dd id="station-since">Not reported</dd></div><div><dt>Starts at sign-in</dt><dd id="station-autostart">Unknown</dd></div><div><dt>Recent restarts</dt><dd id="station-restarts">None</dd></div></dl>
            <p id="station-problem" class="inline-error" hidden></p></article>
          <article class="card service"><div class="card-heading"><h3>Connection</h3><span id="connection-badge" class="badge">Unknown</span></div><p id="connection-kind">Choose a connection in Settings.</p>
            <dl class="service-details"><div><dt>Address</dt><dd id="connection-endpoint">Not reported</dd></div><div><dt>Dev Tunnels sign-in</dt><dd id="connection-auth">Not applicable</dd></div></dl>
            <p id="connection-hint" class="hint"></p><div class="actions"><button id="auth-refresh" class="button compact" type="button">Check sign-in</button><button class="button compact" type="button" data-go="settings">Connection settings</button></div></article>
          <article class="card service"><div class="card-heading"><h3>Phone</h3><span id="phone-badge" class="badge">Unknown</span></div>
            <dl class="service-details"><div><dt>Paired phone</dt><dd id="phone-name">Not paired</dd></div><div><dt>Last contact</dt><dd id="phone-seen">Not reported</dd></div><div><dt>Activity lease</dt><dd id="phone-lease">Idle</dd></div></dl>
            <div class="actions"><button class="button compact" type="button" data-go="pairing">Pairing</button></div></article>
          <article class="card service"><div class="card-heading"><h3>Sessions</h3><span id="sessions-badge" class="badge">—</span></div>
            <dl class="service-details"><div><dt>Shown on the phone</dt><dd id="sessions-visible">—</dd></div><div><dt>Hidden by phone access</dt><dd id="sessions-hidden">—</dd></div></dl>
            <div class="actions"><button class="button compact" type="button" data-go="sessions">View sessions</button><button class="button compact" type="button" data-go="access">Phone access</button></div></article>
        </div>
        <div id="warnings-card" class="notice warning" hidden><h3>Worth a look</h3><ul id="warnings"></ul></div>
      </section>

      <section id="panel-sessions" class="panel" hidden aria-labelledby="page-title">
        <div class="notice subtle"><strong>Every Copilot session on this laptop connects to Station.</strong><p>The phone sees a session when its folder is shared under Phone access, or when you show it here or with /weft show. Hiding never stops Copilot.</p></div>
        <form id="session-start-form" class="card launch-card"><div><h2>Start a Copilot session</h2><p class="muted small">Opens Copilot in a new terminal in a folder that may start sessions.</p></div><div class="launch-fields"><div><label for="session-folder">Folder</label><select id="session-folder" required></select></div><div><label for="session-name">Session name <span class="muted">(optional)</span></label><input id="session-name" maxlength="200" autocomplete="off"></div><div><label for="session-mode">Approvals</label><select id="session-mode"><option value="ask">Ask as usual</option><option value="allow-all">Allow all</option></select></div><button id="session-start" type="submit" class="button primary">Start session</button></div></form>
        <div class="list-toolbar"><label class="search-field"><span class="sr-only">Search sessions</span><input id="session-search" type="search" placeholder="Search title, folder or session ID"></label><button id="sessions-reload-all" class="button" type="button">Reload Weft in open sessions</button></div>
        <div id="sessions-list" class="session-list" aria-live="polite"></div>
      </section>

      <section id="panel-access" class="panel" hidden aria-labelledby="page-title">
        <form id="access-form">
          <div class="settings-heading"><p class="muted">What your phone may see and do. Station applies saved changes immediately; nothing is saved until you choose Save.</p><span id="access-dirty" class="badge warning" hidden>Unsaved changes</span></div>
          <div class="card settings-card"><div class="settings-intro"><h2>Folders</h2><p>Sessions working inside a folder are shown on the phone. <strong>Start</strong> lets the phone open new Copilot sessions there; <strong>Files</strong> lets it browse files there. A session's own folder is always browsable while it is shown.</p></div>
            <div class="settings-inputs"><div id="access-folders" class="access-folders"></div><p id="access-folders-empty" class="hint">No folders yet. Sessions stay hidden from the phone until you add one.</p>
              <div class="access-add"><label for="access-new-path">Add a folder</label><input id="access-new-path" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="Absolute folder path"><button id="access-add" class="button compact" type="button">Add folder</button></div></div></div>
          <div class="card settings-card"><div class="settings-intro"><h2>Phone controls</h2><p>Remote terminal and how phone-started sessions handle tool approvals.</p></div>
            <div class="settings-inputs"><label class="check"><input id="access-terminal" type="checkbox">Allow the phone to open a terminal on this laptop</label><label for="access-launch-mode">Approvals for sessions started from the phone</label><select id="access-launch-mode"><option value="allow-all">Allow all (uses your Copilot settings)</option><option value="ask">Ask as usual</option></select>
              <label for="access-exclude">Never share these files</label><textarea id="access-exclude" rows="3" spellcheck="false" placeholder="One pattern per line, e.g. **/secrets/**"></textarea><p class="field-help">Patterns are relative to each shared folder: /, * and ? and whole-segment **.</p></div></div>
          <div class="card settings-card"><div class="settings-intro"><h2>Individual sessions</h2><p>Shown sessions appear even outside your folders; hidden ones never appear. Sessions change these with /weft show and /weft hide.</p></div>
            <div class="settings-inputs"><h3>Shown</h3><ul id="access-pinned" class="id-list"></ul><h3>Hidden</h3><ul id="access-hidden" class="id-list"></ul></div></div>
          <div class="save-bar"><span id="access-note" class="muted small">Loading phone access…</span><div class="actions"><button id="access-reset" class="button" type="button">Discard edits</button><button id="access-save" class="button primary" type="submit">Save phone access</button></div></div>
        </form>
      </section>

      <section id="panel-pairing" class="panel" hidden aria-labelledby="page-title">
        <div class="pairing-toolbar"><p class="muted">Pair once. Your phone reconnects to Station by itself afterwards.</p><button id="pairing-refresh" class="button" type="button">Refresh pairing</button></div>
        <div class="card pairing-card"><div class="pairing-visual"><span id="pairing-badge" class="badge">Not loaded</span><div id="qr-placeholder" class="qr-placeholder"><strong id="pairing-visual-title">Your phone, connected securely</strong><p id="pairing-visual-detail">Pairing details load only in this view.</p></div><img id="pairing-qr" alt="Scan this QR code in the Weft phone app to pair" hidden><p class="small muted">Pairing codes are private. Never share them.</p></div>
          <div class="pairing-instructions"><p class="eyebrow">A PRIVATE HANDSHAKE</p><h2>Bring your phone<br>into the loop.</h2><ol class="steps"><li><strong>Open Weft on your phone</strong><p>Use the app or the PWA.</p></li><li><strong>Scan the QR</strong><p>Or paste the pairing code below.</p></li><li><strong>Done</strong><p>One phone is trusted at a time.</p></li></ol><p id="pairing-message" class="hint" role="status" aria-live="polite"></p><details id="pairing-code-details" hidden><summary>Use a pairing code instead</summary><label class="sr-only" for="pairing-code">Private pairing code</label><textarea id="pairing-code" readonly rows="4" spellcheck="false"></textarea><button id="pairing-copy" class="button compact" type="button">Copy pairing code</button></details></div></div>
        <div class="notice warning pairing-trust"><div><strong>Replacing your phone changes trust.</strong><p>The current phone loses access and Station shows a new QR.</p></div><button id="pairing-replace" class="button danger-quiet" type="button">Replace paired phone</button></div>
      </section>

      <section id="panel-settings" class="panel" hidden aria-labelledby="page-title">
        <form id="settings-form">
          <div class="card settings-card"><div class="settings-intro"><h2>Identity &amp; connection</h2><p>How this computer appears, and how its encrypted connection travels.</p></div><div class="settings-inputs"><label for="device-name">Device name</label><input id="device-name" required maxlength="60" autocomplete="off"><label for="transport">Connection</label><select id="transport"><option value="clear">Not configured</option><option value="devtunnel">Microsoft Dev Tunnel</option><option value="supabase">Supabase Realtime</option></select><p class="field-help">Changing the connection needs a Station restart and may need a new QR.</p></div></div>
          <div class="card settings-card"><div class="settings-intro"><h2>Local diagnostics</h2><p>Sanitized events only; never chat, tool content or credentials.</p></div><div class="settings-inputs"><label class="check"><input id="logging-enabled" type="checkbox">Keep local Weft diagnostic logs</label></div></div>
          <div class="save-bar"><span id="settings-note" class="muted small">Loading saved settings…</span><div class="actions"><button id="settings-reset" class="button" type="button">Discard edits</button><button id="settings-save" class="button primary" type="submit">Save settings</button></div></div>
        </form>
      </section>

      <section id="panel-diagnostics" class="panel" hidden aria-labelledby="page-title">
        <article id="traffic-card" class="card"><div class="section-heading traffic-heading"><div><h2>Phone traffic</h2><p class="muted small">Latest encrypted messages between Station and your phone: event type, timing and size only.</p></div><button id="traffic-refresh" class="button compact" type="button">Refresh</button></div>
          <dl class="traffic-summary"><div><dt>Received · 5 min</dt><dd id="traffic-received">—</dd></div><div><dt>Sent · 5 min</dt><dd id="traffic-sent">—</dd></div><div><dt>Last from phone</dt><dd id="traffic-last">—</dd></div><div><dt>Problems</dt><dd id="traffic-problems">—</dd></div></dl>
          <div class="traffic-wrap" role="region" aria-label="Recent phone traffic" tabindex="0"><table class="traffic-table"><thead><tr><th scope="col">Time</th><th scope="col">Direction</th><th scope="col">Event</th><th scope="col">Count</th><th scope="col">Result</th></tr></thead><tbody id="traffic-rows"></tbody></table></div></article>
        <article class="card remediation"><div class="section-heading"><h2>Recent local diagnostic events</h2><button id="diagnostics-refresh" class="button compact" type="button">Load diagnostics</button></div><pre id="diagnostics-events" class="path" role="region" tabindex="0" aria-label="Sanitized local diagnostic events"></pre></article>
        <div class="service-grid"><article class="card"><h2>Local installation</h2><dl class="diagnostic-list"><div><dt>Version</dt><dd id="diagnostic-version">Unknown</dd></div><div><dt>Computer</dt><dd id="diagnostic-device">Unknown</dd></div><div><dt>Platform</dt><dd id="diagnostic-platform">Unknown</dd></div></dl></article><article class="card"><h2>Release check</h2><p id="update-result" class="hint" role="status" aria-live="polite">No release check requested.</p><button id="update-check" type="button" class="button">Check for updates</button></article></div>
      </section>
    </main>
    <footer><span>Weft Control Center <span aria-hidden="true">·</span> Build <span id="control-build">Not checked</span> <span aria-hidden="true">·</span> Loopback only</span></footer>
  </div>
</div>
<dialog id="confirmation" aria-labelledby="confirmation-title" aria-describedby="confirmation-description"><form method="dialog"><h2 id="confirmation-title">Confirm change</h2><p id="confirmation-description"></p><ul id="confirmation-effects"></ul><div class="actions"><button id="confirmation-cancel" class="button" value="cancel" autofocus>Cancel</button><button id="confirmation-accept" class="button danger" value="confirm">Confirm</button></div></form></dialog>
<noscript><p class="notice error">JavaScript is required to load local status and run requested operations.</p></noscript>
<script>(${controlCenterClient.toString()})();</script>
</body></html>`;
}

const accessStyles = `
.service-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
.access-folders{display:grid;gap:10px}
.access-folder{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 14px;padding:12px;background:var(--bg);border:1px solid var(--border);border-radius:10px}
.access-folder .path{margin:0;grid-column:1/-1}
.access-folder .toggles{display:flex;flex-wrap:wrap;gap:6px 16px}
.access-folder .toggles label{margin:0}
.access-add{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:end;margin-top:14px}
.access-add label{grid-column:1/-1;margin:0}
.id-list{list-style:none;padding:0;margin:0 0 14px;display:grid;gap:6px}
.id-list li{display:flex;justify-content:space-between;align-items:center;gap:10px;font:12px ui-monospace,Consolas,monospace;background:var(--bg);border-radius:8px;padding:6px 10px;overflow-wrap:anywhere}
.id-list .empty{font-family:inherit;color:var(--muted)}
.launch-card{display:grid;gap:12px;margin-bottom:10px}
.launch-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) auto;gap:12px;align-items:end}
.launch-fields label{margin-top:0}
@media(max-width:1000px){.service-grid{grid-template-columns:1fr}.launch-fields{grid-template-columns:1fr}}
`;

function controlCenterClient() {
  const $ = (id) => document.getElementById(id);
  const PANELS = [
    ["control", "Overview", "Station, connection and phone at a glance."],
    ["sessions", "Sessions", "Copilot sessions connected to Station right now."],
    ["access", "Phone access", "Folders, sessions and controls your phone may use."],
    ["pairing", "Pairing", "Pair your phone with this laptop."],
    ["settings", "Settings", "Device name, connection and diagnostics."],
    ["diagnostics", "Diagnostics", "Version, traffic and local events."],
  ];
  const STATUS_TEXT = {
    starting: ["Starting", "warning"],
    online: ["Online", "good"],
    "waiting-network": ["Waiting for internet", "warning"],
    "tunnel-repairing": ["Repairing the tunnel", "warning"],
    "auth-required": ["Dev Tunnels sign-in required", "bad"],
    "needs-new-qr": ["Your phone needs the new address", "bad"],
    "relay-unavailable": ["Relay unavailable", "warning"],
  };
  let state = null;
  let current = "control";
  let accessDraft = null;
  let accessDirty = false;
  let settingsDirty = false;

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === "text") node.textContent = value;
      else if (key === "className") node.className = value;
      else if (key === "on") for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
      else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? "" : String(value));
    }
    for (const child of children) if (child) node.append(child);
    return node;
  }
  function setBadge(node, text, tone) {
    node.textContent = text;
    node.className = `badge${tone ? ` ${tone}` : ""}`;
  }
  const when = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleString() : "Not reported");
  const ago = (ms) => {
    if (!Number.isFinite(ms)) return "Not reported";
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    return `${Math.round(seconds / 3600)} h ago`;
  };

  async function api(path, { method = "GET", body } = {}) {
    const response = await fetch(path, {
      method, credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(value?.error?.message ?? "Request failed."), { code: value?.error?.code ?? "failed" });
    return value;
  }

  function showOperation(title, detail, phase) {
    $("operation").hidden = false;
    $("operation-title").textContent = title;
    $("operation-detail").textContent = detail ?? "";
    $("operation-dot").className = `activity-dot ${phase}`;
    $("operation-dismiss").hidden = phase === "running";
  }
  $("operation-dismiss").addEventListener("click", () => { $("operation").hidden = true; });

  function confirmChange(title, description, effects = []) {
    const dialog = $("confirmation");
    $("confirmation-title").textContent = title;
    $("confirmation-description").textContent = description;
    $("confirmation-effects").replaceChildren(...effects.map((text) => el("li", { text })));
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
      dialog.showModal();
    });
  }

  /** Run a management action; one confirmation retry when the server asks for it. */
  async function run(label, action, payload = {}, { confirm = null } = {}) {
    showOperation(label, "Working…", "running");
    const attempt = async (input) => {
      let operation = await api("/api/operations", { method: "POST", body: { id: crypto.randomUUID(), action, payload: input } });
      while (operation.state === "running") {
        await new Promise((done) => setTimeout(done, 400));
        if (operation.progress?.label) showOperation(label, operation.progress.label, "running");
        operation = await api(`/api/operations/${operation.id}`);
      }
      return operation;
    };
    try {
      let operation = await attempt(payload);
      if (operation.state === "failed" && operation.error?.code === "confirmation-required" && confirm) {
        $("operation").hidden = true;
        if (!(await confirmChange(confirm.title, operation.error.message, confirm.effects))) return null;
        showOperation(label, "Working…", "running");
        operation = await attempt({ ...payload, confirmed: true });
      }
      if (operation.state === "failed") throw Object.assign(new Error(operation.error?.message ?? "The operation failed."), { code: operation.error?.code });
      showOperation(label, operation.result?.message ?? "Done.", "succeeded");
      void refresh();
      return operation.result ?? {};
    } catch (error) {
      showOperation(label, error.message, "failed");
      return null;
    }
  }

  // ---- navigation ---------------------------------------------------------------------------------
  function go(name) {
    if (!PANELS.some(([id]) => id === name)) name = "control";
    current = name;
    for (const [id, title, description] of PANELS) {
      $(`panel-${id}`).hidden = id !== name;
      if (id === name) {
        $("page-title").textContent = title;
        $("page-description").textContent = description;
      }
    }
    for (const button of $("navigation").children) button.setAttribute("aria-current", button.dataset.panel === name ? "page" : "false");
    if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
    if (name === "pairing") void loadPairing();
    if (name === "diagnostics") void loadTraffic();
  }
  $("navigation").replaceChildren(...PANELS.map(([id, title]) => {
    const button = el("button", { type: "button", className: "nav-button", text: title });
    button.dataset.panel = id;
    button.addEventListener("click", () => go(id));
    return button;
  }));
  document.addEventListener("click", (event) => {
    const target = event.target.closest?.("[data-go]");
    if (target) go(target.dataset.go);
  });

  // ---- overview -----------------------------------------------------------------------------------
  function renderOverview() {
    const station = state.station;
    const status = STATUS_TEXT[station.status] ?? null;
    const running = station.state === "running";
    $("health").classList.toggle("attention", !running || (status && status[1] !== "good"));
    $("health-summary").textContent = !running
      ? (station.state === "starting" ? "Station is starting" : "Station is not running")
      : status?.[0] === "Online" ? (station.phone?.connected ? "Your phone is connected" : "Ready for your phone") : status?.[0] ?? "Station is running";
    $("health-detail").textContent = !running
      ? "Start Station to reach your Copilot sessions from your phone. It then starts at every sign-in."
      : station.detail ?? (station.phone?.connected ? `${station.sessions.visible} session(s) shown on the phone.` : "Open Weft on your phone; it connects by itself.");
    $("station-start").hidden = running;
    $("station-restart").hidden = !running;
    $("station-stop").hidden = !running;
    setBadge($("station-badge"), running ? "Running" : station.state === "starting" ? "Starting" : "Stopped", running ? "good" : "warning");
    $("station-status").textContent = status?.[0] ?? (running ? "Running" : "Not running");
    $("station-version").textContent = station.version ?? "Not reported";
    $("station-since").textContent = when(station.startedAt);
    $("station-autostart").textContent = station.service?.autostart === true ? "Yes" : station.service?.autostart === false ? "No" : "Unknown";
    $("station-restarts").textContent = station.restarts?.restarts ? `${station.restarts.restarts} (last: ${station.restarts.lastExitReason ?? "unknown"})` : "None";
    $("station-problem").hidden = !station.failure;
    $("station-problem").textContent = station.failure?.message ?? "";

    const connection = state.connection;
    setBadge($("connection-badge"), status?.[0] ?? (connection.kind ? "Configured" : "Not configured"), status?.[1] ?? (connection.kind ? "" : "warning"));
    $("connection-kind").textContent = connection.kind === "devtunnel" ? "Microsoft Dev Tunnel" : connection.kind === "supabase" ? "Supabase Realtime" : "Choose a connection in Settings.";
    $("connection-endpoint").textContent = connection.endpoint ?? "Not reported";
    const auth = connection.auth;
    $("connection-auth").textContent = !auth ? "Not applicable" : auth.state === "signed-in" ? `Signed in${auth.account ? ` as ${auth.account}` : ""}` : auth.state === "checking" ? "Checking…" : auth.state === "signed-out" ? "Signed out — run weft signin" : "Unknown";
    $("auth-refresh").hidden = connection.kind !== "devtunnel";
    $("connection-hint").textContent = station.status === "auth-required" ? "Run weft signin in a terminal, then Station recovers by itself."
      : station.status === "needs-new-qr" ? "The tunnel was replaced. Open Pairing and scan its QR with your paired phone; it keeps its pairing."
        : connection.restartNeeded ? "Restart Station to use the configured connection." : "Station checks and repairs the connection by itself.";

    const phone = station.phone;
    setBadge($("phone-badge"), phone?.connected ? "Connected" : station.paired ? "Paired" : "Not paired", phone?.connected ? "good" : station.paired ? "" : "warning");
    $("phone-name").textContent = station.paired ? (phone?.name ?? "Paired") : "Not paired";
    $("phone-seen").textContent = ago(phone?.lastSeenAt);
    $("phone-lease").textContent = station.lease?.active ? `Active until ${when(station.lease.until)}` : "Idle";

    setBadge($("sessions-badge"), String(state.sessions.length), "");
    $("sessions-visible").textContent = String(station.sessions?.visible ?? 0);
    $("sessions-hidden").textContent = String(station.sessions?.hidden ?? 0);
    $("warnings-card").hidden = !state.warnings.length;
    $("warnings").replaceChildren(...state.warnings.map((text) => el("li", { text })));
  }
  $("station-start").addEventListener("click", () => run("Starting Station", "station.start", { reason: "control-center" }));
  $("station-restart").addEventListener("click", async () => {
    if (await confirmChange("Restart Station?", "Your phone reconnects by itself after the restart.", ["Copilot sessions keep running."])) {
      await run("Restarting Station", "station.restart", { confirmed: true });
    }
  });
  $("station-stop").addEventListener("click", async () => {
    if (await confirmChange("Stop Station?", "Your phone cannot reach this laptop until Station starts again.", ["Copilot sessions keep running.", "Station stays stopped at sign-in until you start it."])) {
      await run("Stopping Station", "station.stop", { confirmed: true });
    }
  });
  $("auth-refresh").addEventListener("click", async () => {
    try {
      await api("/api/auth");
    } finally {
      void refresh();
    }
  });

  // ---- sessions -----------------------------------------------------------------------------------
  function renderSessions() {
    const folders = (state.phoneAccess?.folders ?? []).filter((folder) => folder.start);
    const select = $("session-folder");
    const previous = select.value;
    select.replaceChildren(...folders.map((folder) => el("option", { value: folder.name, text: `${folder.name} — ${folder.path}` })));
    if (folders.some((folder) => folder.name === previous)) select.value = previous;
    $("session-start").disabled = !folders.length;
    const query = $("session-search").value.trim().toLowerCase();
    const sessions = state.sessions.filter((session) => !query ||
      [session.title, session.cwd, session.sessionId].some((value) => String(value ?? "").toLowerCase().includes(query)));
    if (!sessions.length) {
      $("sessions-list").replaceChildren(el("div", { className: "empty-state" }, [
        el("h3", { text: state.station.state === "running" ? "No Copilot sessions are connected" : "Station is not running" }),
        el("p", { text: "Sessions appear here as soon as Copilot starts with Weft installed." }),
      ]));
      return;
    }
    $("sessions-list").replaceChildren(...sessions.map((session) => {
      const meta = [
        session.host === "app" ? "Copilot app" : "Copilot CLI",
        session.busy ? "Working" : "Idle",
        session.pendingApprovals ? `${session.pendingApprovals} approval(s) waiting` : null,
        session.pendingForms ? `${session.pendingForms} question(s) waiting` : null,
        session.lastActivityAt ? `Active ${ago(session.lastActivityAt)}` : null,
      ].filter(Boolean);
      const toggle = el("button", {
        type: "button", className: "button compact", text: session.visible ? "Hide from phone" : "Show on phone",
        on: { click: () => run(session.visible ? "Hiding session" : "Showing session", session.visible ? "session.hide" : "session.show", { sessionId: session.sessionId }) },
      });
      return el("article", { className: "card session-card" }, [
        el("span", { className: `badge ${session.visible ? "good" : ""}`, text: session.visible ? "On phone" : "Hidden" }),
        el("div", {}, [
          el("h3", { text: session.title || "Untitled session" }),
          el("p", { className: "path", text: session.cwd ?? "" }),
          el("div", { className: "session-meta" }, meta.map((text) => el("span", { text }))),
          el("div", { className: "session-id", text: session.sessionId }),
        ]),
        el("div", { className: "actions" }, [toggle]),
      ]);
    }));
  }
  $("session-search").addEventListener("input", () => state && renderSessions());
  $("session-start-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const mode = $("session-mode").value;
    const name = $("session-name").value.trim();
    await run("Starting Copilot", "session.start", { folderName: $("session-folder").value, mode, ...(name ? { name } : {}) },
      { confirm: { title: "Start with Allow all?", effects: ["Copilot runs tools without asking."] } });
  });
  $("sessions-reload-all").addEventListener("click", async () => {
    if (await confirmChange("Reload Weft in open sessions?", "Each session reloads Weft once its current turn ends.", ["Copilot conversations are kept."])) {
      await run("Reloading Weft", "sessions.reloadAll", { confirmed: true });
    }
  });

  // ---- phone access -------------------------------------------------------------------------------
  function markAccessDirty() {
    accessDirty = true;
    $("access-dirty").hidden = false;
    $("access-note").textContent = "You have unsaved changes.";
  }
  function renderAccess() {
    if (!state.phoneAccess) {
      $("access-note").textContent = state.phoneAccessError ?? "Phone access could not be read.";
      return;
    }
    if (!accessDirty) accessDraft = structuredClone(state.phoneAccess);
    $("access-dirty").hidden = !accessDirty;
    if (!accessDirty) $("access-note").textContent = "Saved. Station applies changes immediately.";
    const draft = accessDraft;
    $("access-folders-empty").hidden = draft.folders.length > 0;
    $("access-folders").replaceChildren(...draft.folders.map((folder, index) => {
      const check = (key, text) => {
        const input = el("input", { type: "checkbox" });
        input.checked = folder[key] === true;
        input.addEventListener("change", () => {
          folder[key] = input.checked;
          markAccessDirty();
        });
        return el("label", { className: "check" }, [input, document.createTextNode(text)]);
      };
      const isDefault = el("input", { type: "radio", name: "access-default" });
      isDefault.checked = folder.default === true;
      isDefault.addEventListener("change", () => {
        draft.folders.forEach((item, i) => { item.default = i === index; });
        markAccessDirty();
      });
      const remove = el("button", { type: "button", className: "button compact danger-quiet", text: "Remove" });
      remove.addEventListener("click", () => {
        draft.folders.splice(index, 1);
        markAccessDirty();
        renderAccess();
      });
      return el("div", { className: "access-folder" }, [
        el("strong", { text: folder.name }),
        remove,
        el("p", { className: "path", text: folder.path }),
        el("div", { className: "toggles" }, [check("start", "Start sessions"), check("files", "Browse files"),
          el("label", { className: "check" }, [isDefault, document.createTextNode("Default")])]),
      ]);
    }));
    $("access-terminal").checked = draft.terminal;
    $("access-launch-mode").value = draft.launchPermissionMode;
    if (document.activeElement !== $("access-exclude")) $("access-exclude").value = draft.exclude.join("\n");
    const idList = (target, key) => {
      const ids = draft[key];
      $(target).replaceChildren(...(ids.length ? ids.map((id) => {
        const remove = el("button", { type: "button", className: "button compact", text: "Remove" });
        remove.addEventListener("click", () => {
          draft[key] = draft[key].filter((value) => value !== id);
          markAccessDirty();
          renderAccess();
        });
        const title = state.sessions.find((session) => session.sessionId === id)?.title;
        return el("li", {}, [el("span", { text: title ? `${title} (${id})` : id }), remove]);
      }) : [el("li", { className: "empty", text: "None" })]));
    };
    idList("access-pinned", "pinned");
    idList("access-hidden", "hidden");
  }
  $("access-terminal").addEventListener("change", () => {
    accessDraft.terminal = $("access-terminal").checked;
    markAccessDirty();
  });
  $("access-launch-mode").addEventListener("change", () => {
    accessDraft.launchPermissionMode = $("access-launch-mode").value;
    markAccessDirty();
  });
  $("access-exclude").addEventListener("input", () => {
    accessDraft.exclude = $("access-exclude").value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    markAccessDirty();
  });
  $("access-add").addEventListener("click", () => {
    const path = $("access-new-path").value.trim();
    if (!path || !accessDraft) return;
    const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    accessDraft.folders.push({ path, name, start: true, files: false });
    $("access-new-path").value = "";
    markAccessDirty();
    renderAccess();
  });
  $("access-reset").addEventListener("click", () => {
    accessDirty = false;
    renderAccess();
  });
  $("access-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!accessDraft) return;
    const result = await run("Saving phone access", "access.save", { phoneAccess: accessDraft, expectedRevision: state.phoneAccessRevision }, {
      confirm: { title: "Give the phone more access?", effects: ["Applies to your paired phone immediately."] },
    });
    if (result) {
      accessDirty = false;
      $("access-dirty").hidden = true;
    }
  });

  // ---- pairing ------------------------------------------------------------------------------------
  async function loadPairing() {
    try {
      const pairing = await api("/api/pairing");
      const showQr = Boolean(pairing.qr);
      $("pairing-qr").hidden = !showQr;
      $("qr-placeholder").hidden = showQr;
      if (showQr) $("pairing-qr").src = pairing.qr;
      $("pairing-code-details").hidden = !pairing.code;
      $("pairing-code").value = pairing.code ?? "";
      const newAddress = pairing.reason === "new-address";
      setBadge($("pairing-badge"), pairing.state !== "running" ? "Station stopped" : newAddress ? "New address" : pairing.paired ? "Paired" : "Ready to pair",
        newAddress ? "warning" : pairing.paired ? "good" : pairing.state === "running" ? "" : "warning");
      $("pairing-visual-title").textContent = pairing.paired ? "Your phone is paired" : "Start Station to pair";
      $("pairing-visual-detail").textContent = pairing.paired ? "It reconnects by itself whenever Station runs." : "The QR appears once Station is running.";
      $("pairing-message").textContent = pairing.state !== "running" ? "Station is not running."
        : newAddress ? "This laptop's address changed. Scan this QR with Weft on your paired phone; it keeps its pairing and reconnects on the new address."
        : pairing.paired ? (pairing.phoneConnected ? `${pairing.phoneName ?? "Your phone"} is connected now.` : "Your phone is paired; open Weft on it to connect.")
          : "Scan this QR with Weft on your phone. It expires after a few minutes; refresh for a new one.";
    } catch (error) {
      $("pairing-message").textContent = error.message;
    }
  }
  $("pairing-refresh").addEventListener("click", () => loadPairing());
  $("pairing-copy").addEventListener("click", () => navigator.clipboard?.writeText($("pairing-code").value));
  $("pairing-replace").addEventListener("click", async () => {
    if (await confirmChange("Replace your paired phone?", "The current phone loses access. Station restarts with a new identity and QR.", ["Copilot sessions keep running."])) {
      await run("Replacing phone", "pairing.replace", { confirmed: true });
      void loadPairing();
    }
  });

  // ---- settings -----------------------------------------------------------------------------------
  function renderSettings() {
    if (settingsDirty) return;
    $("device-name").value = state.settings.deviceName ?? state.deviceName ?? "";
    $("transport").value = state.settings.transport?.kind ?? "clear";
    $("logging-enabled").checked = state.settings.loggingEnabled;
    $("settings-note").textContent = "Saved.";
  }
  for (const id of ["device-name", "transport", "logging-enabled"]) {
    $(id).addEventListener("input", () => {
      settingsDirty = true;
      $("settings-note").textContent = "You have unsaved changes.";
    });
  }
  $("settings-reset").addEventListener("click", () => {
    settingsDirty = false;
    renderSettings();
  });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      deviceName: $("device-name").value.trim(),
      transport: { kind: $("transport").value },
      loggingEnabled: $("logging-enabled").checked,
      expectedRevision: state.settingsRevision,
    };
    const result = await run("Saving settings", "settings.save", payload, {
      confirm: { title: "Change the connection?", effects: ["Restart Station to apply it.", "Then scan the Pairing QR with your paired phone so it uses the new address."] },
    });
    if (result) settingsDirty = false;
  });

  // ---- diagnostics --------------------------------------------------------------------------------
  async function loadTraffic() {
    try {
      const traffic = await api("/api/traffic");
      $("traffic-received").textContent = String(traffic.summary.received);
      $("traffic-sent").textContent = String(traffic.summary.sent);
      $("traffic-last").textContent = ago(traffic.summary.lastFromPhone);
      $("traffic-problems").textContent = String(traffic.summary.problems);
      $("traffic-rows").replaceChildren(...traffic.entries.map((entry) => el("tr", {}, [
        el("td", { text: new Date(entry.lastAt).toLocaleTimeString() }),
        el("td", { text: entry.direction === "in" ? "From phone" : "To phone" }),
        el("td", { text: entry.label ?? entry.key ?? "" }),
        el("td", { text: String(entry.count ?? 1) }),
        el("td", { text: entry.result ?? "" }),
      ])));
    } catch (error) {
      $("traffic-rows").replaceChildren(el("tr", {}, [el("td", { colspan: "5", text: error.message })]));
    }
  }
  $("traffic-refresh").addEventListener("click", () => loadTraffic());
  $("diagnostics-refresh").addEventListener("click", async () => {
    try {
      const diagnostics = await api("/api/diagnostics");
      $("diagnostics-events").textContent = diagnostics.entries.map((entry) =>
        `${entry.timestamp} ${entry.level} ${entry.event} ${Object.entries(entry.fields).map(([key, value]) => `${key}=${value}`).join(" ")}`).join("\n") || "No events.";
    } catch (error) {
      $("diagnostics-events").textContent = error.message;
    }
  });
  $("update-check").addEventListener("click", async () => {
    $("update-result").textContent = "Checking…";
    try {
      const update = await api("/api/update");
      $("update-result").textContent = update.available ? `Weft ${update.latest} is available (installed ${update.current}). ${update.message}` : `Weft ${update.current} is current. ${update.message}`;
    } catch (error) {
      $("update-result").textContent = error.message;
    }
  });

  // ---- refresh loop ---------------------------------------------------------------------------------
  async function refresh() {
    try {
      state = await api("/api/state");
      $("connection-error").hidden = true;
      setBadge($("freshness"), `Updated ${new Date(state.checkedAt).toLocaleTimeString()}`, "live");
      $("device-chip").textContent = state.deviceName;
      $("control-build").textContent = state.version;
      $("diagnostic-version").textContent = state.version;
      $("diagnostic-device").textContent = state.deviceName;
      $("diagnostic-platform").textContent = /win32|windows|darwin|macos/.test(state.platform) ? (state.platform === "darwin" ? "macOS" : "Windows") : state.platform;
      renderOverview();
      renderSessions();
      renderAccess();
      renderSettings();
    } catch (error) {
      $("connection-error").hidden = false;
      $("connection-message").textContent = error.message;
      setBadge($("freshness"), "Status unavailable", "bad");
    }
  }
  $("refresh").addEventListener("click", () => refresh());
  $("retry").addEventListener("click", () => refresh());
  go(location.hash.slice(1) || "control");
  void refresh();
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, 5000);
}

const operationalStyles = `
#diagnostics-events{white-space:pre-wrap;max-height:360px;overflow:auto}
#traffic-card{margin-bottom:22px}
.crash-details{border:1px solid var(--border);background:var(--bg);border-radius:10px;padding:12px 14px;margin:10px 0;overflow-wrap:anywhere}
.crash-details.bad{background:var(--bad-bg);border-color:#b74c6429}
.crash-details>strong{display:block;font-size:13px;margin-bottom:6px}
.crash-details.bad>strong{color:var(--bad)}
.crash-details dl{margin:0 0 10px}.crash-details dl>div{display:grid;grid-template-columns:110px minmax(0,1fr);gap:10px;padding:4px 0}
.crash-details dd{font-size:12px}.crash-details .crash-error{font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}
.traffic-heading{align-items:start;flex-wrap:wrap}.traffic-heading p{margin:4px 0 0;max-width:560px}
.traffic-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:16px 0}
.traffic-summary>div{background:var(--bg);border-radius:10px;padding:11px 13px;min-width:0}
.traffic-summary dd{font-size:18px;font-weight:600;margin-top:2px}
.traffic-toolbar{display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-bottom:6px}
.traffic-wrap{max-height:440px;overflow:auto;border:1px solid var(--border);border-radius:10px}
.traffic-table{width:100%;border-collapse:collapse;font-size:12px}
.traffic-table th{position:sticky;top:0;background:var(--surface);text-align:left;font-weight:600;color:var(--muted);padding:9px 11px;border-bottom:1px solid var(--border)}
.traffic-table td{padding:8px 11px;border-bottom:1px solid var(--border);vertical-align:top;overflow-wrap:anywhere}
.traffic-table tr:last-child td{border-bottom:0}
.traffic-table .empty{color:var(--muted);text-align:center;padding:26px 12px}
.traffic-dir{white-space:nowrap;font-weight:600}.traffic-dir.in{color:var(--accent)}.traffic-dir.out{color:var(--muted)}
.traffic-result.good{color:var(--good)}.traffic-result.wait{color:var(--warn)}.traffic-result.bad{color:var(--bad);font-weight:600}
@media(max-width:720px){.traffic-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.traffic-table th:nth-child(5),.traffic-table td:nth-child(5){display:none}}
#panel-control .service-grid{grid-template-areas:"station connection" "mobile connection";align-items:stretch}
#panel-control .station-card{grid-area:station}
#panel-control .connection-card{grid-area:connection}
#panel-control .mobile-card{grid-area:mobile;margin:0}
#panel-control .service-grid>.card{display:flex;flex-direction:column}
#panel-control .station-card>.actions,#panel-control .connection-card>.actions{margin-top:auto}
#panel-control .mobile-card>button{margin-top:auto;align-self:flex-start}
#panel-control .service-grid[data-transport="supabase"],#panel-control .service-grid[data-transport="none"]{grid-template-areas:"station connection" "mobile mobile"}
#panel-control .service-grid[data-transport="devtunnel"] .mobile-details{grid-template-columns:1fr}
#panel-control .metric-grid{margin-top:20px}
@media(max-width:1000px){#panel-control .service-grid,#panel-control .service-grid[data-transport]{grid-template-columns:1fr;grid-template-areas:"station" "connection" "mobile"}}
.mobile-card{margin:20px 0}.mobile-details{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin:0 0 14px}.mobile-details>div{display:grid;gap:5px}.mobile-details dd{overflow-wrap:anywhere}.setup-links{margin-bottom:24px}#setup-projects,#setup-settings{scroll-margin-top:90px}#setup-settings{margin-top:32px;padding-top:20px;border-top:1px solid var(--border)}#unused-relay{margin-top:20px}
.hero.health-summary{grid-template-columns:minmax(0,1fr) auto;padding:22px 24px;gap:20px;min-height:0}
.hero.health-summary .health-title{font-size:24px;margin:0 0 6px;line-height:1.3}
.hero.health-summary p:not(.eyebrow){max-width:none;margin:0;font-size:13px}
.hero.health-summary .eyebrow{margin-bottom:8px}
.hero.health-summary .actions{margin:0;flex-wrap:wrap;justify-content:flex-end}
.service-details{margin:14px 0;border-bottom:1px solid var(--border);padding-bottom:14px}
.service-details>div{display:grid;grid-template-columns:minmax(115px,.8fr) minmax(0,1.2fr);gap:12px;margin:8px 0;font-size:12px}
.service-details dt{color:var(--muted)}
.service-details dd{margin:0;text-align:right;overflow-wrap:anywhere}
.progress-detail{border-left:3px solid var(--accent)}
.health-summary.attention{border-color:var(--warn);background:var(--warn-bg);color:var(--text)}
.health-title,.service-meta span{overflow-wrap:anywhere}
.service-meta{flex-wrap:wrap;min-width:0}.service-meta span{min-width:0}
@media(max-width:760px){.hero.health-summary{grid-template-columns:1fr;padding:18px}.hero.health-summary .actions{justify-content:flex-start}.hero.health-summary .health-title{font-size:21px}.service-details>div{font-size:11px}.metric small{overflow-wrap:anywhere}}
@media(max-width:760px){.mobile-details{grid-template-columns:1fr;gap:14px}}
`;

const styles = `
:root{color-scheme:light dark;--bg:#f7f6f3;--surface:#fff;--text:#252533;--muted:#696978;--border:#e4e2e9;--accent:#6950cf;--accent-hover:#5740b8;--accent-soft:#f0ecfc;--hero-bg:#eeebf8;--hero-text:#463b73;--good:#247259;--good-bg:#e9f5ee;--warn:#846022;--warn-bg:#fff5df;--bad:#a43b4e;--bad-bg:#fceef1;--shadow:0 5px 24px #20203205;--radius:18px}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}button,input,select,textarea{font:inherit}button,select,summary{cursor:pointer}button:disabled{cursor:not-allowed;opacity:.52}button{touch-action:manipulation}input,select,textarea{min-width:0;max-width:100%;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:10px 12px}input:not([type=checkbox]),textarea{width:100%}textarea{resize:vertical}input[type=checkbox]{width:17px;height:17px;accent-color:var(--accent);flex-shrink:0}label{display:block;font-weight:600;font-size:13px;margin:14px 0 6px}fieldset{padding:0;margin:0;border:0;min-width:0}h1,h2,h3,p{margin-top:0}h1{font-size:32px;line-height:1.2;letter-spacing:-1.2px;margin-bottom:8px}h2{font-size:20px;line-height:1.35;letter-spacing:-.45px;margin-bottom:12px}h3{font-size:16px;line-height:1.4;margin-bottom:8px}p{margin-bottom:14px}svg{display:block;width:20px;height:20px;flex-shrink:0}[hidden]{display:none!important}:focus-visible{outline:3px solid var(--accent);outline-offset:4px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.skip-link{position:fixed;top:8px;left:8px;z-index:20;transform:translateY(-150%);background:var(--surface);color:var(--accent);padding:12px;border-radius:8px}.skip-link:focus{transform:none}.shell{display:grid;grid-template-columns:236px minmax(0,1fr);min-height:100vh}.sidebar{height:100vh;position:sticky;top:0;background:#191a28;color:#b3b3c3;padding:32px 18px 20px;display:flex;flex-direction:column}.brand{display:flex;align-items:center;gap:12px;color:#f4f2ff;font-size:29px;letter-spacing:-1px;font-weight:700;padding:0 14px 35px}.brand-mark{display:grid;place-items:center;width:42px;height:42px;background:#bfaef7;color:#29213f;border-radius:13px}.brand-mark svg{width:30px;height:30px}.brand-caption{display:block;font-size:9px;font-weight:600;letter-spacing:2px;color:#aaa5c0;margin-top:-4px}.nav-label{font-size:10px;letter-spacing:1.6px;color:#858399;margin:0 14px 14px}nav{display:flex;flex-direction:column;gap:6px}.nav-button{display:flex;align-items:center;gap:12px;width:100%;border:0;border-radius:10px;background:transparent;color:#b6b4c8;padding:12px 14px;text-align:left;font-weight:500}.nav-button:hover{background:#ffffff08;color:#fff}.nav-button[aria-current=page]{color:#eee7ff;background:#bda0ff20;box-shadow:inset 3px 0 #bba4fa}.nav-button svg{width:19px;height:19px}.sidebar-bottom{margin-top:auto;display:flex;align-items:center;gap:9px;padding:18px 9px 0;border-top:1px solid #ffffff12;font-size:12px;color:#d2cfdf}.sidebar-bottom small{display:block;color:#89869b;font-size:10px}.sidebar-bottom svg{margin-left:auto;color:#9a90b7}.local-dot{width:7px;height:7px;border-radius:50%;background:#ac98e2}.workspace{min-width:0}.topbar{height:77px;display:flex;justify-content:space-between;align-items:center;gap:16px;padding:0 38px;border-bottom:1px solid var(--border);background:var(--bg)}.breadcrumb{font-size:10px;font-weight:600;letter-spacing:1.6px;color:var(--muted)}.breadcrumb span{padding:0 10px;color:#a4a0b4}.toolbar,.actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.button{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:40px;padding:9px 15px;border:1px solid var(--border);border-radius:9px;background:var(--surface);color:var(--text);font-weight:600;font-size:12px;white-space:normal;line-height:1.4;text-align:center;transition:background .15s,transform .15s}.button:hover:not(:disabled){background:var(--accent-soft);border-color:#b5a6e5}.button:active:not(:disabled){transform:translateY(1px)}.button.primary{background:var(--accent);color:#fff;border-color:var(--accent);box-shadow:0 3px 8px #6950cf1b}.button.primary:hover:not(:disabled){background:var(--accent-hover)}.button.compact{padding:7px 11px;min-height:34px;font-size:11px}.danger-quiet{color:var(--bad)}.button.danger{background:var(--bad);color:#fff;border-color:var(--bad)}.button.danger:hover:not(:disabled){background:#882b3c}.badge{display:inline-flex;align-items:center;gap:6px;width:fit-content;border:1px solid var(--border);background:var(--surface);border-radius:100px;font-size:11px;font-weight:600;padding:4px 9px;color:var(--muted);overflow-wrap:anywhere}.badge.good{color:var(--good);background:var(--good-bg);border-color:transparent}.badge.warning{color:var(--warn);background:var(--warn-bg);border-color:transparent}.badge.bad{color:var(--bad);background:var(--bad-bg);border-color:transparent}.badge.live::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}.device-chip{padding:9px 13px;border:1px solid var(--border);background:var(--surface);border-radius:9px;font-size:12px;color:var(--muted);max-width:240px;overflow-wrap:anywhere}main{max-width:1370px;margin:0 auto;padding:34px 38px 38px}.page-heading{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:28px}.page-heading p:last-child{margin-bottom:0}.eyebrow{font-size:10px;font-weight:700;letter-spacing:1.8px;color:var(--accent);margin-bottom:9px}.muted{color:var(--muted)}.small{font-size:12px}.hero{background:var(--hero-bg);border:1px solid #bca8eb30;border-radius:var(--radius);padding:31px 34px;display:grid;grid-template-columns:minmax(0,1.6fr) minmax(180px,1fr);gap:20px;overflow:hidden;margin-bottom:20px}.hero h2{font-size:36px;letter-spacing:-1.4px;line-height:1.12;color:var(--hero-text);margin-bottom:15px}.hero p:not(.eyebrow){color:var(--hero-text);opacity:.8;max-width:435px;font-size:13px;margin-bottom:22px}.hero-art{position:relative;display:flex;align-items:center;justify-content:center;flex-direction:column;color:#8070af;min-height:190px}.hero-art svg{width:min(100%,230px);height:190px;z-index:1}.art-note{font-size:8px;letter-spacing:2px;color:#8a7bad;z-index:1}.orbit{position:absolute;width:230px;height:230px;border:1px solid #9e8dbb28;border-radius:50%}.orbit-two{width:310px;height:310px}.metric-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-bottom:30px}.metric{background:var(--surface);border:1px solid var(--border);border-radius:13px;padding:18px 22px;box-shadow:var(--shadow)}.metric span,.metric small{display:block;color:var(--muted);font-size:12px}.metric strong{display:block;font-size:31px;font-weight:600;letter-spacing:-1px;margin:4px 0}.metric small{font-size:10px}.section-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}.section-heading h2,.section-heading h3{margin:0}.service-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:24px;box-shadow:var(--shadow);min-width:0}.card-heading{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:15px}.icon-tile{display:grid;place-items:center;width:38px;height:38px;border-radius:11px;background:var(--accent-soft);color:var(--accent);margin-bottom:14px}.card-heading .icon-tile{margin:0}.service h3{font-size:18px}.service p{color:var(--muted);font-size:12px;max-width:420px}.service-meta{display:flex;justify-content:space-between;gap:10px;font-size:11px;color:var(--muted);padding:12px 0;border-top:1px solid var(--border);overflow-wrap:anywhere}.service-meta span:first-child{min-width:0}.hint{color:var(--muted);font-size:12px;background:var(--bg);border-radius:8px;padding:11px 13px;overflow-wrap:anywhere}.service .hint{min-height:55px}.notice{padding:18px 21px;border:1px solid var(--border);border-radius:12px;margin-bottom:20px;overflow-wrap:anywhere}.notice p{font-size:12px;margin:6px 0 12px}.notice p:last-child{margin-bottom:0}.notice.error{background:var(--bad-bg);border-color:#b74c6429;color:var(--bad)}.notice.warning{background:var(--warn-bg);border-color:#a97b3224;color:var(--warn)}.notice.subtle{background:var(--accent-soft);border-color:transparent}.notice ul{padding-left:20px;font-size:12px}.notice h3{margin:0}.inline-error{color:var(--bad)!important;overflow-wrap:anywhere}#warnings-card{margin-top:20px}.operation{display:flex;align-items:center;gap:13px;background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:10px;padding:15px 18px;margin-bottom:20px}.operation>div{flex:1;min-width:0}.operation strong{font-size:13px}.operation p{font-size:12px;color:var(--muted);margin:3px 0 0;overflow-wrap:anywhere}.activity-dot{width:8px;height:8px;border-radius:50%;background:var(--accent);flex-shrink:0}.activity-dot.running{animation:breathe 1.6s ease-in-out infinite}.activity-dot.failed{background:var(--bad)}.activity-dot.succeeded{background:var(--good)}@keyframes breathe{50%{opacity:.3}}.list-toolbar{display:flex;gap:14px;margin:23px 0}.search-field{margin:0;position:relative;flex:1;max-width:500px}.search-field>span:not(.sr-only){position:absolute;left:13px;top:13px;color:var(--muted)}.search-field input{padding-left:41px;font-weight:400}.filter-field{margin:0}.filter-field select{height:44px;font-weight:400}.session-list,.project-list{display:grid;gap:12px}.session-card{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:start;gap:17px;padding:21px}.session-card .icon-tile{margin:0}.session-card h3{margin:0 0 5px;overflow-wrap:anywhere}.session-meta{display:flex;flex-wrap:wrap;gap:7px 16px;font-size:11px;color:var(--muted);margin:8px 0;overflow-wrap:anywhere}.session-card .actions{justify-content:flex-end;max-width:240px}.path{font:11px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--muted);overflow-wrap:anywhere}.session-card .path{margin:0}.session-id{font-size:10px;margin-top:8px;color:var(--muted);overflow-wrap:anywhere}.empty-state{display:flex;flex-direction:column;align-items:center;text-align:center;background:var(--surface);border:1px dashed var(--border);border-radius:var(--radius);padding:48px 22px}.empty-state h3{margin:5px 0 8px}.empty-state p{max-width:450px;color:var(--muted);font-size:12px;margin:0}.empty-state .icon-tile{width:48px;height:48px}.two-column{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(280px,1fr);gap:26px;align-items:start}.form-card h2{margin:0 0 8px}.form-card p{font-size:12px}.form-card .button[type=submit]{width:100%;margin-top:17px}.field-help{color:var(--muted);font-size:11px;margin:7px 0 17px}.check{display:flex;align-items:center;gap:10px;font-weight:500;font-size:12px}.project-card .card-heading{align-items:start}.project-card h3{margin:0;overflow-wrap:anywhere}.project-card .path{margin:8px 0 18px}.settings-heading{display:flex;align-items:start;justify-content:space-between;gap:14px}.settings-heading>p{max-width:560px;font-size:12px}.settings-card{display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,1.3fr);gap:32px;margin:20px 0}.settings-intro p{font-size:12px;color:var(--muted)}.settings-inputs>label:first-child{margin-top:0}.settings-inputs select{width:100%}.settings-inputs .section-heading{margin-top:24px}.settings-inputs .section-heading h3{font-size:13px}.root-row{padding:11px;background:var(--bg);border:1px solid var(--border);border-radius:9px;margin:10px 0}.root-fields{display:grid;grid-template-columns:minmax(90px,.6fr) minmax(0,1fr);gap:10px}.root-fields label{font-size:11px;margin:0 0 5px}.root-fields input{font-size:12px}.root-row>.button{margin-top:9px}.save-bar{display:flex;align-items:center;justify-content:space-between;gap:15px;padding:17px 0;border-top:1px solid var(--border)}.pairing-toolbar{display:flex;align-items:end;justify-content:space-between;gap:15px;margin-bottom:20px}.pairing-toolbar label{margin-top:0}.pairing-toolbar select{max-width:100%;width:300px}.pairing-card{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1fr);gap:35px;padding:32px}.pairing-visual{display:flex;align-items:center;flex-direction:column;border-radius:12px;background:var(--bg);padding:25px;text-align:center}.pairing-visual>.small{font-size:10px;max-width:250px;margin-bottom:0}.qr-placeholder{min-height:280px;display:flex;align-items:center;justify-content:center;flex-direction:column;padding:15px}.qr-placeholder svg{width:58px;height:58px;color:var(--accent);margin-bottom:22px}.qr-placeholder strong{font-size:14px}.qr-placeholder p{font-size:12px;color:var(--muted);margin:9px 0 0;max-width:230px}#pairing-qr{width:100%;max-width:300px;aspect-ratio:1;object-fit:contain;border-radius:9px;background:#fff;margin:22px 0}.pairing-instructions{padding:15px 0}.pairing-instructions h2{font-size:30px;letter-spacing:-1px}.steps{list-style:none;padding:0;counter-reset:step}.steps li{counter-increment:step;position:relative;padding-left:38px;margin:23px 0}.steps li::before{content:counter(step);display:grid;place-items:center;position:absolute;left:0;top:0;width:25px;height:25px;background:var(--accent-soft);border:1px solid var(--border);border-radius:50%;font-size:11px;color:var(--accent);font-weight:700}.steps strong{font-size:12px}.steps p{font-size:11px;color:var(--muted);margin:4px 0 0}.pairing-trust{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-top:22px}.pairing-trust p{margin-bottom:0}.pairing-trust .button{flex-shrink:0}details summary{font-size:12px;font-weight:600;color:var(--accent);padding:10px 0}details textarea{font:11px/1.5 ui-monospace,Consolas,monospace;margin:5px 0 10px}.diagnostic-list{margin:20px 0}.diagnostic-list>div{display:grid;grid-template-columns:110px minmax(0,1fr);gap:12px;padding:10px 0;border-bottom:1px solid var(--border)}dt{color:var(--muted);font-size:12px}dd{margin:0;font-size:12px;overflow-wrap:anywhere}.remediation{margin-top:22px}.remedy-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px;margin:20px 0}.remedy-grid h3{font-size:13px}.remedy-grid p{font-size:12px;color:var(--muted)}footer{max-width:1370px;margin:0 auto;padding:0 38px 24px;display:flex;justify-content:space-between;gap:15px;font-size:10px;color:var(--muted)}dialog{border:1px solid var(--border);border-radius:20px;padding:28px;max-width:480px;width:calc(100% - 32px);background:var(--surface);color:var(--text);box-shadow:0 25px 100px #0004}dialog::backdrop{background:#17182685;backdrop-filter:blur(3px)}dialog h2{font-size:23px}dialog p,dialog ul{font-size:13px;color:var(--muted);overflow-wrap:anywhere}dialog ul{padding-left:20px}dialog .actions{justify-content:flex-end;margin-top:25px}.dialog-icon{display:grid;place-items:center;color:var(--bad);background:var(--bad-bg);width:42px;height:42px;border-radius:12px;margin-bottom:16px}
@media(prefers-color-scheme:dark){:root{--bg:#20212b;--surface:#292a36;--text:#e9e6f2;--muted:#b2afc1;--border:#3a3949;--accent:#b39af6;--accent-hover:#9c82e5;--accent-soft:#393046;--hero-bg:#302c42;--hero-text:#d0bffa;--good:#9ad5bc;--good-bg:#294037;--warn:#e8c385;--warn-bg:#40382b;--bad:#f1a3b6;--bad-bg:#422d38;--shadow:none}.button.primary{color:#241d37}.button.danger{color:#2a1821}.hero-art{color:#a597c7}.button.danger:hover:not(:disabled){background:#e18da5}}
@media(min-width:1550px){.shell{grid-template-columns:256px minmax(0,1fr)}.sidebar{padding-left:23px;padding-right:23px}}
@media(max-width:1100px){.shell{grid-template-columns:205px minmax(0,1fr)}.topbar{padding:0 26px}main{padding:28px 26px}footer{padding-left:26px;padding-right:26px}.hero{padding:28px}.hero h2{font-size:32px}.session-card{grid-template-columns:auto minmax(0,1fr)}.session-card .actions{grid-column:2;max-width:none;justify-content:flex-start}.two-column{grid-template-columns:1fr}.form-card{max-width:none}.settings-card{gap:24px;grid-template-columns:minmax(0,.7fr) minmax(0,1fr)}.pairing-card{gap:23px;padding:24px}.pairing-visual{padding:15px}.remedy-grid{grid-template-columns:1fr;gap:8px}}
@media(max-width:760px){.shell{display:block}.sidebar{position:sticky;z-index:5;height:auto;padding:13px 15px 10px;box-shadow:0 5px 20px #0001}.brand{padding:0 7px 12px;font-size:23px;gap:9px}.brand-mark{width:32px;height:32px;border-radius:9px}.brand-mark svg{width:25px;height:25px}.brand-caption{font-size:8px;display:inline-block;margin-left:13px;letter-spacing:1.3px}.nav-label,.sidebar-bottom{display:none}nav{flex-direction:row;overflow-x:auto;gap:3px;padding:2px 1px 6px}.nav-button{width:auto;flex-shrink:0;padding:9px 11px;gap:7px;font-size:12px}.nav-button svg{width:16px;height:16px}.nav-button[aria-current=page]{box-shadow:inset 0 -2px #bba4fa}.topbar{height:auto;min-height:60px;padding:12px 20px}.breadcrumb{font-size:8px;letter-spacing:1px}.breadcrumb span{padding:0 4px}.toolbar{gap:7px}.toolbar .badge{font-size:9px}.toolbar .button{font-size:10px;padding:7px 9px}main{padding:24px 20px}.page-heading{align-items:start;gap:10px;margin-bottom:23px}h1{font-size:29px}.page-heading .muted{font-size:12px}.device-chip{font-size:10px;max-width:130px;padding:7px 9px}.hero{grid-template-columns:minmax(0,1fr) minmax(100px,.5fr);padding:24px;gap:10px}.hero h2{font-size:29px}.hero p:not(.eyebrow){font-size:12px}.hero-art svg{height:150px}.orbit{width:160px;height:160px}.orbit-two{width:210px;height:210px}.metric-grid{gap:10px}.metric{padding:15px 13px}.metric span{font-size:10px}.metric strong{font-size:27px}.metric small{font-size:9px}.section-heading .small{font-size:10px}.service-grid{gap:14px}.card{padding:20px}.service .actions{gap:7px}.service .actions .button{padding:8px 10px;font-size:11px}.settings-card{grid-template-columns:1fr;gap:14px}.settings-intro .icon-tile{float:left;margin-right:12px}.settings-intro h2{padding-top:7px}.settings-intro p{clear:both}.pairing-card{grid-template-columns:1fr;gap:20px}.pairing-visual{padding:22px}.pairing-instructions{padding:0}.pairing-instructions h2 br{display:none}.pairing-trust{align-items:start;flex-direction:column;gap:15px}.save-bar{align-items:start}.save-bar>.small{max-width:160px}.operation{flex-wrap:wrap}.operation>div{flex-basis:70%}footer{padding:0 20px 22px;font-size:9px}.list-toolbar{flex-wrap:wrap}.search-field{flex-basis:100%;max-width:none}.filter-field select{height:40px}}
@media(max-width:520px){.breadcrumb{display:none}.topbar{justify-content:flex-end;padding:10px 16px;min-height:52px}main{padding:21px 16px}.device-chip{max-width:100px}.hero{grid-template-columns:1fr;padding:23px}.hero-art{display:none}.hero h2{font-size:31px}.hero .actions{gap:8px}.metric-grid{gap:7px}.metric{padding:13px 10px}.metric span{font-size:9px}.metric small{line-height:1.5}.service-grid{grid-template-columns:1fr}.session-card{gap:11px;padding:18px}.session-card .icon-tile{width:30px;height:30px}.session-card .actions{grid-column:1/-1}.session-card h3{font-size:14px}.root-fields{grid-template-columns:1fr}.save-bar{flex-direction:column}.save-bar>.small{max-width:none}.save-bar .actions{width:100%;justify-content:flex-end}.pairing-toolbar{align-items:start;flex-direction:column}.pairing-toolbar>div{width:100%}.pairing-toolbar select{width:100%}.pairing-card{padding:18px}.section-heading{flex-wrap:wrap}footer{padding:0 16px 21px;flex-wrap:wrap}.diagnostic-list>div{grid-template-columns:95px minmax(0,1fr)}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
.art-note{color:var(--hero-text)}.launch-card{margin-bottom:22px}.launch-card h2{font-size:17px;margin-bottom:6px}.launch-fields{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr) minmax(0,1fr) auto;gap:13px;align-items:end}.launch-fields label{font-size:11px}.launch-fields select{width:100%}.launch-fields .button{min-height:43px}@media(max-width:1100px){.launch-fields{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:520px){.launch-fields{grid-template-columns:1fr}}
`;
