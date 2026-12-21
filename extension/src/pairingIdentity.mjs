// SPDX-License-Identifier: Apache-2.0
//
// Persisted pairing identity: ~/.weft/pairing-identity.json — Station's channelId, keypair and the
// ONE trusted phone key. The same identity is reused across Station runs so a paired phone
// reconnects without rescanning; `weft pair --new-phone` replaces it.
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { exportKeyPair, generateKeyPair, importKeyPair, randomChannelId } from "@aasis21/weft-shared";
import { weftHome } from "./weftHome.mjs";

const STORE_FILE = "pairing-identity.json";

function storePath(baseDir) {
  return join(weftHome(baseDir), STORE_FILE);
}

function ensureDir(baseDir) {
  const dir = weftHome(baseDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort on Windows.
  }
  return dir;
}

function writeIdentityFile(record, { baseDir } = {}) {
  const dir = ensureDir(baseDir);
  const file = join(dir, STORE_FILE);
  const tmp = join(dir, `.${STORE_FILE}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort on Windows.
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // best-effort on Windows.
  }
}

/** Inspect saved trust without importing or creating private key material. */
export function readSavedPairing({ baseDir } = {}) {
  try {
    const record = JSON.parse(readFileSync(storePath(baseDir), "utf8"));
    if (!record || typeof record.channelId !== "string" || !record.channelId.trim() || !record.privateKeyJwk ||
        typeof record.privateKeyJwk !== "object" || Array.isArray(record.privateKeyJwk) ||
        record.peerPublicKeyB64 != null && typeof record.peerPublicKeyB64 !== "string") {
      return { paired: null, state: "unavailable" };
    }
    return { paired: typeof record.peerPublicKeyB64 === "string" && !!record.peerPublicKeyB64,
      state: "available" };
  } catch (error) {
    return error.code === "ENOENT" ? { paired: false, state: "available" }
      : { paired: null, state: "unavailable" };
  }
}

/** Read the persisted identity and import its key for pairing.
 * The stored peer key supports automatic reconnection before a fresh phone hello arrives. */
export async function loadPersistedIdentity({ baseDir } = {}) {
  try {
    const raw = readFileSync(storePath(baseDir), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed?.channelId || !parsed.privateKeyJwk) return null;
    const keyPair = await importKeyPair({ privateKeyJwk: parsed.privateKeyJwk });
    return {
      channelId: parsed.channelId,
      keyPair,
      everConnected: parsed.everConnected === true,
      peerPublicKeyB64: typeof parsed.peerPublicKeyB64 === "string" ? parsed.peerPublicKeyB64 : null,
      peerEndpoint: typeof parsed.peerEndpoint === "string" ? parsed.peerEndpoint : null,
    };
  } catch {
    return null;
  }
}

/** Load the persisted identity, minting and saving one on first use. Every subsequent call (any
 * process, any run) returns the exact same channelId + keypair until cleared/rotated. */
export async function getOrCreatePersistedIdentity({ baseDir } = {}) {
  const existing = await loadPersistedIdentity({ baseDir });
  if (existing) return existing;
  const keyPair = await generateKeyPair();
  const { publicKeyB64, privateKeyJwk } = await exportKeyPair(keyPair);
  const channelId = randomChannelId();
  writeIdentityFile({ channelId, publicKeyB64, privateKeyJwk, everConnected: false }, { baseDir });
  return { channelId, keyPair, everConnected: false, peerPublicKeyB64: null };
}

/** Force a new persisted channelId + keypair (`weft pair --new-phone`) — e.g. if a device/QR may
 * have leaked. Any phone paired against the old identity will need to rescan, so this always
 * resets everConnected (and the remembered peer key) back to unset. */
export async function rotatePersistedIdentity({ baseDir } = {}) {
  const keyPair = await generateKeyPair();
  const { publicKeyB64, privateKeyJwk } = await exportKeyPair(keyPair);
  const channelId = randomChannelId();
  writeIdentityFile({ channelId, publicKeyB64, privateKeyJwk, everConnected: false }, { baseDir });
  return { channelId, keyPair, everConnected: false, peerPublicKeyB64: null };
}

/** Remember the phone that bound to the CURRENT identity: its public key and the endpoint (address)
 * it reached Station on, so Station can tell when that phone needs the new address. No-op when the
 * channelId has since rotated out from under the caller. */
export function markPersistedIdentityConnected(channelId, peerPublicKeyB64, { baseDir, endpoint = null } = {}) {
  try {
    const file = storePath(baseDir);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed?.channelId !== channelId) return;
    const peerEndpoint = typeof endpoint === "string" ? endpoint : parsed.peerEndpoint ?? null;
    if (parsed.everConnected === true && parsed.peerPublicKeyB64 === peerPublicKeyB64 && parsed.peerEndpoint === peerEndpoint) return;
    writeIdentityFile({ ...parsed, everConnected: true, peerPublicKeyB64, ...(peerEndpoint ? { peerEndpoint } : {}) }, { baseDir });
  } catch {
    // Not persisted (ephemeral mode) or unreadable — nothing to mark.
  }
}

/** Forget the trusted phone (it asked to be forgotten): the next phone must scan a fresh QR. */
export function forgetPersistedPeer(channelId, { baseDir } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(storePath(baseDir), "utf8"));
    if (parsed?.channelId !== channelId) return;
    const { peerPublicKeyB64: _forgotten, peerEndpoint: _endpoint, ...rest } = parsed;
    writeIdentityFile({ ...rest, everConnected: false }, { baseDir });
  } catch {
    // Not persisted or unreadable — nothing to forget.
  }
}

/** Remove the persisted identity file entirely (e.g. when switching back to ephemeral mode). */
export function clearPersistedIdentity({ baseDir } = {}) {
  try {
    unlinkSync(storePath(baseDir));
  } catch {
    // Already absent — nothing to clear.
  }
}
