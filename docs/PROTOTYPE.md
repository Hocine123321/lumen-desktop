# Lumen Working Prototype — Acceptance and Handoff

This is **Plan 1 of 2**: a working vertical slice. It proves the loop and the Linux delivery path. The polished rewrite (Plan 2) is deliberately deferred.

## What the prototype proves

- [x] Electron app runs on Linux x64 with X11/XWayland or native Wayland (`--ozone-platform` selected from the session; `LUMEN_FORCE_X11=1` forces X11).
- [x] Live capture worker using `getDisplayMedia` (XDG desktop portal PipeWire on Wayland, Electron screen source on X11): 15–30 FPS change metadata with adaptive downshift, bounded in-memory snapshots, coalesced preview, one worker retry before fallback, fixture fallback, and a slower degraded desktopCapturer fallback.
- [x] Semantic observation: active window via `xdotool` on X11 or sway's IPC on Wayland (AT-SPI active-state fallback); GTK's window-relative Wayland accessibility extents are offset by sway window geometry when available; fair multi-app AT-SPI scanning with per-app quotas and PID-based self-exclusion, Lumen briefly hides itself during X11 full observation so a focused target app is visible, targets overlapping Lumen's bounds are preserved, OCR fallback via `tesseract` TSV parsing with active-window attribution, and a de-duplicated window-aware UI graph.
- [x] Accessibility-first target resolution with OCR fallback, an optional vision adapter seam, resolution retries, disabled-target waits, ambiguity/alternative reporting, and confidence scoring.
- [x] Transparent click-through overlay with highlight rectangle and status pill (on Sway the overlay is floated and positioned through sway's IPC; best-effort positioning on other Wayland compositors).
- [x] Real `xdotool` (X11) and `ydotool` (Wayland) clicks, typing, keys, and scrolling; fixture driver for deterministic tests.
- [x] Post-action verification: live screen change, screen text, target text, target state (present, absent, enabled, disabled, focused, checked, unchecked), and window title; failures trigger bounded automatic replanning or stop with a clear error.
- [x] Bounded control loop: up to 4 replans, max 6 steps per replanned plan, max 30 executed steps, bounded per-step retries with re-observation, `focus` window-switching steps, automatic target-window activation and raise before clicking/typing/sending, approval gate reuse for replanned send/delete steps, low-confidence auto-pick with logged alternatives, and Stop cancellation of the active action/verification wait.
- [x] Pause for approval on send/delete in Drive mode; read-only and dry-run skip real input.
- [x] Live text-only Gemini planner as the default provider and OpenCode Console as a selectable planner (default non-OpenAI `qwen3.8-omni-flash`, model refresh, clear errors); no OpenAI model or key.
- [x] Custom AI provider profiles in Settings: add, edit, delete, and select local profiles with name, base URL, API key, model, OpenAI-style chat completions or Gemini-style generateContent format, optional headers, a live request URL preview, and an inline Test connection result; full endpoint URLs are accepted without doubling the path; profiles and keys stay local and are never logged.
- [x] Voice steering with Gemini Live 1 (raw WebSocket): push-to-talk and continuous microphone input, 16 kHz PCM16 input and 24 kHz PCM16 playback, mute, local speech barge-in that stops playback, visible Connecting/Listening/Speaking/Muted/Error states, live user and model transcripts, an explicit Stop voice control, and finalized spoken requests routed into the existing plan and approval flow.
- [x] Scripted provider retained for tests (`LUMEN_PROVIDER=scripted`): Show me, Type a note, Approval demo, Prompt-injection demo.
- [x] Special Scratch field target: focus Lumen, type with `xdotool`, verify the DOM value.
- [x] Real-world **Tests &amp; logs** view: a live-AI test suite (plan only, type in the scratch field, click the Tests-page Click target button, click OK in a temporary dialog) with real desktop observation and the real driver, plan safety validation before execution, and skipped states for the fixture driver or missing dialog toolkit; plus a local diagnostic log service (`<userData>/logs/lumen.log`, ~2 MB rotation, secret redaction) with a live in-app viewer, filters, copy, open log folder, and clear.
- [x] **Product and Lab modes:** a persistent top-bar switch splits the polished shipping workspace (clean session, plan, activity feed, approvals, voice, providers, updates) from the Lab workspace (Tests &amp; logs, raw observation, full transcript, scripted demos, driver/fixture controls, driver smoke test, capture/perception telemetry).
- [x] **Updates center and What's New:** Product mode adds an always-visible top-bar Updates indicator, a dismissible Session update banner, and an accessible Updates center dialog with Check for updates, one-click Update &amp; restart / Download update / Restart now, Roll back, signed What's New release notes, update history, and a Settings → Updates shortcut; Lab mode keeps Settings → Updates with the same What's New and History sections. Release notes are generated from commits between releases and signed into the channel manifest.
- [x] Clear session, approval, and error states; action log with target source and verification evidence.
- [x] Redesigned UI/UX: Material Design 3 dark theme with a clean top app bar and pill tab navigation, tonal surface cards instead of stacked borders, one family (Roboto/Noto Sans) and a clear type scale, filled/outlined/text buttons, outlined form fields, status chips and notices, a dedicated Settings area for planners and updates, adaptive quick-setup guidance for missing keys, example task suggestions, a clear Run in Drive next step after preview-only runs, an unsaved-changes indicator, plain-language controls with advanced options tucked away, Material outlined icons, keyboard-accessible tabs, responsive layout, and improved loading, empty, error, approval, and update states.
- [x] Stop button, Esc-twice stop (window focused), global shortcut path.
- [x] Playwright Electron e2e under Xvfb: fixture run and real X11 run (live perception metrics, OCR/AT-SPI targeting of Tk and GTK targets, `xdotool` clicks/typing, approval, scratch DOM verification, automatic replan).
- [x] Native Wayland e2e under headless sway + xdg-desktop-portal-wlr + PipeWire + ydotool: live PipeWire capture, an accessibility-targeted click on a tiled, positioned GTK Wayland window beside Lumen's own window, ydotool typing into the scratch field, and the highlight overlay.
- [x] GitHub Actions Linux x64 AppImage and `.deb` artifacts with checksums.

## CI acceptance

`.github/workflows/ci.yml` must pass:

- `pnpm typecheck`
- `pnpm test` (Vitest unit tests, including resolver/UI graph, frame diff, control loop, target state, ydotool builder, and OCR TSV parsing)
- `pnpm build`
- `xvfb-run -a pnpm test:e2e` (Playwright Electron, fixture capture/driver, scripted provider)
- Real X11 e2e under Xvfb (1920×1080) + openbox + `dbus-run-session`, with `tesseract-ocr`, `python3-tk` (test target window), `at-spi2-core`, and `xdotool`
- Wayland e2e under headless sway (`WLR_BACKENDS=headless,libinput`) + `seatd` + `xdg-desktop-portal-wlr` + PipeWire/WirePlumber + `ydotool`, with `tesseract-ocr`, GTK toolkit accessibility enabled, Lumen's own window mapped, a GTK Wayland target tiled at a screen offset, ydotool keyboard typing, and the overlay highlight

`.github/workflows/release.yml` must upload:

- `Lumen-x86_64.AppImage` and `Lumen-x86_64.AppImage.sig`
- `lumen_amd64.deb` and `lumen_amd64.deb.sig`
- `SHA256SUMS.txt` and `SHA256SUMS.txt.sig`
- `provenance.json`, `provenance.json.sig`, and `lumen-release-public.pem`
- `stable.json` or `beta.json`
- A GitHub build-provenance attestation

## Manual proof on Linux X11/XWayland

Use a test account and a non-production machine. Keep password managers closed.

1. Install runtime tools: `sudo apt install xdotool tesseract-ocr at-spi2-core`.
2. Download the AppImage and `.deb` from the workflow run (or run from source).
3. Install/run on an X11 or XWayland session. Confirm the window opens and the topbar says **X11 / XWayland**.
4. Open **Settings** in the top navigation and save a Gemini or OpenCode API key (or set `GEMINI_API_KEY` / `OPENCODE_API_KEY`), return to **Session**, choose **Drive**, and click **Start capture**. Confirm a live screen preview appears and updates.
5. Ask `Click OK` against a visible button in another app and click **Plan & run**. Confirm Lumen shows the observation, plan, resolved target/source, executes the click, and reports verification.
6. Ask `Click Send` against a visible Send button. Confirm the approval modal appears, shows the resolved target, and only clicks after **Approve**.
7. Ask `Type "hello" into the scratch field`. Confirm the scratch field receives the typed text and the log reports the DOM verification.
8. Ask `Click Delete` and confirm the approval gate and real click (or deny and confirm nothing ran).
9. Press **Stop session**, then start another run and press **Esc** twice quickly. Confirm the session stops.
10. Save settings, restart the app, and confirm provider/mode/driver settings reload.
11. Switch the Planner to **Offline demo (scripted)** and run the four scripted demos and the driver smoke test offline. Confirm no API key is needed.
12. With no key configured, click **Plan & run** in Gemini or OpenCode mode and confirm the clear error state mentions the missing key; in OpenCode mode confirm **Refresh models** in Settings shows the missing-key error inline.
13. In **Settings → Planners & keys → Custom AI providers**, add a profile with a name, base URL, API key, model, request format, and optional headers; confirm the request URL preview updates and accepts a full endpoint URL without doubling the path; click **Test connection** and confirm the inline success or failure. Select **Use**, save settings, run a task, then edit and delete the profile and confirm the list updates. Confirm profiles and keys remain local and never appear in the action log.
14. Open **Settings → Updates** (or in Product mode the top-bar **Updates** indicator / Session update banner → Updates center), choose stable or beta and save settings, click **Check for updates**, and confirm the signed manifest, rollout state, **What's New** signed release notes, and update history are shown. Confirm the Product indicator badge and dismissible Session banner appear and open the Updates center (Escape/backdrop close). During a running session confirm an install is paused, then use **Update & restart** after the session ends, restart, and confirm the post-update health check passes, history records the install, and manual rollback restores the previous AppImage. With auto-update off, launch once and confirm the indicator and What's New still populate from a check-only startup pass.
15. Resize the window and navigate between **Session** and **Settings** with the keyboard: confirm tabs, controls, empty/loading/error/approval states, and focus outlines remain usable at narrow widths.
16. Save a Gemini API key, return to **Session**, and hold **Hold to talk** (or turn on **Continuous**) and say a short request such as `Show me where to click`. Confirm the Voice steering panel shows Connecting/Listening/Speaking states, live user and model transcripts appear, speaking during a reply stops playback (barge-in), **Mute** pauses microphone input, **Stop voice** ends the session and releases the microphone, and the finalized transcript runs through the normal observation, plan, and approval path. With no Gemini key, confirm the panel and transcript show the clear missing-key error before any microphone permission is needed.
17. Start capture and confirm the Perception row shows the selected backend/platform, FPS, frame age, and dropped frames. Run a task whose first plan targets a missing control: confirm Lumen logs a replan, re-observes, and finishes with the corrected plan, and that a replanned send/delete still waits for approval. Press **Stop session** during verification and confirm the active wait cancels promptly.
18. On a native Wayland session with `xdg-desktop-portal`, PipeWire, and `ydotool`, confirm **Start capture** shows `wayland` and `display-media`, the preview updates, and clicking a Wayland GTK window works with `ydotool` (on Sway the API/Wayland bridge offsets window-relative accessibility bounds, floats the overlay through sway, and focuses Lumen for keyboard input; other compositors are best-effort, and pointer acceleration should be flat for reliable absolute ydotool moves).
19. Open **Tests &amp; logs**, select a saved live planner (Gemini, OpenCode, or a custom profile), save settings first, and run each real-world test. Confirm the planner test returns a plan without acting, the scratch test types and verifies a random note, the click-target test increments the Click target count by one with the real driver, and the external-window test closes the temporary dialog (or reports skipped when no dialog toolkit is installed). Confirm the fixture driver yields clear skipped results for action tests and scripted mode is rejected. Inspect the diagnostic log panel: confirm entries stream live across categories, filters/search work, copy and open log folder work, clear empties the log, and API keys or custom header values never appear in the log file.

## Known limitations to carry into Plan 2

- Linux x64 only; cross-platform builds are still deferred. Native Wayland capture uses the XDG desktop portal + PipeWire with `ydotool`. On Sway (`SWAYSOCK` set), Lumen gets real window geometry and the focused window over sway's IPC, offsets GTK's window-relative AT-SPI extents, floats/positions the overlay, and focuses its own window; other Wayland compositors lack global window positions, so accessibility click coordinates assume a target at the screen origin (OCR bounds stay in screen space), active-window detection relies on AT-SPI's active state, and overlay positioning is best-effort. ydotool absolute moves assume flat pointer acceleration. Lumen shows its own window via a load fallback because a hidden Wayland window may never fire `ready-to-show`.
- Live capture runs at 15–30 FPS for change metadata with adaptive downshift and bounded in-memory snapshots; the preview is coalesced and the desktopCapturer fallback is slower/degraded. Only the primary display is supported.
- Accessibility depends on target apps exposing AT-SPI; OCR fallback is line-level, not a vision model. The vision grounding adapter seam is present but no vision model is configured.
- Verification is bounded (live snapshot diff, OCR, target state, window title); invisible changes may report unverified.
- Automatic replanning is bounded to 2 replans/4 steps each/12 total steps and picks low-confidence targets automatically; no target confirmation step.
- Approval is a plan-level gate before execution (reused for replanned send/delete steps); no per-step re-approval yet.
- Voice steering requires a Gemini API key and streams microphone audio to Gemini Live 1 while active; finalized transcripts go through the existing text planner and approval path, and raw audio is not stored. No local/on-device STT or wake-word fallback yet.
- AppImage updates are signed, staged, health-checked, and reversible, with signed release notes (generated from commits since the previous tag) shown in What's New, persisted update history, and a Product Updates center / indicator / banner; deb builds only download and verify the package for the system package manager and stop at the verified download. Auto-update is AppImage-only, and persistent signing requires the `LUMEN_SIGNING_PRIVATE_KEY` secret. No enterprise SSO/DLP/audit export.
- API key is stored in local `settings.json` (documented limitation), not OS keychain yet. Diagnostic logs are local plain-text files with secret redaction, not a tamper-evident audit trail or export pipeline yet.

## Handoff inputs for Plan 2 (polished rewrite)

- Extend native Wayland support (multi-monitor/HiDPI, layer-shell overlay helper) and arm64/Windows/macOS builds.
- Upgrade capture preview to live video/high-FPS where supported and add richer action verification/vision grounding.
- Add per-step approvals, prompt-injection firewall, allowlists, audit/replay, retention/ZDR.
- Add on-device STT/local voice fallback, wake-word support, and richer barge-in/VAD tuning.
- Replace local settings API key with OS keychain storage.
- Publish reproducible benchmark results and third-party verification.
