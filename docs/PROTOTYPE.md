# Lumen Working Prototype — Acceptance and Handoff

This is **Plan 1 of 2**: a working vertical slice. It proves the loop and the Linux delivery path. The polished rewrite (Plan 2) is deliberately deferred.

## What the prototype proves

- [x] Electron app runs on Linux x64 X11/XWayland with `--ozone-platform=x11`.
- [x] Continuous `desktopCapturer` screen preview (~2 FPS JPEG), with fixture fallback for CI/headless.
- [x] Semantic observation: active window via `xdotool`, accessibility targets via AT-SPI over D-Bus, and OCR fallback via `tesseract` TSV parsing.
- [x] Accessibility-first target resolution with OCR fallback, semantic roles/labels, and visible-target filtering.
- [x] Transparent click-through overlay with highlight rectangle and status pill.
- [x] Real `xdotool` clicks, typing, keys, and scrolling; fixture driver for deterministic tests.
- [x] Post-action verification: screen change, screen text, target text, and window title; failures stop the session.
- [x] Pause for approval on send/delete in Drive mode; read-only and dry-run skip real input.
- [x] Live text-only Gemini planner as the default provider and OpenCode Console as a selectable planner (default non-OpenAI `qwen3.8-omni-flash`, model refresh, clear errors); no OpenAI model or key.
- [x] Custom AI provider profiles in Settings: add, edit, delete, and select local profiles with name, base URL, API key, model, OpenAI-style chat completions or Gemini-style generateContent format, optional headers, and an inline Test connection result; profiles and keys stay local and are never logged.
- [x] Voice steering with Gemini Live 1 (raw WebSocket): push-to-talk and continuous microphone input, 16 kHz PCM16 input and 24 kHz PCM16 playback, mute, local speech barge-in that stops playback, visible Connecting/Listening/Speaking/Muted/Error states, live user and model transcripts, an explicit Stop voice control, and finalized spoken requests routed into the existing plan and approval flow.
- [x] Scripted provider retained for tests (`LUMEN_PROVIDER=scripted`): Show me, Type a note, Approval demo, Prompt-injection demo.
- [x] Special Scratch field target: focus Lumen, type with `xdotool`, verify the DOM value.
- [x] Clear session, approval, and error states; action log with target source and verification evidence.
- [x] Redesigned UI/UX: focused Session sidebar, readable plan and transcript workspace, dedicated Settings area for providers and updates, icons, keyboard-accessible tabs, responsive layout, and improved visual hierarchy, typography, form, loading, empty, error, approval, and update states.
- [x] Stop button, Esc-twice stop (window focused), global shortcut path.
- [x] Playwright Electron e2e under Xvfb: fixture run and real X11 run (OCR targeting of a Tk target window + `xdotool` clicks/typing + approval + scratch DOM verification).
- [x] GitHub Actions Linux x64 AppImage and `.deb` artifacts with checksums.

## CI acceptance

`.github/workflows/ci.yml` must pass:

- `pnpm typecheck`
- `pnpm test` (Vitest unit tests, including resolver and OCR TSV parsing)
- `pnpm build`
- `xvfb-run -a pnpm test:e2e` (Playwright Electron, fixture capture/driver, scripted provider)
- Real X11 e2e under Xvfb (1920×1080) + openbox + `dbus-run-session`, with `tesseract-ocr`, `python3-tk` (test target window), `at-spi2-core`, and `xdotool`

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
11. Switch the Provider to **Scripted test mode** and run the four scripted demos and the driver smoke test offline. Confirm no API key is needed.
12. With no key configured, click **Plan & run** in Gemini or OpenCode mode and confirm the clear error state mentions the missing key; in OpenCode mode confirm **Refresh models** in Settings shows the missing-key error inline.
13. In **Settings → Providers → Custom AI providers**, add a profile with a name, base URL, API key, model, request format, and optional headers; click **Test connection** and confirm the inline success or failure. Select **Use**, save settings, run a task, then edit and delete the profile and confirm the list updates. Confirm profiles and keys remain local and never appear in the action log.
14. Open **Settings → Updates**, choose stable or beta and save settings, click **Check for updates**, and confirm the signed manifest and rollout state are shown. During a running session confirm an install is paused, then install after the session ends, restart, and confirm the post-update health check passes and manual rollback restores the previous AppImage.
15. Resize the window and navigate between **Session** and **Settings** with the keyboard: confirm tabs, controls, empty/loading/error/approval states, and focus outlines remain usable at narrow widths.
16. Save a Gemini API key, return to **Session**, and hold **Hold to talk** (or turn on **Continuous**) and say a short request such as `Show me where to click`. Confirm the Voice steering panel shows Connecting/Listening/Speaking states, live user and model transcripts appear, speaking during a reply stops playback (barge-in), **Mute** pauses microphone input, **Stop voice** ends the session and releases the microphone, and the finalized transcript runs through the normal observation, plan, and approval path. With no Gemini key, confirm the panel and transcript show the clear missing-key error before any microphone permission is needed.

## Known limitations to carry into Plan 2

- Linux x64 only; X11/XWayland only; Wayland-native deferred.
- Preview is a continuous ~2 FPS JPEG thumbnail stream, not a 60 FPS video stream.
- Accessibility depends on target apps exposing AT-SPI; OCR fallback is line-level, not a vision model.
- Verification is bounded (screen diff, OCR, window title); invisible changes may report unverified.
- Approval is a plan-level gate before execution; no per-step re-approval yet.
- Voice steering requires a Gemini API key and streams microphone audio to Gemini Live 1 while active; finalized transcripts go through the existing text planner and approval path, and raw audio is not stored. No local/on-device STT or wake-word fallback yet.
- AppImage updates are signed, staged, health-checked, and reversible; deb builds only download and verify the package for the system package manager. Auto-update is AppImage-only, and persistent signing requires the `LUMEN_SIGNING_PRIVATE_KEY` secret. No enterprise SSO/DLP/audit export.
- API key is stored in local `settings.json` (documented limitation), not OS keychain yet.

## Handoff inputs for Plan 2 (polished rewrite)

- Decide native Wayland support (PipeWire/portal + `ydotool`/`uinput`) and arm64/Windows/macOS builds.
- Upgrade preview to live video/high-FPS capture and add richer action verification.
- Add per-step approvals, prompt-injection firewall, allowlists, audit/replay, retention/ZDR.
- Add on-device STT/local voice fallback, wake-word support, and richer barge-in/VAD tuning.
- Replace local settings API key with OS keychain storage.
- Publish reproducible benchmark results and third-party verification.
