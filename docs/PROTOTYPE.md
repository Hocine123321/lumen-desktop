# Lumen Working Prototype — Acceptance and Handoff

This is **Plan 1 of 2**: a working vertical slice. It proves the loop and the Linux delivery path. The polished rewrite (Plan 2) is deliberately deferred.

## What the prototype proves

- [x] Electron app runs on Linux x64 X11/XWayland with `--ozone-platform=x11`.
- [x] `desktopCapturer` screen preview, with fixture fallback for CI/headless.
- [x] Transparent click-through overlay with highlight rectangle and status pill.
- [x] Real `xdotool` mouse move and typing into the focused scratch field.
- [x] Scripted AI plans: Show me, Type a note, Approval demo, Prompt-injection demo.
- [x] Read-only/dry-run/drive policy; approval modal; prompt-injection warning; mock budget meter.
- [x] Stop button, Esc-twice stop (window focused), global shortcut path.
- [x] Playwright Electron e2e under Xvfb and GitHub Actions CI.
- [x] GitHub Actions Linux x64 AppImage and `.deb` artifacts with checksums.
- [x] Optional Gemini 4 Neon text planner behind a flag; no OpenAI model or key.

## CI acceptance

`.github/workflows/ci.yml` must pass:

- `pnpm typecheck`
- `pnpm test` (Vitest unit tests)
- `pnpm build`
- `xvfb-run -a pnpm test:e2e` (Playwright Electron, fixture capture/driver)

`.github/workflows/release.yml` must upload:

- `Lumen-x86_64.AppImage`
- `lumen_amd64.deb`
- `SHA256SUMS.txt`

## Manual proof on Linux X11/XWayland

Use a test account and a non-production machine. Keep password managers closed.

1. Download the AppImage and `.deb` from the workflow run.
2. Install/run on an X11 or XWayland session. Confirm the window opens and the topbar says **X11 / XWayland**.
3. Click **Start capture**. Confirm a real desktop preview appears and the capture status names the screen.
4. Click **Show me**. Confirm the overlay status pill and highlight appear; confirm mouse clicks pass through the overlay.
5. Select **Drive** (or click **Type a note**, which selects Drive for the demo). Confirm the scratch field receives `Hello from Lumen` through real `xdotool` typing.
6. Click **Approval demo**. Confirm the approval modal; confirm nothing is logged as sent before Approve; click **Approve** and confirm the mock send log.
7. Click **Prompt-injection demo**. Confirm the warning appears and **Deny** leaves the session stopped.
8. Click **Driver smoke test**. Confirm the cursor moves and `Lumen driver test` appears in the scratch field.
9. Press **Stop**, then start again and press **Esc twice** quickly. Confirm the session stops.
10. Save settings, restart the app, and confirm provider/mode/driver settings reload.
11. Optional: choose **Gemini 4 Neon**, paste a Gemini key, and click **Plan request**; confirm a text plan appears or a clear error is shown. No OpenAI key or model should be used.

## Known limitations to carry into Plan 2

- Linux x64 only; X11/XWayland only; Wayland-native deferred.
- Screen preview is ~1 FPS thumbnails, not a live 60 FPS stream.
- No accessibility-tree/OCR semantic action layer; driver uses `xdotool`.
- No real voice/microphone/STT/TTS; push-to-talk only inserts a demo transcript.
- No real external send/delete; approval demo is a mock send.
- `gemini-4-neon` text planner is an optional adapter; live Gemini Live audio/video is not implemented.
- Unsigned installers, no auto-update, no enterprise SSO/DLP/audit export.
- API key is stored in local `settings.json` (documented project limitation), not OS keychain yet.

## Handoff inputs for Plan 2 (polished rewrite)

- Decide native Wayland support (PipeWire/portal + `ydotool`/`uinput`) and arm64/Windows/macOS builds.
- Replace thumbnail capture with real live preview/video and high-FPS local capture.
- Add accessibility-first semantic action layer with OCR/vision fallback and postcondition verification.
- Add real Gemini Live or other non-OpenAI live provider; keep scripted provider for tests.
- Add policy engine, per-app allowlists, DLP, retention/ZDR, audit export, SSO, signing, auto-update.
- Add real voice with push-to-talk/local STT or provider voice.
- Replace local settings API key with OS keychain storage.
- Publish reproducible benchmark results and third-party verification.
