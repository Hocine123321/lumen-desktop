# Lumen Compiler Workflows and Release Pipeline

This document covers the GitHub Actions workflows that compile, test, sign, package, release, and update Lumen for Linux.

## Goals

- Every push and pull request is checked without secrets.
- Every push to `main` produces downloadable, signed Linux x64 `.AppImage` and `.deb` files with checksums, provenance, and commit-derived release notes.
- Every new commit on `main` publishes a new signed GitHub Release with an automatically incremented minor version (`0.2.0`, `0.3.0`, …). A manual `v*` tag still publishes a release for that tag; tags containing `-` are beta pre-releases.
- The release job refuses to publish when the tag and `package.json` version disagree.
- Stable and beta update channels support staged rollout, rollback, signed What's New release notes, persisted update history, and a post-update health check without ever updating during an active session.
- No private Actions minutes are required; the main repo is public.
- No OpenAI models, keys, or packages are involved in any workflow.

## Workflow map

| Workflow | Trigger | Runner jobs | Output | Side effects |
|---|---|---|---|---|
| `ci.yml` | Push to `main`, pull request | Typecheck, unit tests, build, fixture Electron e2e, real X11 capture + OCR + `xdotool` e2e under Xvfb + openbox + `dbus-run-session` | `lumen-e2e-results` artifacts | None |
| `linux-packages.yml` | Push to `main`, `workflow_dispatch` | Typecheck, unit tests, AppImage + deb build, signing, checksums, provenance, attestation | Signed installers and metadata artifact | None |
| `release.yml` | Push to `main` or a `v*` tag | Auto-version bump, version gate, typecheck, unit tests, build, signing, provenance, attestation, release upload | GitHub Release assets | Commits the package version bump, then publishes or updates `updates/<channel>.json` on `main` |
| `channel.yml` | Manual `workflow_dispatch` | Download signed release assets, verify signatures, build a signed channel manifest | Channel manifest | Commits `updates/<channel>.json` to `main` |

Only `Hocine123321/lumen-desktop` runs the jobs. The former `lumen-desktop-ci` mirror keeps the same code but skips its jobs, so there are no duplicate runs or billing failures.

## `ci.yml` — the verification compiler

It runs typecheck, unit tests, build, fixture Electron e2e, and real X11 e2e under Xvfb + openbox + `dbus-run-session`.

The real X11 suite covers continuous screen capture; OCR targeting of a Tk target dialog; read-only and dry-run modes leaving the real target untouched; approval approve and deny paths; a real GTK dialog click with OCR/accessibility fallback; real `xdotool` clicks and typing; and DOM verification of the scratch field.

Unit tests include the release signing script (`--notes-file`, carry-forward notes, overrides), release note generation from a temporary git repository (filtering, fallback, truncation), the automatic version bump script, update manifest/rollout logic, and the update manager (signed manifest checks, release metadata and lastFeed persistence, checksum/signature failure, install/backup, rollback, history ordering/cap/migration, session pause, auto-update waiting, and post-update health-check rollback). Fixture e2e includes a local signed update feed that verifies a manifest, shows What's New in Settings and the Product Updates center, dismisses the Session banner, pauses during an active session, installs a signed AppImage into a temporary target, rolls back, and verifies one-click install & restart with history.

## Signing, checksums, and provenance

`scripts/sign-release.mjs` is run after `pnpm dist:linux` by both package and release workflows.

Persistent signing: set the repository secret `LUMEN_SIGNING_PRIVATE_KEY` to a PKCS#8 Ed25519 private key PEM. If the secret is absent, the workflow generates an ephemeral Ed25519 key for that run and publishes its public key with the release. The signing key ID is `sha256:` plus the first 16 hex characters of the SHA-256 of the SPKI public key.

Normal mode writes to `release/`:

| File | Purpose |
|---|---|
| `Lumen-x86_64.AppImage` | Portable Linux x64 executable |
| `Lumen-x86_64.AppImage.sig` | Base64 Ed25519 signature of the AppImage bytes |
| `lumen_amd64.deb` | Debian/Ubuntu x64 package |
| `lumen_amd64.deb.sig` | Base64 Ed25519 signature of the deb bytes |
| `SHA256SUMS.txt` | `sha256sum`-compatible checksums for both installers |
| `SHA256SUMS.txt.sig` | Ed25519 signature of `SHA256SUMS.txt` |
| `provenance.json` / `provenance.json.sig` | Build provenance: repo, workflow, run, commit, tag, signer, artifact hashes/signatures |
| `lumen-release-public.pem` | Public key for the artifact signer |
| `stable.json` or `beta.json` | Signed channel manifest for the app updater |
| `latest-linux.yml` | electron-builder metadata |

Both workflows also create a GitHub Artifact Attestation (`actions/attest-build-provenance@v4`) over the installers, checksums, and provenance (`id-token: write`, `attestations: write`).

### Channel manifest

The channel manifest is signed with Ed25519 over a canonical JSON payload. It lists:

- `channel` (`stable` or `beta`), `version`, `tag`, `publishedAt`;
- `rolloutPercent` (staged rollout percentage);
- `rollback` (true when the channel points backward to recover from a bad release);
- `notes` (commit-derived release notes from `scripts/generate-release-notes.mjs`, or manual channel notes; max 4000 characters);
- `artifactPublicKeyPem` / `artifactKeyId` (the key that verifies artifact signatures);
- `artifacts`: name, kind (`appimage`/`deb`), arch, GitHub release download URL, size, SHA-256, SHA-512, and Ed25519 signature;
- `manifestSignature`: algorithm, key ID, public key PEM, and signature.

`actions/setup-node` is used in `channel.yml`; the script has no npm dependencies.

## `release.yml` — signed GitHub Release compiler

1. On a `main` push, skip bot feed commits and commits marked `[skip release]`. Otherwise update to the latest `main`, compute the next minor version with `scripts/next-release-version.mjs` (for example `0.1.0` → `0.2.0`, `0.2.0` → `0.3.0`), commit the `package.json` version bump as `Release vX.Y.Z [skip release]`, and push it.
2. On a `v*` tag push, verify the tag against `package.json` with `scripts/check-release-version.mjs`.
3. Determine channel: a tag containing `-` is `beta`, otherwise `stable`.
4. Install, typecheck, unit test, and run `pnpm dist:linux`.
5. Generate `release/RELEASE_NOTES.md` with `scripts/generate-release-notes.mjs` from commits between the previous reachable `v*` tag and the release commit (release-bot, version, and channel commits and merges are skipped; empty history falls back to a maintenance note; capped at 4000 characters).
6. Run `scripts/sign-release.mjs` with the tag, version, channel, release commit, workflow metadata, and `--notes-file release/RELEASE_NOTES.md`; the same notes are embedded in provenance and the signed channel manifest.
7. Attest build provenance.
8. Create a draft release if missing (`--prerelease` for beta) with `--notes-file release/RELEASE_NOTES.md`, upload all signed assets with `--clobber`, and publish the draft. Stable releases become latest; beta releases stay pre-releases. Re-runs update the release body from the regenerated notes file.
9. Commit `updates/<channel>.json` to `main` so the app's default raw feed sees the new channel manifest and signed notes.

Re-running the workflow finds the existing release and re-uploads assets. The channel feed commit is skipped if the manifest is unchanged.

## `channel.yml` — stable/beta control, staged rollout, and rollback

Manual dispatch inputs:

- `channel`: `stable` or `beta`;
- `tag`: the signed release tag to publish to the channel;
- `rollout_percent`: integer `0`–`100`;
- `rollback`: `true` to publish this release as a downgrade for installs on a newer version;
- `notes`: optional channel notes; when blank, the release's generated signed notes from provenance are preserved.

The job downloads the signed release assets (`Lumen-*.AppImage`, `lumen_*.deb`, signatures, provenance, public key), runs `scripts/sign-release.mjs --from-dir ... --manifest-only`, which:

- verifies every downloaded artifact against its size, SHA-256, SHA-512, and original artifact signature;
- writes a new signed channel manifest using the chosen channel, rollout, rollback flag, and notes;
- commits it to `updates/<channel>.json` on `main`.

Use it to ramp a staged rollout (for example `25` → `50` → `100`), freeze a channel at `0`, or point stable/beta at a previous signed release with `rollback=true`.

## In-app update flow

`UpdateManager` (main process) handles:

- **Feed check**: fetches `${channel}.json` from the default raw feed or `LUMEN_UPDATE_FEED_BASE`, validates the schema, verifies the Ed25519 manifest signature, compares semantic versions (or accepts a rollback manifest), and computes the install's deterministic rollout bucket. After signature verification it stores the feed metadata (`version`, `tag`, `publishedAt`, `notes`) as `lastFeed` in `update-state.json` so What's New survives restarts and offline; unverified manifests never replace it, and channel changes clear it.
- **Staged rollout**: an install updates only when its FNV-1a bucket for install ID + channel + version is below `rolloutPercent`; rollback manifests bypass the rollout gate.
- **Session pause**: the renderer reports session activity to the main process. Install and rollback refuse while a session is active, and auto-update waits for the session to end. UI controls remain visible and show the paused state.
- **Download and verify**: downloads the selected signed artifact, checks size, SHA-256, SHA-512, and Ed25519 signature against the manifest's artifact public key.
- **AppImage install**: copies the current AppImage to `<app>.previous`, atomically replaces the AppImage with the verified one, records a pending-update marker, and asks for a restart.
- **Deb builds**: verifies and saves the `.deb` under the user data folder for installation with the package manager.
- **Post-update health check**: on the next launch the new version waits for the main window load, renderer-ready signal, and minimum uptime. Repeated failed starts or a timeout restore `<app>.previous`, record the rollback, and relaunch the previous AppImage.
- **Manual rollback**: restores the previous signed AppImage and asks for a restart.
- **History**: installs, verified deb downloads, successful health checks, and automatic/manual rollbacks are appended newest first to persisted `history` in `update-state.json` (capped at 20 entries).

Settings include `updateChannel` (`stable`/`beta`) and `autoUpdate`. Auto-update can check and install when idle; with auto-update off (and updates not disabled) Lumen still runs a check-only pass at startup so the Product indicator and What's New populate without downloading. `LUMEN_UPDATE_DISABLED=1` disables automatic checks (manual checks still work), and `LUMEN_UPDATE_NO_RELAUNCH=1` skips relaunch/quit for tests.

## Updates center and What's New

- **Product mode:** an always-visible top-bar Updates indicator opens the accessible **Updates center** dialog (Escape/backdrop close). A dismissible Session banner appears for available, paused, downloaded, restart-required, and error states with a primary action and What's New; dismissal hides only that version/phase and the indicator stays. The dialog shows status, Check for updates, one-click **Update & restart** (or **Download update** for deb), **Restart now**, **Roll back** when available, signed **What's New** release notes, persisted update history, and a shortcut to Settings → Updates.
- **Lab mode:** keeps the existing top bar (no Product indicator/banner) and adds the same What's New and History sections to Settings → Updates alongside the existing channel, auto-update, and update test controls.
- **One-click install/restart:** the renderer calls the existing install IPC, then calls restart when the state reaches `restart-required` and no session is active. `.deb` installs stop at `downloaded` with the package-manager message.
- Release notes are rendered as plain text headings/bullets/lists (no HTML injection) from the signed manifest `notes` field only; no unsigned GitHub API call is made at runtime.

## Security and permissions

- `ci.yml`: `contents: read`.
- `linux-packages.yml`: `contents: read`, `id-token: write`, `attestations: write`.
- `release.yml`: `contents: write`, `id-token: write`, `attestations: write`.
- `channel.yml`: `contents: write` (downloads the release and commits the channel feed).
- Release jobs only run in the canonical public repo.
- `LUMEN_SIGNING_PRIVATE_KEY` is optional; when set, it is passed only to the signing step. Without it, the ephemeral public key is published with the release. `LUMEN_UPDATE_PINNED_PUBLIC_KEY` can pin the expected manifest signer in the app.
- Artifacts are retained for 7 days (e2e) or 14 days (installers).

## Rollback and recovery

| Problem | Recovery |
|---|---|
| Release job fails before draft creation | Fix the workflow and re-run |
| Release upload fails midway | Re-run; existing releases are updated with `--clobber` |
| Bad release published | Dispatch **Update channel** with the previous tag, `rollback=true`, `rollout_percent=100` |
| Update rollout too broad | Dispatch **Update channel** for the same tag with a lower rollout percentage or `0` to pause |
| New AppImage fails its health check | Lumen restores `.previous` and relaunches the previous version automatically |
| User wants the previous version | Use **Roll back** in the Updates panel (AppImage installs) |
| Version mismatch | Let the release workflow bump and commit the next version, or bump `package.json` manually above the latest tag |
| Workflow needs a dry run | Use `linux-packages.yml` or `channel.yml`; stable/beta changes are explicit dispatches |

## Known gaps

- Linux x64 only; no arm64, rpm, Snap, or Flatpak packages.
- Deb auto-update downloads and verifies the package but does not invoke `dpkg`; the system package manager installs it.
- Without `LUMEN_SIGNING_PRIVATE_KEY`, signatures use an ephemeral per-run key whose public key ships with the release; set the secret for a persistent signer across releases.
- The Electron app is not debsig-signed; signatures are detached Ed25519 files/manifests plus GitHub attestations.
- No delta updates, no staged rollout by percentage of _users_ beyond the deterministic install bucket, and no server-side telemetry.
- `latest-linux.yml` is still published by electron-builder, but Lumen uses its own signed channel manifests.
- The per-commit automatic version bump and release path is exercised; the manual `v*` tag push and beta pre-release paths have not yet been exercised separately.
