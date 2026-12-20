// SPDX-License-Identifier: Apache-2.0
//
// Is the phone here, and is it in use? Two clocks, both driven by phone frames:
//
//   presence  connected from the moment the phone binds until its transport reports a disconnect
//             or nothing arrives for PHONE_SILENCE_MS (three missed background pings). Sessions
//             stream to the phone only while it is present.
//   lease     every phone frame extends it to now + LEASE_MS. An expired lease lets the network
//             layer idle (slower heartbeats and checks); a fresh frame wakes it again.
//
// One timer per clock, re-armed only when it fires, so a busy phone costs no timer churn.
import { STATION_TIMING } from "@aasis21/weft-shared";

export function createPhonePresence({
  silenceMs = STATION_TIMING.PHONE_SILENCE_MS,
  leaseMs = STATION_TIMING.LEASE_MS,
  onPresenceChange = () => {},
  onLeaseChange = () => {},
  now = Date.now,
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  let connected = false;
  let lastFrameAt = null;
  let leaseUntil = 0;
  let leaseActive = false;
  let silenceTimer = null;
  let leaseTimer = null;

  const notify = (fn, value) => {
    try {
      fn(value);
    } catch {
      // observers are best-effort
    }
  };

  function armSilence() {
    if (silenceTimer || !connected) return;
    const wait = Math.max(0, lastFrameAt + silenceMs - now());
    silenceTimer = setTimer(() => {
      silenceTimer = null;
      if (!connected) return;
      if (now() - lastFrameAt >= silenceMs) setConnected(false);
      else armSilence();
    }, wait);
  }

  function armLease() {
    if (leaseTimer || !leaseActive) return;
    leaseTimer = setTimer(() => {
      leaseTimer = null;
      if (now() >= leaseUntil) {
        leaseActive = false;
        notify(onLeaseChange, false);
      } else armLease();
    }, Math.max(0, leaseUntil - now()));
  }

  function setConnected(value) {
    if (connected === value) return;
    connected = value;
    if (!value && silenceTimer) {
      clearTimer(silenceTimer);
      silenceTimer = null;
    }
    notify(onPresenceChange, value);
  }

  function touch() {
    lastFrameAt = now();
    leaseUntil = lastFrameAt + leaseMs;
    if (!leaseActive) {
      leaseActive = true;
      notify(onLeaseChange, true);
    }
    armLease();
  }

  return {
    /** A phone completed the pairing handshake. */
    bind() {
      touch();
      setConnected(true);
      armSilence();
    },
    /** Any frame from the phone (station, session or device topic). */
    frame() {
      touch();
      if (!connected) setConnected(true);
      armSilence();
    },
    /** The transport says the phone is gone. */
    disconnect() {
      setConnected(false);
    },
    get connected() {
      return connected;
    },
    get lastFrameAt() {
      return lastFrameAt;
    },
    get leaseActive() {
      return leaseActive;
    },
    get leaseUntil() {
      return leaseActive ? leaseUntil : null;
    },
    stop() {
      if (silenceTimer) clearTimer(silenceTimer);
      if (leaseTimer) clearTimer(leaseTimer);
      silenceTimer = null;
      leaseTimer = null;
      connected = false;
    },
  };
}
