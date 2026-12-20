# Releases and updates

[Documentation handbook: releases and updates](https://aasis21.github.io/weft/#updates)

## Phone app

The hosted PWA at <https://useweft.netlify.app> is the primary Weft phone experience.
Install it with the browser's **Install app** or **Add to Home Screen** action. Web
updates are delivered by the browser; close and reopen the installed PWA after a new
release if the old build remains active.

Download the signed Android APK directly from
<https://github.com/aasis21/weft/releases/latest/download/weft-android.apk> (always the newest
build; the landing page links it on Android), or from the **Assets** section of the latest
[GitHub release](https://github.com/aasis21/weft/releases/latest) (`v<VERSION>`; builds up to
0.2.69 were published as `android-test-v*` prereleases). Open the APK and choose **Update**.
Every build shares one stable signing key and has an increasing version code, so updates keep
local app data and pairing. The first switch from an `android-debug-v*` APK requires
uninstalling the old app once because its signing key is different. That clears only the native
app data.

Maintainers ship with the manual
[Release](https://github.com/aasis21/weft/actions/workflows/release.yml) workflow on `main`
(`where=production`). It builds the APK without signing credentials, then verifies and signs it in a
separate `android-release` environment limited to `main`. The environment needs
`WEFT_ANDROID_KEYSTORE_B64` (the established PKCS#12 file encoded as base64) and
`WEFT_ANDROID_KEYSTORE_PASSWORD`. The key alias is `weft-android-test`. Keep a secure backup;
never commit either secret value or replace the key between releases. Bump `VERSION` before
starting a new release; a full release refuses to reuse an existing `v<VERSION>` tag.

## Laptop extension and CLI

Check without changing the installation:

```sh
weft update --check
```

Install the current hosted release:

```sh
weft update
```

The updater reads the mandatory bundle set from the published release manifest, then
stages and validates every bundle and the usage skill against their SHA-256 checksums
before replacing them in one transaction. This also repairs a same-version installation
when an older updater omitted a newly introduced bundle or a required file is missing or
corrupt. It does not remove or overwrite `~/.weft/` configuration, the phone access policy,
logs, or persistent pairing material. When Station is running an older version, `weft update`
restarts it on the new one, and open Copilot sessions connected to Station reload Weft once
idle. Restart any session that does not (for example one still on 0.2.x).

Updating from 0.2.x to 0.3.0 needs one new pairing: 0.3.0 is not compatible with 0.2.x on
either end. Update the phone too, then scan Station's QR again.

An ordinary update does not require fresh pairing. Do not use `weft clean-install`
to update: that command deletes configuration and pairing data as well as code.

## Compatibility check

Open **Settings → About** in the phone app. It shows the phone build and the version
reported by each paired laptop. When Weft highlights a mismatch, update the laptop,
restart it, and reload the PWA before deeper troubleshooting. A mismatch is a useful
diagnostic signal, not a guarantee that the protocol is incompatible.

## Release notes and provenance

- GitHub releases: <https://github.com/aasis21/weft/releases>
- Changelog: [`../CHANGELOG.md`](../CHANGELOG.md)
- Hosted release manifest: <https://useweft.netlify.app/release-manifest.json>
- Source repository: <https://github.com/aasis21/weft>

The hosted release manifest declares the mandatory install bundle set consumed by
`weft install`, `weft update`, release verification, and same-version repair.
A commit on `main`, a GitHub release archive, and the hosted deployment are distinct:
code is available to installed clients only after the hosted release is published.
The documentation site on GitHub Pages is deployed separately from the web app, only when
the manual **Docs** workflow (`.github/workflows/docs.yml`) is run; pushes to `main` do not
publish it.
