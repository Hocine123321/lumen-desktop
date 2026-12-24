# Lumen

**Lumen** is a Linux desktop control harness: a bounded live screen capture and perception loop, accessibility-first semantic targeting (AT-SPI) with OCR fallback, active-window-aware UI graph resolution, verified mouse/keyboard actions, bounded automatic replanning, approval gates for send/delete, live text-only planners (Gemini 4 Neon, OpenCode Console, and custom provider profiles), Gemini Live 1 voice steering, and a scripted test mode. It uses **no OpenAI models**.

This is **Plan 1 of 2**: a proven vertical slice, not the final polished rewrite.

## What works

- Electron app for **Linux x64** with native Wayland or X11/XWayland sessions (`--ozone-platform` selected from the session; `LUMEN_FORCE_X11=1` forces X11).
- Material Design 3 dark interface with a top app bar, pill tab navigation, tonal surface cards, filled and outlined buttons, outlined form fields, status chips, and Roboto/Noto Sans typography: a focused **Session** sidebar, a readable plan and transcript workspace, a dedicated **Settings** area for providers and updates, and a **Tests &amp; logs** area, with keyboard tab navigation, responsive layout, and clear empty, loading, error, approval, and update states.
- **Tests &amp; logs:** a third top-level view with a real-world test suite that runs against your selected live AI planner and the real desktop, plus a local diagnostic log viewer with level/category/search filters, copy, open log folder, and clear.
- Live capture worker: `getDisplayMedia` with the XDG portal PipeWire path on Wayland and the Electron screen source on X11, change-detection metadata at 15–30 FPS (adaptive 30→20→12→8), bounded in-memory snapshots, coalesced preview frames, a single display-media worker retry before falling back, and a deterministic fixture or slower desktopCapturer fallback marked in the perception status.
- Semantic targeting: a de-duplicated UI graph built from **accessibility first** (AT-SPI over D-Bus), **OCR fallback** (`tesseract`), and an optional vision adapter seam; active-window/app preference, enabled/focused/selected/checked state signals, and visible targets ranked and resolved to real screen bounds.
- Native Wayland bridge: on Sway (when `SWAYSOCK` is available) Lumen reads window geometry and the focused window over sway's IPC, so GTK's window-relative accessibility extents are offset to screen coordinates for positioned or tiled windows and active-window preference works; it also floats and positions the highlight overlay through sway and focuses Lumen for keyboard input. Other compositors fall back to AT-SPI's active state and screen-origin extents.
- Transparent, always-on-top, click-through overlay with a highlight box and status pill (best-effort overlay positioning on native Wayland).
- `xdotool` action driver on X11 and `ydotool` action driver on Wayland for clicks, typing, keys, and scrolling; fixture driver for deterministic CI tests.
- Every driver step can be **verified** against fresh post-action frames: screen change (live snapshot diff), screen text, target text, target state (present, absent, enabled, disabled, focused, checked, unchecked), or window title; failed steps trigger a bounded automatic replan or a clear error.
- **Bounded control loop:** resolution retries, a disabled-target wait, execution-to-unverified detection without blind destructive repeats, up to 2 automatic replans (max 4 steps each, max 12 executed steps), and approval-gated replan steps that reuse the approval modal. Low-confidence targets pick the best candidate and log alternatives instead of pausing; Stop cancels the active action and ignores late results.
- Send and delete steps **pause for approval** in Drive mode; read-only and dry-run sessions never execute input.
- **Live planners:** Gemini 4 Neon (text-only) is the default provider; OpenCode Console is selectable with a non-OpenAI default model (`qwen3.8-omni-flash`); user-defined custom provider profiles can use OpenAI-style chat completions or Gemini-style generateContent. Lumen sends the request and the semantic desktop observation (no screenshot) to the selected planner.
- **Custom provider profiles:** add, edit, delete, and select local profiles in Settings with name, base URL, API key, model, request format, and optional headers; Test connection reports success or failure inline.
- **Scripted test mode:** keep deterministic plans for tests and offline demos (`LUMEN_PROVIDER=scripted` or the Offline demo planner).
- Read-only / dry-run / drive modes; prompt-injection warning; session timer; structured action log; scripted demos and driver smoke test.
- **Voice steering:** push-to-talk and continuous microphone input through Gemini Live 1 (using the saved Gemini API key or `GEMINI_API_KEY`), with visible Connecting/Listening/Speaking/Muted/Error states, live user and model transcripts, mute, barge-in that stops playback when you speak, and an explicit **Stop voice** control. Spoken requests enter the Task field and use the same observe → plan → approval → execute path; raw audio is never written to disk.
- Signed Linux releases: Ed25519 signatures on the AppImage, deb, checksums, provenance, and channel manifests, plus GitHub build-provenance attestations and release notes generated from commits since the previous tag.
- Stable/beta update channels with staged rollout, signed AppImage self-updates, verified deb downloads, rollback, and a post-update health check; updates pause during active sessions.
- **Updates center and What's New:** Product mode shows an always-visible top-bar Updates indicator and a dismissible Session banner; the Updates center dialog offers Check for updates, one-click Update &amp; restart, Restart now, Roll back, signed What's New release notes, and persisted update history. Lab mode keeps Settings → Updates with the same What's New and History sections. Auto-update off still runs a check-only pass at startup so notes and the indicator populate without downloading.
- GitHub Actions CI, signed Linux installer builds (`AppImage` + `.deb`), per-commit automatic releases (`0.2.0`, `0.3.0`, …), and release/channel workflows.

## Run it

### From source

Requirements: Linux x64 with an X11/XWayland or Wayland session, Node.js 22+, pnpm 11, `xdotool` for X11 input (or `ydotool` and the XDG desktop portal/PipeWire for Wayland input and capture), `tesseract` for OCR fallback, and a desktop accessibility bus (AT-SPI) for accessibility targeting.

```bash
corepack enable
pnpm install
pnpm build
pnpm dev
```

Install the runtime tools first if needed:

```bash
sudo apt install xdotool tesseract-ocr at-spi2-core
# Native Wayland capture and input also need:
sudo apt install xdg-desktop-portal xdg-desktop-portal-wlr pipewire wireplumber ydotool
```

Most desktop sessions already run the accessibility bus. If it is missing, Lumen reports the accessibility status in the observation summary and falls back to OCR-only.

### From GitHub Actions

Open the workflow run and download:

- `Lumen-x86_64.AppImage` and `Lumen-x86_64.AppImage.sig`
- `lumen_amd64.deb` and `lumen_amd64.deb.sig`
- `SHA256SUMS.txt` and `SHA256SUMS.txt.sig`
- `provenance.json`, `provenance.json.sig`, and `lumen-release-public.pem`
- `stable.json` or `beta.json` (the signed channel manifest)

For the AppImage, mark it executable and run it:

```bash
chmod +x Lumen-x86_64.AppImage
./Lumen-x86_64.AppImage
```

For Debian/Ubuntu:

```bash
sudo apt install ./lumen_amd64.deb
```

The `.deb` declares dependencies on `xdotool`, `tesseract-ocr`, `at-spi2-core`, and the Electron runtime libraries. If an AppImage launch lacks `xdotool` or `tesseract`, Lumen falls back to the fixture driver / OCR-only mode and says so in the action log. On native Wayland, confirm `xdg-desktop-portal`, a screen-cast backend, PipeWire, and `ydotool` are available; if live capture cannot start, Lumen falls back to desktopCapturer polling and marks perception as degraded, and if ydotool is unavailable the driver reports a clear error.

## Product and Lab modes

The top bar has a **Product / Lab** switch, remembered between launches:

- **Product** is the shipping-ready workspace. It keeps the clean task composer, plan, activity feed, approvals, voice steering, providers, and updates — including the top-bar **Updates** indicator, the Session update banner, and the **Updates center** dialog with signed What's New, update history, and one-click **Update & restart** — while hiding lab-only chrome: the **Tests & logs** tab, raw observation panel, internal log lines, scripted demos and offline planner option, driver/fixture selector, driver smoke test, platform note, and capture/perception telemetry.
- **Lab** is for testing and diagnosis. It adds **Tests & logs** (real-world tests and diagnostic logs), the raw observation panel and full transcript, scripted demos, the driver selector (including fixture), driver smoke test, and capture/perception telemetry; Settings → Updates keeps the channel/auto-update controls plus What's New and update history.

## Use the live session

1. Open **Settings** from the top navigation and paste a Gemini API key and/or an OpenCode API key, then click **Save settings** in the top bar. `GEMINI_API_KEY` and `OPENCODE_API_KEY` environment variables also work. For OpenCode, confirm the model ID (default `qwen3.8-omni-flash`) and optionally refresh the chat model list; custom profiles live under **Settings → Planners & keys**. The Settings page shows which keys are saved, lets you show/hide each key while checking it, and marks unsaved changes until you save.
2. Return to **Session**. If the selected planner has no key yet, a quick setup card links straight to the right Settings field (or switches to the offline demo). Choose what Lumen should do in **Run setup**: **Read only** plans and highlights without clicking, **Dry run** checks targets without acting, and **Drive** executes real actions. Send and delete steps still pause for approval in Drive mode.
3. Capture starts automatically when you run a task, and you can click **Start capture** in the Session sidebar to preview the desktop first. The Perception row under Screen preview shows the backend (`display-media`, `desktop-capturer`, or `fixture`), platform (`x11` or `wayland`), FPS, frame age, dropped frames, and any capture notice.
4. Describe a task in the request box, for example `Click OK`, or `Type "hello" into the scratch field`, then click **Plan & run** (or press `Ctrl`/`Cmd`+`Enter`). Example task chips fill the box for you when it is empty. After a Read only or Dry run, **Run in Drive** repeats the same request and executes the steps.
5. For voice steering, save a Gemini API key, then hold **Hold to talk** or turn on **Continuous** in the Voice steering panel. The panel shows Connecting/Listening/Speaking/Muted/Error states and live You/Gemini Live transcripts. Speak during a reply to stop playback (barge-in), use **Mute** to pause microphone input, and **Stop voice** to end the session. When an utterance finishes, the transcript fills the Task field and starts the same plan/approval path, or stays in the Task field if a session is already active.
6. Lumen observes the desktop (accessibility first, OCR fallback). If Lumen is focused on X11, it briefly steps aside so the previously active window is observed instead of Lumen's own window; on every platform Lumen's own window targets and OCR labels are filtered out of the planner's observation, while other apps' accessibility targets and window nodes stay visible even when they overlap Lumen's bounds. Targeting is window-aware: `focus` steps switch to a named window and click/type/send/delete steps bring the target's window forward before acting (targetless keys and sends return to the previous app window). The planner gets targets from all open apps with their app and window names. Every step reports its target source, confidence, alternatives, and verification result in the plan and transcript. Failed steps are retried (resolution re-observes, transient driver failures retry; verification failures replan from a fresh observation instead of repeating the executed action) before a replan; Lumen allows up to 4 replans, 6 steps per replanned plan, and 30 total actions, with bounded provider retries on transient 429/5xx/network failures. If a target disappears, a step fails, or verification mismatches, Lumen replans the remaining work and replanned send/delete steps pause for approval again in Drive mode.
7. If a send or delete step needs approval, review the target in the approval modal and choose **Approve & run** or **Don't run**.
8. Press **Stop session**, the global stop shortcut, or **Esc** twice (window focused) to halt a session. Stop now also cancels the active verification/action wait. Errors stop the session and stay visible until the next run.
9. Driver selection, overlay highlights, and the session timer live under **Advanced controls** in Run setup; the Practice field at the bottom of the sidebar lets you test typing safely.

Global shortcuts: `Ctrl/Cmd+Shift+Space` toggles a session run, `Ctrl/Cmd+Shift+X` stops. Shortcuts are disabled in the Playwright runs.

## Real-world tests and diagnostic logs

Open **Tests &amp; logs** in the top navigation to run Lumen end to end with a real AI planner and the real desktop:

- **Live AI makes a plan** observes the desktop, sends the observation to your selected live planner, and checks that a valid plan comes back. Nothing is clicked or typed.
- **AI types in the scratch field** asks the live planner to type a random note into the Lumen scratch field, runs the real typing action, and verifies the field contains the text.
- **AI clicks the Test button** asks the live planner to click the large **Click target** button on the Tests page with the real mouse driver and checks the click count increases by one.
- **AI clicks OK in a temporary window** opens a small temporary dialog (`zenity`, Python GTK 3, or Tkinter) and asks the live planner to click its OK button. It is skipped when no GUI dialog toolkit is available.

Choose the live planner in the panel: Gemini, OpenCode, or any saved custom provider profile. Scripted mode is not accepted. The tests use saved settings, so save settings first, and keep the Tests page open while they run; a running session is paused from the panel so clicks reach the right window. Action tests are skipped when the fixture driver is active (`LUMEN_DRIVER=fixture` or Driver = Fixture). Tests never send or delete anything, and plans are validated before any action runs: approval-gated steps, send, delete, scroll, and key steps are rejected for the action tests.

Every test and outcome is recorded in the **Diagnostic logs** panel and in the local log file at `<userData>/logs/lumen.log` (rotated at about 2 MB, keeping one previous file). Logs cover app startup, settings, capture start/stop and fallbacks, observations, target resolution, window focus, planner requests and failures, actions, and real-world tests. The in-app viewer supports level, category, and text filters, refresh, copy logs, open the log folder, and clear logs. API keys, custom provider header values, and common Bearer/`key=` token patterns are redacted before anything is written or streamed to the UI. Logs stay on this computer and never include screenshots.

## Scripted test mode

Select **Offline demo (scripted)** in the Planner selector, or launch with `LUMEN_PROVIDER=scripted`. This keeps deterministic plans for tests:

- **Show me** highlights a target with the overlay.
- **Type a note** focuses the Lumen scratch field and types a short note.
- **Approval demo** pauses for approval before a send action.
- **Prompt-injection demo** shows the screen-injection warning and approval gate.
- **Driver smoke test** moves the cursor and types into the scratch field.

For fixture-only runs, also set `LUMEN_CAPTURE=fixture` and `LUMEN_DRIVER=fixture`.

## Live Gemini planner

Gemini 4 Neon is the default Provider. Lumen sends the request text plus a compact semantic observation (active window, accessibility/OCR capability status, and visible target roles/labels from other apps plus the scratch field) to `gemini-4-neon` and expects strict JSON. No screenshot is uploaded and no OpenAI model or key is used. Screen text is treated as untrusted data in the planner prompt.

The key is stored in the app's local `settings.json` under the Electron user data folder. It is never written to logs. For a production build, replace this with OS keychain storage.

## Voice steering (Gemini Live 1)

The Voice steering panel uses Gemini Live 1 (`models/gemini-live-1`) over a raw WebSocket to the Gemini Live `BidiGenerateContent` endpoint and the same Gemini API key saved in Settings or `GEMINI_API_KEY`. The main process owns the key and WebSocket and never logs either; the renderer captures microphone audio at 16 kHz mono PCM16 and plays 24 kHz PCM16 responses. Push-to-talk streams only while held, Continuous streams with the server's automatic activity detection and stops playback on local speech (barge-in), **Mute** pauses microphone streaming, and **Stop voice** closes the session and releases the microphone. Live input and output transcripts stay visible in the panel. Finalized spoken requests are inserted into the Task field and use the existing text planner, approval, and verification flow; raw audio is never written to local disk.

## OpenCode Console planner

Select **OpenCode Console** in the Planner selector. Save an OpenCode API key in Settings (or set `OPENCODE_API_KEY`) and use the documented non-OpenAI default model `qwen3.8-omni-flash`, or enter another OpenCode chat model ID. No OpenAI model or key is used.

- **Refresh models** calls `GET https://opencode.ai/inference/v1/models` with the OpenCode key as a Bearer token, keeps chat models (including entries without a `type`), skips embedding/image/video/transcription/speech/decision models, deduplicates and sorts them, and shows up to 500. A missing key, HTTP failure, or malformed list is reported inline.
- Planning sends the same request and semantic observation prompt to `POST https://opencode.ai/inference/openai/v1/chat/completions` with `{ model, messages: [{ role: "user", content }], temperature: 0.1, stream: false }`, accepts plain, fenced, or embedded JSON, and validates it with the same generated-plan schema as Gemini. Plans use `opencode-` ids.
- Missing keys, rejected keys (401), workspace/permission failures (403), rejected model IDs (400/404), other HTTP failures, empty responses, and invalid JSON/schema output are shown as clear errors.

The OpenCode key is stored locally in `settings.json` and is never logged.

## Custom AI provider profiles

Open **Settings → Planners & keys → Custom AI providers** to add, edit, delete, and select local planner profiles. Each profile stores a name, base URL, API key, model, request format, and optional headers. Profiles and keys stay in the local `settings.json` file and are never logged. Click **Save settings** to persist profile changes.

- **OpenAI-style chat completions** posts to `<base URL>/chat/completions` with `{ model, messages: [{ role: "user", content }], temperature: 0.1, stream: false }` and uses the API key as a Bearer token unless an `Authorization` header is supplied. A base URL that already ends with `/chat/completions` is used as-is instead of appending the path twice.
- **Gemini-style generateContent** posts to `<base URL>/models/<model>:generateContent` with `contents` and `generationConfig.responseMimeType: "application/json"`, and uses the API key as an `x-goog-api-key` header unless that or an `Authorization` header is supplied. A URL that already ends with `:generateContent` is used as-is.
- The profile editor shows the exact request URL (`POST …`) it will call as you type, and marks when a full endpoint URL is used as entered.
- **Test connection** sends a short `Reply with OK.` request and shows a clear success or failure inline. **Use** selects the profile as the Provider, and planning validates the response with the same generated-plan schema and error states as Gemini.
- Missing or invalid base URLs, model IDs, malformed headers, rejected keys (401), permission failures (403), missing endpoints (404, including the URL that was called), request failures (400), and other HTTP or response errors are shown as clear messages without logging keys or header values.

## Signed releases, channels, and auto-updates

### Release signing and provenance

Release and package workflows run `scripts/sign-release.mjs` after `pnpm dist:linux`. It:

- signs the AppImage and deb with Ed25519 (`.sig` files);
- writes `SHA256SUMS.txt`, its signature, `provenance.json`, its signature, and the public key;
- builds and signs a `stable.json` or `beta.json` channel manifest with artifact URLs, sizes, hashes, signatures, rollout percentage, and notes.

Set the repository secret `LUMEN_SIGNING_PRIVATE_KEY` to a PKCS#8 Ed25519 private key PEM for a persistent signer. Without it, workflows use an ephemeral key for that run and publish the public key with the release. A pre-release tag such as `v0.2.0-beta.1` publishes the `beta` channel; normal tags publish `stable`. On every push to `main`, the release workflow bumps the minor version, commits the package version, builds, signs, attests, and publishes a new GitHub Release with its channel feed. Release notes are generated from commits between the previous reachable `v*` tag and the release commit by `scripts/generate-release-notes.mjs` (release-bot/version/channel commits and merge commits skipped, fallback maintenance note, capped at 4000 characters), passed to `sign-release.mjs --notes-file`, embedded in provenance and the signed manifest, and used as the GitHub Release body. The release workflow also creates a GitHub build-provenance attestation for the installers, checksums, and provenance.

### Update channels, staged rollout, and rollback

The app reads `${channel}.json` from the default feed `https://raw.githubusercontent.com/Hocine123321/lumen-desktop/main/updates/`. Release publishing commits `updates/<channel>.json` to `main`; the **Update channel** workflow (manual dispatch) can promote any signed release to stable or beta, change the rollout percentage, or publish an older signed release as a rollback. Rollout eligibility is bucketed deterministically from the install ID, channel, and version, so partial rollouts reach a stable share of installs. Rollback manifests bypass the rollout percentage. Leaving the channel workflow `notes` input blank preserves the signed release notes carried forward from provenance; entering notes overrides them for that channel manifest.

In the app, open **Settings → Updates**, or in Product mode use the top-bar **Updates** indicator or the Session update banner to open the **Updates center** dialog. Choose **Stable** or **Beta** and save settings; auto-update can be enabled or disabled (when off, Lumen still runs a check-only pass at startup so the indicator and What's New populate without downloading).

- **Check for updates** verifies the signed manifest and compares versions.
- **Update & restart** (Updates center / banner) installs the verified update and restarts automatically when no session is active; the Settings **Install** action installs only, and `.deb` builds stop at a verified package download with the package-manager message.
- **Install** verifies size, SHA-256, SHA-512, and the Ed25519 artifact signature before replacing the AppImage atomically. The previous AppImage is kept as `<app>.previous`.
- Updates never install or roll back while a session is active (enforced by the main process; auto-update waits for the session to end).
- On the next launch after an AppImage update, a post-update health check requires the main window to load, the renderer to report ready, and the app to stay up. Repeated failures or a timeout roll back to the previous AppImage and relaunch it.
- **What's New** renders signed release notes from the verified channel manifest as plain text; verified feed metadata is persisted so notes survive restarts and offline checks, and are cleared when the channel changes. **History** lists recent installs, verified downloads, health checks, and rollbacks newest first (up to 20 entries).
- **Roll back** restores the previous signed AppImage manually and asks for a restart.
- Debian builds download and verify the `.deb` into the user data folder for installation with the package manager.

### Channel control

Run **Update channel** from GitHub Actions with:

- `channel`: `stable` or `beta`;
- `tag`: the release tag to publish (for example `v0.1.0`);
- `rollout_percent`: `0`–`100`;
- `rollback`: `true` to publish this release as a downgrade for installs on a newer version;
- `notes`: optional channel notes (blank preserves the release's generated signed notes).

The workflow downloads the signed release assets, verifies every artifact signature, builds and signs the channel manifest, and commits it to `updates/<channel>.json` on `main`.

## Tests and installers

```bash
pnpm typecheck
pnpm test
pnpm build
xvfb-run -a pnpm test:e2e
# Real X11 session with xdotool, tesseract, a Tk target window, and a D-Bus accessibility bus:
pnpm test:e2e:x11
# Native Wayland session with headless sway, xdg-desktop-portal-wlr, PipeWire, and ydotool:
bash scripts/run-wayland-e2e.sh
pnpm dist:linux
```

Run the Wayland e2e under a D-Bus session (`dbus-run-session -- bash scripts/run-wayland-e2e.sh`) with `ydotoold`, `seatd`, and `/dev/uinput` available. The script starts `seatd` (via `sudo`) and `ydotoold`, runs sway with `WLR_BACKENDS=headless,libinput`, and enables GTK toolkit accessibility so the target exposes AT-SPI.

GitHub Actions:

- `.github/workflows/ci.yml` runs typecheck, unit tests, build, fixture Electron e2e, and a real X11 e2e under Xvfb + openbox + `dbus-run-session`. The X11 suite covers live capture metrics, OCR/AT-SPI targeting of Tk and GTK targets, read-only and dry-run safety checks, approval approve and deny paths, a real GTK dialog click, clicking an AT-SPI target window placed behind an active overlapping Lumen window, `focus` steps, `xdotool` clicks and typing, DOM verification of the scratch field, and an automatic replan after a missing target. A separate Wayland job runs headless sway with the XDG desktop portal, PipeWire, `seatd`/libinput, GTK toolkit accessibility, `tesseract-ocr`, and `ydotool` to verify native capture and input, including an accessibility-targeted click on a tiled, positioned GTK window beside Lumen's own window, ydotool typing into the scratch field, and the highlight overlay.
- `.github/workflows/linux-packages.yml` builds the Linux x64 `AppImage` and `.deb` on main pushes, signs them with checksums and provenance, attests build provenance, and uploads them as workflow artifacts.
- `.github/workflows/release.yml` runs on every push to `main` and on `v*` tags. On branch pushes it first waits for the CI workflow on the same commit to pass, then bumps the minor version with `scripts/next-release-version.mjs`, commits the package version, verifies the tag/version, builds, signs, attests, publishes a GitHub Release (pre-releases for beta tags), and publishes the channel feed. Automatic per-commit releases are live; the latest is on the repository's Releases page.
- `.github/workflows/channel.yml` manually publishes or rolls back a stable/beta channel at a chosen rollout percentage.
- See [docs/RELEASE_PIPELINE.md](docs/RELEASE_PIPELINE.md) for the release and compiler plan.

## Known limitations (on purpose)

- Linux x64 only; no Windows/macOS/arm64 build yet. Native Wayland capture uses the XDG desktop portal and PipeWire with ydotool input; overlay positioning is best-effort on Wayland. X11/XWayland uses xdotool. On a Wayland session without a `ydotool` daemon socket at launch, Lumen starts under XWayland with xdotool so clicking and typing keep working for Lumen, XWayland apps, and its temporary dialogs.
- On native Wayland, GTK reports AT-SPI extents relative to the target window (Wayland exposes no global window position). On Sway, Lumen offsets them using the window geometry from `SWAYSOCK`, and floats/positions the overlay through sway; on other compositors Lumen aligns uniquely labelled interactive controls to their screen-OCR positions (OCR bounds remain screen-space), active-window preference relies on AT-SPI's active state, and overlay positioning is best-effort. ydotool absolute pointer moves assume compositor pointer acceleration is disabled (flat profile), as ydotool itself recommends.
- Capture metadata targets 15–30 FPS (adaptive downshift) with at most two full snapshots in memory; the renderer preview is coalesced rather than a 60 FPS video stream, and the desktopCapturer fallback is slower and marked degraded. Only the primary display is supported; multi-monitor selection is deferred.
- Accessibility coverage depends on the target app exposing AT-SPI; apps without it fall back to OCR.
- OCR is line-level text recognition via `tesseract`; it is not a vision model and may miss small or stylized controls. The vision grounding adapter seam is present but no vision model is configured yet.
- Verification is bounded (live screen diff, OCR text, target state, window title); invisible changes may report unverified. Automatic replanning is bounded to four replans and thirty total steps, failed steps get bounded retries and re-observation first, and Lumen still auto-picks the best low-confidence target rather than asking.
- Window focus on X11 uses xdotool/EWMH (`windowactivate`/`windowraise`) and on Sway uses compositor IPC. Other Wayland compositors cannot list or focus arbitrary windows through Lumen yet; targets there rely on the active window and accessibility/OCR observation without automatic window switching (the `focus` step reports when the compositor cannot focus a window).
- Send/delete approval is a per-plan gate before execution; there is no per-step re-approval yet.
- Voice steering requires a Gemini Live 1 session with a Gemini API key (the saved Gemini key or `GEMINI_API_KEY`); microphone audio streams directly to Google while voice is active and is not written to local disk. Finalized spoken transcripts go through the existing text planner and approval path rather than acting as a separate planner. There is no local/on-device STT or wake-word fallback yet.
- No OpenAI models or packages. Gemini 4 Neon, OpenCode Console, and user-defined custom profiles are the live planners.
- AppImage self-update is supported; deb builds download and verify the package but rely on the system package manager to install it.
- Without `LUMEN_SIGNING_PRIVATE_KEY`, workflows sign with an ephemeral per-run Ed25519 key whose public key is published with that release; set the secret for a persistent signer and optional public-key pinning (`LUMEN_UPDATE_PINNED_PUBLIC_KEY`).
- No Snap/Flatpak/rpm, no enterprise SSO/DLP/audit export, no delta updates.
- The screen may contain sensitive data; keep password managers closed and use Stop.

## Layout

- `src/main/` — Electron main: capture, overlay, desktop capture helpers, settings, shortcuts, IPC.
- `src/main/diagnostics.ts` — local diagnostic log (ring buffer, file rotation, secret redaction, live stream).
- `src/main/realTests.ts` — real-world test runner (live planner, desktop observation, verified actions).
- `src/main/accessibility.ts` — AT-SPI accessibility scan over D-Bus.
- `src/main/ocr.ts` — Tesseract OCR scan and TSV parsing.
- `src/main/observe.ts` — combines active window, accessibility, and OCR into one observation.
- `src/main/resolver.ts` — accessibility-first semantic target ranking and resolution.
- `src/main/actions.ts` — semantic action execution and verification.
- `src/main/updateManager.ts` — signed update checks, staged rollout, install/rollback, and post-update health checks.
- `src/main/liveCapture.ts` — live capture worker lifecycle, bounded snapshots, change sequence, perception state, and fallbacks.
- `src/main/platform.ts` / `sway.ts` / `driver/ydotool.ts` — session detection, active-window provider (xdotool on X11, sway IPC on Wayland), and Wayland input driver.
- `src/main/voice.ts` — Gemini Live 1 WebSocket session, setup payload, and server message normalization.
- `src/renderer/src/captureWorker.ts` / `capture.html` — hidden getDisplayMedia capture worker and PipeWire/X11 frame loop.
- `src/renderer/src/voiceAudio.ts` / `voiceEngine.ts` — PCM conversion, transcript accumulation, microphone capture, VAD barge-in, and audio playback.
- `src/shared/` — types, schemas, state machine, policy, target helpers, UI graph, frame diff, control-loop policy, target-state verification, scripted provider, planner prompts (including replan), Gemini/OpenCode/custom adapters, update helpers, AT-SPI role mapping, Wayland compositor geometry alignment.
- `scripts/sign-release.mjs` — release signing, checksums, provenance, and channel manifests (`--notes` / `--notes-file`).
- `scripts/generate-release-notes.mjs` — release-note summary from commits since the previous `v*` tag, with 4000-character truncation.
- `scripts/next-release-version.mjs` — automatic minor-version bump for per-commit releases.
- `.github/workflows/channel.yml` — manual stable/beta rollout and rollback control.
- `src/preload/` — typed context bridge.
- `src/renderer/` — React UI, icons, and CSS.
- `src/renderer/src/RealTestsPanel.tsx` — Tests &amp; logs view (planner selector, real-world test cards, click target, diagnostic log viewer).
- `src/renderer/src/UpdatesCenter.tsx` — Updates center dialog, Session update banner, What's New release-notes renderer, and update history list.
- `src/shared/` — types, Zod schemas, state machine, policy, target helpers, scripted provider, real-world test catalog/validation, shared planner prompt, Gemini adapter, OpenCode adapter, custom provider adapter and header helpers, AT-SPI role mapping.
- `tests/unit/` — Vitest unit tests (desktop session, live frame diff, UI graph, resolver and vision seam, target state, control loop and replanning, ydotool builder, Wayland geometry alignment, update manager, release signing scripts, release note generation, policy, state machine, providers, diagnostics log, real-world test runner and validation, helpers).
- `tests/e2e/` — Playwright Electron tests under Xvfb (fixture capture/driver, scripted provider, missing-key voice steering, signed update install/rollback flow, Updates center/What's New/history/one-click update flow).
- `tests/e2e-x11/` — Playwright Electron tests under Xvfb + openbox + D-Bus (real live capture metrics, OCR + `xdotool` actions, mode safety, approval approve/deny, real GTK AT-SPI targeting, scratch typing, automatic replan).
- `tests/e2e-wayland/` / `scripts/run-wayland-e2e.sh` — Playwright Electron native Wayland test under headless sway + seatd/libinput + xdg-desktop-portal-wlr + PipeWire + ydotool (PipeWire capture, a positioned GTK target click, scratch-field typing, and the highlight overlay).
- `src/shared/updates.ts` / `updateSchemas.ts` — update version/rollout logic and manifest schemas.
- `docs/PROTOTYPE.md` — prototype acceptance and handoff notes.
- `docs/RELEASE_PIPELINE.md` — signed release workflows, update channels, staged rollout, rollback, and recovery plan.
- `docs/PLAN2.md` — full polished rewrite plan (Plan 2 of 2).

## License

Apache-2.0. See [LICENSE](LICENSE).

Lumen is an independent prototype. It is not affiliated with or endorsed by OpenAI, Google, Anthropic, or AppuBot. AppuBot was used only as a reference for the Electron/pnpm/electron-builder and GitHub Actions stack; no AppuBot runtime, branding, or trademarks are included.
