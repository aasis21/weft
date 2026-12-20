# Weft pairing handshake

[Documentation handbook: pairing and recovery](https://aasis21.github.io/weft/#pairing)

How the phone pairs with a laptop's Station and establishes an end-to-end encrypted
channel without transmitting the resulting key.

## Pair once with Station

Weft 0.3 pairs the phone with **Station**, the laptop's one background process, not with
individual Copilot sessions. There is no per-session QR, `/weft` pairing or session
takeover any more.

1. Run `weft start` (or open Control Center with `weft` and choose **Start Station**).
   The first start prints a QR; `weft pair` or Control Center's **Pairing** page shows it
   again while no phone is paired.
2. Scan it with the phone camera or the Weft app. The QR is a link to
   `https://useweft.netlify.app/pair#…`; see [Pairing links](#pairing-links-sharedpairinglinkmjs).
3. Done. Station stores one trusted phone key in `~/.weft/pairing-identity.json`. The
   phone reconnects by itself after restarts, sleep and network changes; no new scan is
   needed.

Every Copilot session on the laptop dials Station over a local pipe, and Station carries
all of them on that one encrypted channel. Which sessions the phone sees is decided by the
phone access policy (Control Center → **Phone access**, or `/weft show` and `/weft hide` in
a session).

**Upgrading from 0.2.x:** 0.3.0 is not compatible with 0.2.x on either end. After
updating the laptop and the phone, pair once more with Station's QR. Earlier session
pairings no longer work.

## Replace or revoke the phone

One phone is trusted at a time. A claimed QR is not an invitation for another phone.

- **New phone, new browser profile, or cleared app storage:** run
  `weft start --new-device` (alias `--rotate-pairing`), or choose **Replace paired phone**
  in Control Center. Station stops, gets a new identity, starts again and shows a fresh QR.
  The old phone can no longer connect. Transcripts deleted from phone storage are not
  restored.
- **QR or phone may be exposed:** the same command. `weft rotate-pairing` only replaces the
  stored identity; restart Station afterwards (`weft stop`, `weft start`) so it stops using
  the old identity in memory, then scan the new QR.
- **Forgotten from the phone:** when the phone asks Station to forget it
  (`forget_device`), Station drops that trust and shows a new QR.
- **New address (`needs-new-qr`, or a changed transport):** when Station had to create a new
  Dev Tunnel, or you switched transport, the paired phone cannot find it. `weft pair` and
  Control Center → Pairing then show a QR with the new address even though a phone is trusted.
  Scan it with the paired phone: Station's gate accepts that phone's key, so it keeps its
  pairing, and Station clears `needs-new-qr` once the phone reconnects on the new address.
## Why a handshake is needed

Weft encrypts every payload with an **AES-256-GCM session key** derived via **ECDH
(P-256)**. ECDH needs *both* parties' public keys:

```
sharedSecret = ECDH(laptop.privateKey, phone.publicKey)
             = ECDH(phone.privateKey,  laptop.publicKey) // same value
provisional = HKDF-SHA256(sharedSecret, phoneNonce)
sessionKey  = HKDF-SHA256(sharedSecret, phoneNonce + laptopChallenge)
```

The QR code carries the **laptop's public key**. The phone therefore still has to
deliver **its** public key back to the laptop before the laptop can derive the key.
That return trip is the handshake.

Public keys, nonces, and the laptop challenge are not secrets. The bearer proof and
acknowledgement are encrypted, and everything after pairing goes through
`SecureChannel` (ciphertext only).

## The exchange

```
  Laptop (Station)                           Phone (mobile app)
  ----------------                           ------------------
  persisted keyPair + channelId              generateKeyPair()
  show QR: { channel, pub, transport, token, expiry } ─scan─► parsePairingPayload()
  listenForPeers():                                  sayHello():
    subscribe "pair"                                   provisional = HKDF(ECDH(...), phoneNonce)
    connect()                                          connect()
                              ◄── hello {pub, phoneNonce} ─────────
    challenge = random()
                              ─── challenge {phoneNonce, challenge} ►
                              ◄── encrypted proof {challenge, token?}
    verify current private-key possession
    atomically claim unexpired token
    key = HKDF(ECDH(...), phoneNonce + challenge)
    publish encrypted, challenge-bound ack ───────►   validate encrypted ack
    => { key, peer }                                   => { key }
  new SecureChannel({transport,key})         new SecureChannel({transport,key})
  bind the one phone channel                 send station hello, receive snapshot
```

Both ends now hold the identical fresh `key`. Application messages are encrypted
envelopes whose ciphertext authenticates a stream id, monotonic sequence number, and
the typed Weft message.

## API (`@aasis21/weft-shared`, `shared/pairing.mjs`)

| Function | Side | Purpose |
|---|---|---|
| `buildPairingPayload({ channelId, publicKeyB64, transport })` | laptop | QR JSON with the channel, laptop public key, relay descriptor, and 10-minute bearer grant |
| `parsePairingPayload(stringOrObj)` | phone | validate and extract the channel, key, pairing kind, relay descriptor, grant, expiry, and optional app version |
| `createPairingGate(...)` | laptop | expire an unclaimed grant and atomically bind its first successful claim to one phone public key |
| `listenForPeers({ transport, keyPair, pairingGate, onPeer, ... })` | laptop (Station) | answer every hello with a fresh challenge, validate the encrypted grant/private-key proof, derive a challenge-scoped key per connection, and send an encrypted acknowledgement (`waitForPeer` is the one-shot form) |
| `sayHello({ transport, keyPair, peerPublicKeyB64, pairingToken, ... })` | phone | answer the laptop challenge with an encrypted proof, derive the challenge-scoped key, and validate the acknowledgement |

Reserved transport events are `pair.hello`, `pair.challenge`, `pair.proof`, and
`pair.ack`. The hello and challenge expose only public keys/nonces and sender/device
identity fields. The bearer/private-key proof and acknowledgement are encrypted and
bound to both fresh values. Replaying a captured hello cannot recreate an old session key.

Pairing payload version 2 advertises this flow. Station's QR uses pairing kind `listener`;
the `session` kind belonged to per-session pairing, which 0.3.0 removed. After pairing,
Station and phone speak Station protocol v4 (`shared/stationProtocol.mjs`). A 0.2.x phone
or laptop cannot use it, so both ends must run 0.3.0.

## Pairing links (`shared/pairingLink.mjs`)

The QR text is a link, not raw JSON:
`https://useweft.netlify.app/pair#v3.<base64url(payload JSON)>`. A phone camera opens it in
the Android app (App Link, verified by `/.well-known/assetlinks.json`) or the web app. The
payload is a bearer grant, so it lives only in the URL fragment, which browsers never send to
a server; the web `/pair` route reads the fragment and immediately clears it with
`history.replaceState`. In-app **Scan** and **Paste** accept the link or the raw payload JSON
(`decodePairingInput`). A link version the phone doesn't know shows "This code needs a newer
Weft". The laptop builds links from `WEFT_INSTALL_BASE` (default
`https://useweft.netlify.app`), the same origin the installers use. **Copy pairing code** on
Control Center's Pairing page gives the same link, which works opened on the phone or pasted
into the app.

A worked, runnable example lives in `shared/test/pairing.test.mjs`.

## Transport ordering note

`listenForPeers`/`waitForPeer`/`sayHello` register their handler **before** calling
`transport.connect()`. This matters on the real Supabase Broadcast transport, where
`channel.on(...)` listeners must be registered before `channel.subscribe(...)`. The
in-process `LocalTransport` (harness, tests, mobile demo) has no such constraint.

`SupabaseTransport` is subscribe-order independent — it registers
a single catch-all broadcast listener at channel creation and dispatches to per-event
handlers from an in-memory map. Station can therefore register its `SecureChannel`
handlers after the pairing listener has connected without losing events.

## Security boundary

See [`security.md`](./security.md). In short: the QR is a **bearer credential** —
anyone who can read it (and reach the channel) can race to claim it while its bearer
grant remains valid. It contains the channel id, laptop public key, pairing kind, relay
descriptor, grant, expiry, and optional app version; a Supabase descriptor also contains
its client-safe anon key. The grant expires after 10 minutes and becomes bound to the
first successfully paired phone key. Treat it like a glance-only password. While no phone
is paired, Station replaces the expired grant with a new one, so `weft pair` and Control
Center always show a current QR.
