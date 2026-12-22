# Lumen

**Lumen** is a working prototype for a Linux desktop control harness: real screen capture, a click-through overlay, real mouse/keyboard actions on X11/XWayland, a scripted mock AI provider, and an optional text-only Gemini adapter. It uses **no OpenAI models**.

This is **Plan 1 of 2**: a proven vertical slice, not the final polished rewrite.

## What works in this prototype

- Electron app for **Linux x64**, forced to X11/XWayland (`--ozone-platform=x11`).
- Electron `desktopCapturer` screen preview with a deterministic fixture fallback for CI/headless.
- Transparent, always-on-top, click-through overlay with a highlight box and status pill.
- `xdotool` action driver for cursor movement, clicking, typing, keys, and scrolling; fixture driver for CI.
- Scripted provider with four working demos: Show me, Type a note, Approval demo, Prompt-injection demo.
- Read-only / dry-run / drive modes; approval modal; prompt-injection warning; mock budget meter; action log.
- Push-to-talk placeholder (no microphone or STT yet).
- Optional Gemini 4 Neon text planner behind a flag; no live voice or OpenAI.
- GitHub Actions CI and Linux installer build (`AppImage` + `.deb`).

## Run it

### From source

Requirements: Linux x64 with an X11 or XWayland session, Node.js 22+, pnpm 11, and `xdotool` for real actions.

```bash
corepack enable
pnpm install
pnpm build
pnpm dev
```

Install `xdotool` first if needed:

```bash
sudo apt install xdotool
```

### From GitHub Actions

Open the workflow run and download:

- `Lumen-x86_64.AppImage`
- `lumen_amd64.deb`
- `SHA256SUMS.txt`

For the AppImage, mark it executable and run it:

```bash
chmod +x Lumen-x86_64.AppImage
./Lumen-x86_64.AppImage
```

For Debian/Ubuntu:

```bash
sudo apt install ./lumen_amd64.deb
```

The `.deb` declares a dependency on `xdotool`. If an AppImage launch has no `xdotool`, Lumen falls back to the fixture driver and tells you in the action log.

## Use the demo

1. Click **Start capture** to see the desktop preview.
2. Click **Show me** to highlight a target with the click-through overlay.
3. Click **Type a note** to run the Drive-mode scratch-field demo.
4. Click **Approval demo** and approve or deny the mock send.
5. Click **Prompt-injection demo** to see the screen-injection warning and approval gate.
6. Click **Driver smoke test** to move the cursor and type into the scratch field.
7. Press **Stop** or **Esc twice** (window focused) to halt a session.

Global shortcuts: `Ctrl/Cmd+Shift+Space` toggles, `Ctrl/Cmd+Shift+X` stops. Shortcuts are disabled in the Playwright run.

## Optional Gemini adapter

Choose **Gemini 4 Neon (text-only)** in the Provider selector, paste a Gemini API key, and save settings. The app sends only the prompt text to `gemini-4-neon` and expects JSON. No OpenAI model or key is used.

The key is stored in the app's local `settings.json` under the Electron user data folder. It is never written to logs. For a production build, replace this with OS keychain storage.

## Tests and installers

```bash
pnpm typecheck
pnpm test
pnpm build
xvfb-run -a pnpm test:e2e
# On a real X11 session with openbox/xdotool: pnpm test:e2e:x11
pnpm dist:linux
```

GitHub Actions:

- `.github/workflows/ci.yml` runs typecheck, unit tests, build, fixture Electron e2e, and a real X11 `desktopCapturer` + `xdotool` e2e under Xvfb + openbox on push/PR.
- `.github/workflows/linux-packages.yml` builds the Linux x64 `AppImage` and `.deb` on main pushes and uploads them with checksums as workflow artifacts.
- `.github/workflows/release.yml` runs on `v*` tags or versioned `package.json` changes on `main`, verifies the tag/version, builds, and publishes a GitHub Release. `v0.1.0` is live.
- See [docs/RELEASE_PIPELINE.md](docs/RELEASE_PIPELINE.md) for the release and compiler plan.

## Known limitations (on purpose)

- Linux x64 only; no Windows/macOS/arm64 build yet.
- X11/XWayland only; native Wayland is deferred. The main process forces `ozone-platform=x11`.
- Screen preview is a captured thumbnail at about 1 FPS, not a 60 FPS video stream.
- Actions are driven through `xdotool`, not an accessibility-tree semantic action layer yet.
- Voice is a UI placeholder; no microphone, STT, TTS, or live Gemini Live audio.
- No real email send/delete; approvals are mock send gates.
- No OpenAI models or packages. No API keys are required for the default path.
- Unsigned installers, no auto-update, no Snap/Flatpak/rpm, no enterprise SSO/DLP/audit export.
- The `v0.1.0` release was created from a versioned package commit; the direct pre-existing-tag path has not been separately exercised yet.
- The screen may contain sensitive data; keep password managers closed and use Stop.

## Layout

- `src/main/` — Electron main: capture, overlay, driver, settings, shortcuts, IPC.
- `src/preload/` — typed context bridge.
- `src/renderer/` — React UI and CSS.
- `src/shared/` — types, Zod schemas, state machine, policy, scripted provider, Gemini adapter.
- `tests/unit/` — Vitest unit tests.
- `tests/e2e/` — Playwright Electron tests under Xvfb (fixture capture/driver).
- `tests/e2e-x11/` — Playwright Electron test under Xvfb + openbox (real X11 capture + xdotool).
- `docs/PROTOTYPE.md` — prototype acceptance and handoff notes.
- `docs/RELEASE_PIPELINE.md` — compiler workflows, tags, GitHub Releases, checksums, and rollback plan.
- `docs/PLAN2.md` — full polished rewrite plan (Plan 2 of 2).

## License

Apache-2.0. See [LICENSE](LICENSE).

Lumen is an independent prototype. It is not affiliated with or endorsed by OpenAI, Google, Anthropic, or AppuBot. AppuBot was used only as a reference for the Electron/pnpm/electron-builder and GitHub Actions stack; no AppuBot runtime, branding, or trademarks are included.
