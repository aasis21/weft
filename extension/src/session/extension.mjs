// SPDX-License-Identifier: Apache-2.0
//
// Weft inside one Copilot session (CLI or Copilot app). The session never talks to the phone
// directly: it dials Station over the local pipe (stationClient.mjs) and Station decides whether
// the phone sees it (phone access policy). The phone relay (phoneRelay.mjs) is bound only while
// the phone is connected and this session is visible.
//
//   /weft            show this session on the phone (same as /weft show)
//   /weft show|hide  pin or hide this session in the phone access policy
//   /weft status     Station and phone connection as seen from this session
import { attachRelay } from "./phoneRelay.mjs";
import { connectSessionToStation } from "./stationClient.mjs";
import { createWorkspaceView } from "./workspaceView.mjs";
import { resolveVersion } from "../version.mjs";
import { appendStationLog } from "../stationLog.mjs";
import { weftHome } from "../weftHome.mjs";

const SESSION_STATE = Symbol.for("weft.session.v3");
const RELOAD_IDLE_CHECK_MS = 5_000;

/** Whether a turn is in flight: true, false, or null when this Copilot cannot tell. */
async function readSessionBusy(session) {
  const metadata = session?.rpc?.metadata;
  try {
    if (typeof metadata?.activity === "function") {
      const activity = await metadata.activity();
      if (typeof activity?.hasActiveWork === "boolean") return activity.hasActiveWork;
    }
  } catch {
    // fall through
  }
  try {
    if (typeof metadata?.isProcessing === "function") {
      const processing = await metadata.isProcessing();
      return Boolean(processing && (typeof processing === "object" ? processing.isProcessing : processing));
    }
  } catch {
    // unknown
  }
  return null;
}

/**
 * Reload Weft in this session (after `weft update`). With `whenIdle`, wait until no turn is in
 * flight so a reload never cuts a turn off; a session that cannot report activity is left alone.
 */
function createReloader(session, { setTimer = (fn, ms) => setTimeout(fn, ms) } = {}) {
  let waiting = false;
  return async function reload({ whenIdle = true } = {}) {
    const run = session.rpc?.extensions?.reload;
    if (typeof run !== "function" || waiting) return;
    const reloadNow = () => Promise.resolve().then(() => run.call(session.rpc.extensions)).catch(() => {});
    if (!whenIdle) return reloadNow();
    waiting = true;
    const check = async () => {
      const busy = await readSessionBusy(session);
      if (busy === false) {
        waiting = false;
        await reloadNow();
      } else if (busy === true) {
        const timer = setTimer(check, RELOAD_IDLE_CHECK_MS);
        timer?.unref?.();
      } else {
        waiting = false;
      }
    };
    await check();
  };
}

function shutdownReason(event) {
  return event?.data?.shutdownType ?? event?.data?.errorReason ?? "session_end";
}

/** Diagnostics from a session process land in the shared station.log (sanitized, opt-out). */
function sessionDiagnostics(baseDir) {
  return (event, fields = {}, level = "info") => {
    appendStationLog(`session.${event}`, fields, { level, baseDir: weftHome(baseDir) });
  };
}

function describeState(state) {
  if (!state.stationConnected) {
    return "Weft Station is not running on this laptop. Start it with `weft start` or from Weft Control Center; this session connects automatically.";
  }
  const phone = state.phoneConnected ? "Your phone is connected." : "Your phone is not connected right now.";
  const visibility = state.visible
    ? "This session is visible on the phone."
    : "This session is hidden from the phone. Run /weft show to show it.";
  return `Weft Station is running. ${phone} ${visibility}`;
}

/**
 * Join the Copilot session and connect it to Station. Returns { sessionId, close(reason) }.
 * A previous instance in the same process (extension reload) is closed first.
 */
export async function startWeftSession({
  joinSession,
  env = process.env,
  scope = globalThis,
  baseDir,
  connect = connectSessionToStation,
  attach = attachRelay,
  pipeOptions,
} = {}) {
  if (typeof joinSession !== "function") throw new Error("joinSession is required");
  const launchToken = typeof env.WEFT_LAUNCH_TOKEN === "string" && env.WEFT_LAUNCH_TOKEN ? env.WEFT_LAUNCH_TOKEN : null;
  // The token identifies exactly this launch; children of the session must not inherit it.
  delete env.WEFT_LAUNCH_TOKEN;
  const log = sessionDiagnostics(baseDir);

  let relay = null;
  let station = null;
  let workspace = null;
  let session = null;

  async function workspaceView() {
    if (!workspace) {
      workspace = createWorkspaceView({
        session,
        requestPermission: (argumentsValue) => session.rpc.tools.execute({ name: "weft_workspace_access", arguments: argumentsValue }),
      }).catch((error) => {
        workspace = null;
        throw error;
      });
    }
    return workspace;
  }

  async function handleWeftCommand(context = {}) {
    const action = String(context.args ?? "").trim().toLowerCase() || "show";
    if (action === "status") return describeState(station?.state() ?? { stationConnected: false });
    if (action !== "show" && action !== "hide") return "Usage: /weft [show|hide|status]";
    const visible = action === "show";
    if (!station?.setVisible(visible)) {
      return "Weft Station is not running, so the phone access setting was not changed. Start it with `weft start`, then run this again.";
    }
    return visible
      ? "This session is now shown on your paired phone (pinned in phone access)."
      : "This session is now hidden from your phone.";
  }

  session = await joinSession({
    streaming: true,
    tools: [{
      name: "weft_workspace_access",
      description: "Authorize one read-only workspace request from your paired Weft phone. Does not return file content or change files. Only handles requests already pending in Weft.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          requestId: { type: "string" },
          action: { type: "string", enum: ["list", "changes", "open", "diff"] },
          path: { type: "string" },
          scope: { type: "string", enum: ["workspace", "touched"], description: "For listing requests, identifies the current-folder or agent-touched tree." },
        },
        required: ["requestId", "action", "path"],
      },
      handler: async (args) => (await workspaceView()).grant(args),
    }],
    onPermissionRequest: async (request, invocation) => {
      if (!relay) return { kind: "user-not-available" };
      return relay.onPermissionRequest(request, invocation);
    },
    commands: [{
      name: "weft",
      description: "Show this session on your phone. Usage: /weft [show|hide|status].",
      handler: async (context) => {
        try {
          return await handleWeftCommand(context);
        } catch (error) {
          session.log?.(`Weft: ${error?.message ?? error}`, { level: "warning", ephemeral: false });
          return null;
        }
      },
    }],
  });

  const previous = scope[SESSION_STATE];
  if (previous) await previous.close("extension_reload").catch(() => {});

  const sessionId = String(session.sessionId ?? "").trim() || "unknown-session";
  const reload = createReloader(session);
  station = connect({
    identity: {
      sessionId,
      host: session.capabilities?.ui?.canvases ? "app" : "cli",
      cwd: session.cwd ?? session.workingDirectory ?? process.cwd(),
      pid: process.pid,
      version: resolveVersion(),
      launchToken,
    },
    baseDir,
    log,
    pipeOptions,
    onReload: (options) => { void reload(options); },
    // Runs even with no phone connected, e.g. the first prompt of a session started from the phone.
    onPrompt: (text) => { void relay?.submitPrompt(text); },
  });
  relay = await attach({
    session,
    workspaceView,
    log,
    onMeta: (meta) => station.updateMeta(meta),
  });
  station.setRelay(relay);
  station.start();

  let closing = null;
  async function close(reason = "session_end") {
    closing ??= (async () => {
      if (scope[SESSION_STATE]?.close === close) delete scope[SESSION_STATE];
      // A reload hands the phone to the next instance; only a real end announces channel_down.
      await relay?.stop(reason, { announce: reason !== "extension_reload" }).catch(() => {});
      await station.close(reason);
      const view = workspace;
      workspace = null;
      if (view) await view.then((value) => value.close?.()).catch(() => {});
    })();
    return closing;
  }
  scope[SESSION_STATE] = { sessionId, close };
  session.on?.("session.shutdown", (event) => {
    void close(shutdownReason(event));
  });
  return { sessionId, close, station, relay };
}

// Copilot loads this file as the extension entry. Tests import startWeftSession with
// WEFT_SESSION_AUTOSTART=0 so nothing joins a real session.
if (process.env.WEFT_SESSION_AUTOSTART !== "0") {
  const sdk = await import("@github/copilot-sdk/extension");
  await startWeftSession({ joinSession: sdk.joinSession });
}
