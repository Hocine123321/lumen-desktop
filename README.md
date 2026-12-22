# Lumen

**Lumen** is a Linux desktop control harness: continuous real screen capture, accessibility-first semantic targeting (AT-SPI) with OCR fallback, verified mouse/keyboard actions, approval gates for send/delete, and a live text-only Gemini planner with a scripted test mode. It uses **no OpenAI models**.

This is **Plan 1 of 2**: a proven vertical slice, not the final polished rewrite.

## What works

- Electron app for **Linux x64**, forced to X11/XWayland (`--ozone-platform=x11`).
- Continuous `desktopCapturer` screen preview (JPEG frames, no raw media retained) with a deterministic fixture fallback for CI/headless.
- Semantic targeting: **accessibility tree first** (AT-SPI over D-Bus), **OCR fallback** (`tesseract`), with visible targets ranked and resolved to real screen bounds.
- Transparent, always-on-top, click-through overlay with a highlight box and status pill.
- `xdotool` action driver for clicks, typing, keys, and scrolling; fixture driver for deterministic CI tests.
- Every driver step can be **verified**: screen change, screen text, target text, or window title; unverified steps stop the session with a clear error.
- Send and delete steps **pause for approval** in Drive mode; read-only and dry-run sessions never execute input.
- **Live planner:** Gemini 4 Neon (text-only) is the default provider. Lumen sends the request and the semantic desktop observation (no screenshot) to Gemini.
- **Scripted test mode:** keep deterministic plans for tests and offline demos (`LUMEN_PROVIDER=scripted` or the Provider selector).
- Read-only / dry-run / drive modes; prompt-injection warning; session timer; structured action log; scripted demos and driver smoke test.
- Push-to-talk placeholder (no microphone or STT yet).
- GitHub Actions CI and Linux installer build (`AppImage` + `.deb`).

## Run it

### From source

Requirements: Linux x64 with an X11 or XWayland session, Node.js 22+, pnpm 11, `xdotool` for real input, `tesseract` for OCR fallback, and a desktop accessibility bus (AT-SPI) for accessibility targeting.

```bash
corepack enable
pnpm install
pnpm build
pnpm dev
```

Install the runtime tools first if needed:

```bash
sudo apt install xdotool tesseract-ocr at-spi2-core
```

Most desktop sessions already run the accessibility bus. If it is missing, Lumen reports the accessibility status in the observation summary and falls back to OCR-only.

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

The `.deb` declares dependencies on `xdotool`, `tesseract-ocr`, `at-spi2-core`, and the Electron runtime libraries. If an AppImage launch lacks `xdotool` or `tesseract`, Lumen falls back to the fixture driver / OCR-only mode and says so in the action log.

## Use the live session

1. Open **Settings** in the right panel and paste a Gemini API key, then click **Save settings**. A `GEMINI_API_KEY` environment variable also works.
2. Choose a mode in the left panel. **Read only** observes and highlights; **Dry run** resolves targets and logs actions without sending them; **Drive** executes real actions. Send and delete steps still pause for approval in Drive mode.
3. Click **Start capture** to see the continuous live desktop preview.
4. Describe a task in the request box, for example `Click OK`, or `Type "hello" into the scratch field`, then click **Plan & run**.
5. Lumen observes the desktop (accessibility first, OCR fallback), asks Gemini for a semantic plan, shows the plan with target descriptors and verification, resolves the targets, and executes the steps. Every step reports its target source and verification result in the plan and action log.
6. If a send or delete step needs approval, review the target in the approval modal and choose **Approve** or **Deny**.
7. Press **Stop session**, the global stop shortcut, or **Esc** twice (window focused) to halt a session. Errors stop the session and stay visible until the next run.

Global shortcuts: `Ctrl/Cmd+Shift+Space` toggles a session run, `Ctrl/Cmd+Shift+X` stops. Shortcuts are disabled in the Playwright runs.

## Scripted test mode

Select **Scripted test mode (offline)** in the Provider selector, or launch with `LUMEN_PROVIDER=scripted`. This keeps deterministic plans for tests:

- **Show me** highlights a target with the overlay.
- **Type a note** focuses the Lumen scratch field and types a short note.
- **Approval demo** pauses for approval before a send action.
- **Prompt-injection demo** shows the screen-injection warning and approval gate.
- **Driver smoke test** moves the cursor and types into the scratch field.

For fixture-only runs, also set `LUMEN_CAPTURE=fixture` and `LUMEN_DRIVER=fixture`.

## Live Gemini planner

Gemini 4 Neon is the default Provider. Lumen sends the request text plus a compact semantic observation (active window, accessibility/OCR capability status, and visible target roles/labels from other apps plus the scratch field) to `gemini-4-neon` and expects strict JSON. No screenshot is uploaded and no OpenAI model or key is used. Screen text is treated as untrusted data in the planner prompt.

The key is stored in the app's local `settings.json` under the Electron user data folder. It is never written to logs. For a production build, replace this with OS keychain storage.

## Tests and installers

```bash
pnpm typecheck
pnpm test
pnpm build
xvfb-run -a pnpm test:e2e
# Real X11 session with xdotool, tesseract, a Tk target window, and a D-Bus accessibility bus:
pnpm test:e2e:x11
pnpm dist:linux
```

GitHub Actions:

- `.github/workflows/ci.yml` runs typecheck, unit tests, build, fixture Electron e2e, and a real X11 e2e under Xvfb + openbox + `dbus-run-session`. The X11 test uses real screen capture, OCR targeting of a Tk target dialog's buttons, `xdotool` clicks and typing, approval gates, and DOM verification of the scratch field.
- `.github/workflows/linux-packages.yml` builds the Linux x64 `AppImage` and `.deb` on main pushes and uploads them with checksums as workflow artifacts.
- `.github/workflows/release.yml` runs on `v*` tags or versioned `package.json` changes on `main`, verifies the tag/version, builds, and publishes a GitHub Release. `v0.1.0` is live.
- See [docs/RELEASE_PIPELINE.md](docs/RELEASE_PIPELINE.md) for the release and compiler plan.

## Known limitations (on purpose)

- Linux x64 only; no Windows/macOS/arm64 build yet.
- X11/XWayland only; native Wayland is deferred. The main process forces `ozone-platform=x11`.
- Preview is a continuous ~2 FPS JPEG thumbnail stream, not a 60 FPS video stream.
- Accessibility coverage depends on the target app exposing AT-SPI; apps without it fall back to OCR.
- OCR is line-level text recognition via `tesseract`; it is not a vision model and may miss small or stylized controls.
- Verification is bounded (screen diff, OCR text, window title); actions that produce no visible change can be reported as unverified.
- Send/delete approval is a per-plan gate before execution; there is no per-step re-approval yet.
- Voice is a UI placeholder; no microphone, STT, TTS, or live Gemini Live audio.
- No OpenAI models or packages. Gemini 4 Neon is the only live planner.
- Unsigned installers, no auto-update, no Snap/Flatpak/rpm, no enterprise SSO/DLP/audit export.
- The screen may contain sensitive data; keep password managers closed and use Stop.

## Layout

- `src/main/` — Electron main: capture, overlay, desktop capture helpers, settings, shortcuts, IPC.
- `src/main/accessibility.ts` — AT-SPI accessibility scan over D-Bus.
- `src/main/ocr.ts` — Tesseract OCR scan and TSV parsing.
- `src/main/observe.ts` — combines active window, accessibility, and OCR into one observation.
- `src/main/resolver.ts` — accessibility-first semantic target ranking and resolution.
- `src/main/actions.ts` — semantic action execution and verification.
- `src/preload/` — typed context bridge.
- `src/renderer/` — React UI and CSS.
- `src/shared/` — types, Zod schemas, state machine, policy, target helpers, scripted provider, Gemini adapter, AT-SPI role mapping.
- `tests/unit/` — Vitest unit tests (resolver, OCR TSV, policy, state machine, providers, helpers).
- `tests/e2e/` — Playwright Electron tests under Xvfb (fixture capture/driver, scripted provider).
- `tests/e2e-x11/` — Playwright Electron tests under Xvfb + openbox + D-Bus (real capture, OCR + xdotool actions, scratch typing).
- `docs/PROTOTYPE.md` — prototype acceptance and handoff notes.
- `docs/RELEASE_PIPELINE.md` — compiler workflows, tags, GitHub Releases, checksums, and rollback plan.
- `docs/PLAN2.md` — full polished rewrite plan (Plan 2 of 2).

## License

Apache-2.0. See [LICENSE](LICENSE).

Lumen is an independent prototype. It is not affiliated with or endorsed by OpenAI, Google, Anthropic, or AppuBot. AppuBot was used only as a reference for the Electron/pnpm/electron-builder and GitHub Actions stack; no AppuBot runtime, branding, or trademarks are included.
