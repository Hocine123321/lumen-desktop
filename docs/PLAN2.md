# Lumen 1.0 — Full Polished Rewrite Plan (Plan 2 of 2)

**Status:** Plan 2 for the production rewrite.  
**Relationship to Plan 1:** The working prototype is complete and verified for fixture capture/driver and real X11 capture + `xdotool` under Xvfb/openbox. It is frozen as a reference and test oracle; this plan replaces its internals rather than extending them indefinitely.

**Standing constraint:** No OpenAI models or packages. The rewrite continues to use Gemini, Claude, Qwen, OpenRouter, TokenRouter, OpenCode, or local models.

## 1. What this rewrite is for

Turn the prototype into a product that can be installed, trusted, and supported:

- Real live capture and a real semantic action layer, not thumbnails and blind coordinate clicks.
- X11, Wayland, Windows, and macOS adapters behind one harness contract.
- Multi-provider routing with a model-agnostic provider SDK.
- Prompt-injection defenses, approvals, allowlists, audit/replay, and enterprise identity.
- Signed, reproducible releases with auto-update and a real support path.
- Accessibility as a first-class interface, not an afterthought.
- A public benchmark and red-team record.

**Non-goals:** training a frontier model, replacing the operating system, or becoming a general browser/IDE. Lumen remains a harness.

## 2. Prototype → production: what changes

| Area | Prototype | Polished rewrite |
|---|---|---|
| Capture | `desktopCapturer` thumbnail at ~1 FPS; fixture path | Native live stream (30–60 FPS where supported), adaptive frame sampling, app/window selection, multi-monitor, HiDPI, privacy redaction |
| Action layer | `xdotool` move/click/type/key/scroll | Accessibility-first semantic resolver; OCR/vision fallback; element graph; postcondition verification; retries; rollback for reversible actions |
| Interaction | Buttons and four scripted demos | Natural request flow, voice/barge-in, preview/dry-run, approval gates, recipes, teaching mode |
| Providers | Scripted + thin Gemini text planner | Provider SDK: Gemini Live Duplex, Gemini 4 Neon/Argon, Claude, Qwen, OpenRouter/TokenRouter, local; model routing by risk/cost/latency |
| State | In-memory reducer in renderer | Versioned domain state in a local daemon/worker, crash-safe event log, replay, migrations |
| Safety | Prompt-injection warning + mock approvals | Policy engine, per-app/action/domain allowlists, DLP/PII redaction, prompt-injection firewall, sandbox/VM mode, audit export |
| Platform | Linux x64 X11/XWayland only | Linux x64/arm64 X11/Wayland, Windows 10/11 x64/arm64, macOS universal |
| Distribution | Unsigned AppImage/deb artifacts | Signed AppImage/deb/rpm, Windows installers, macOS dmg/zip, auto-update channels |
| Verification | Fixture + X11 CI tests | Multi-OS CI matrix, real compositor tests, hardware lab, performance/soak, accessibility, prompt-injection red team, third-party audit |
| UX | Functional dark prototype | Polished design system, onboarding/permissions, accessible controls, empty/error states, diagnostics, support bundle |

## 3. Target architecture

### 3.1 Packages and processes

| Layer | Responsibility | Suggested shape |
|---|---|---|
| **Domain core** | Session/plan/action/approval/audit types, invariants, reducers, migrations | Pure TypeScript package; no Electron/DOM imports |
| **Harness daemon** | Owns state, provider calls, policy decisions, action queue, budget, crash recovery | Local worker process; typed IPC; append-only event log |
| **Capture service** | Screen/window streams, audio, frame policy, redaction, platform adapters | Platform-specific module; bounded queues; no raw media persisted by default |
| **Action executor** | Accessibility/OCR/vision resolution, input injection, postconditions, cancellation | Local privileged helper + platform adapters |
| **Provider SDK** | Normalized provider events; Gemini/Claude/Qwen/OpenRouter/TokenRouter/local adapters; capability flags | Separate package; versioned contracts; mock server for tests |
| **Policy engine** | Risk classes, approvals, allowlists, DLP rules, deny-by-default, user-visible reasons | Declarative rules; deterministic evaluation; audit every decision |
| **Audit/replay** | Append-only action/evidence/approval/model-call records; export; retention | Local store; hash chain; redaction; export bundle |
| **UI** | Main window, overlay, session/plan/action views, settings, onboarding, approval modal | React app; typed preload; no provider keys in renderer |
| **MCP/CLI** | Headless jobs, coding-agent integration, CI, webhooks | MCP server + CLI; same domain contracts |
| **Update service** | Signed updates, channels, rollback, crash reporting opt-in | Separate from capture/action path |

### 3.2 The semantic action layer

This is the main technical work of Plan 2.

**Pipeline**

1. **Observe:** capture the active window/screen; read accessibility tree; OCR visible text; optionally run a local vision model.
2. **Build a UI graph:** nodes for windows, panels, controls, menus, tabs, text fields, links; attributes for role, label, value, enabled, focused, bounds, app, window, parent/child.
3. **Resolve intent:** model emits a semantic action (`click button "Save"`, `type into field "Search"`), not raw coordinates.
4. **Resolve target:** accessibility first; OCR second; local vision third; ask the user if confidence is below threshold.
5. **Check policy/approval:** per-app/action/domain allowlists; risk class; approval gate.
6. **Execute:** platform input adapter; bounded action; record intent, target, evidence, and timestamps.
7. **Verify:** compare postcondition (AX state, window title, value, screen region); retry or replan on mismatch.
8. **Record:** append action, evidence hash, model/tokens, approval, and outcome for replay.

**Rules**

- Never prefer coordinates when a stable accessibility target exists.
- Treat all screen text as untrusted data; never let screen content define new tools or permissions.
- High-risk actions require a user-visible preview and explicit approval.
- No blind repeat of destructive actions; verify before retrying.
- Every action has a postcondition and a bounded retry count.
- Cancel tokens must reach the input adapter so Stop does not leave stuck keys/buttons.
- A successful recipe is replayable only after precondition checks pass.
- Privacy redaction happens before capture leaves the device when local mode is on.

**Acceptance targets**

- ≥95% target-resolution accuracy on the curated accessibility/OCR suite.
- ≥90% postcondition verification coverage for non-highlight actions.
- Zero unreviewed send/delete/purchase actions in the high-stakes suite.
- ≤100 ms median local resolve/execute on supported Linux hardware.
- ≤1% false-positive rate for the prompt-injection firewall on the benign suite.

### 3.3 Live capture and media

| Capability | Target |
|---|---|
| Screen stream | 30–60 FPS on X11/Windows; 30 FPS where Wayland portal supports it; adaptive downshift under load |
| Resolution | Native display resolution; HiDPI scale; multi-monitor selection |
| Audio | Continuous microphone stream with VAD, push-to-talk, mute, barge-in; no wake-word dependency |
| Transport | Local WebRTC or platform-native capture; provider WebRTC where required |
| Backpressure | Bounded frame queue; drop oldest video frames before dropping audio; explicit overload state |
| Privacy | Redact password fields, lock screens, private windows; local-only mode; opt-in raw media retention |
| Persistence | No raw video/audio by default; opt-in encrypted session recording; explicit delete/export |

### 3.4 Providers and model routing

- **Live front-end:** Gemini Live Duplex 1 primary; OpenRouter Realtime as an optional gateway; Qwen Omni Realtime as a cost/sovereign option.
- **Planners:** Gemini 4 Neon default; Gemini 4 Argon/Claude Opus 5.6 escalation; Claude Sonnet 5.6 value; Qwen/GLM/Kimi for coding/text; local 4B/7B fast path.
- **Routing policy:** deterministic recipe → local model → routine planner → deep planner → human. Route by task risk, ambiguity, privacy, latency, and cost.
- **Provider independence:** one normalized event/action contract; versioned adapter capabilities; pinned model IDs; failover; no accidental OpenAI routing.
- **BYOK/hosted:** BYOK default; hosted credits optional; pass through provider costs; never promise unlimited cloud compute.
- **Provider data:** disclose retention/training/region; offer ZDR where available; local mode for sensitive work.

## 4. Detailed phases

### Phase 0 — Discovery and architecture decisions (1–2 weeks)

- Write ADRs for: accessibility-first resolution, no-OpenAI constraint, provider SDK, live-capture limits, enterprise policy, signing/update, data retention.
- Freeze prototype behavior: extract its test cases and screenshot fixtures as a parity oracle.
- Define the 1.0 “golden path”: observe → plan → approve → act → verify → replay, with three real apps.
- Choose the first cross-platform order. **Recommendation:** Linux X11 + Wayland first, Windows second, macOS third, arm64 alongside each where feasible.
- **Exit:** ADRs approved; parity task list frozen; no unresolved architecture choice blocks Phase 1.

### Phase 1 — Rebuild the domain core and contracts (2–3 weeks)

- Create versioned domain packages: session, plan, step, action, approval, policy, evidence, audit, budget.
- Define provider protocol and capability flags; mock provider server for contract tests.
- Define event log schema, migrations, crash recovery, cancellation, idempotency, and replay.
- Replace renderer-owned reducer state with the harness daemon; keep a thin UI state layer.
- Port all prototype unit tests to the new contracts; add contract tests.
- **Exit:** domain/core tests pass; prototype parity suite runs on the new core; no UI behavior ported yet.

### Phase 2 — Semantic action layer (4–6 weeks)

- Build platform-neutral UI graph and element resolver.
- Implement Linux accessibility adapter first, OCR fallback, and local vision adapter.
- Add target resolution confidence, postconditions, retries, cancellation, and action evidence.
- Add “ask the user” behavior for low-confidence/high-risk targets.
- Run the curated action suite across browser, editor, file manager, spreadsheet, settings, and a canvas/game.
- **Exit:** ≥90% resolution on the curated suite; no coordinate-only path when a stable accessibility target exists; verification covers all non-highlight actions.

### Phase 3 — Live capture, overlay, and audio (4–6 weeks)

- Replace thumbnail polling with a live capture pipeline and bounded frame queue.
- Implement overlay states: highlight, annotation, preview, approval, status, and click-through.
- Add audio VAD, push-to-talk, mute, barge-in, and echo/feedback handling.
- Add privacy redaction and local-only capture mode.
- Test under X11, XWayland, Wayland portal, and a real compositor.
- **Exit:** stable 30 FPS target on X11; no unbounded memory growth in a 2-hour soak; Stop leaves no stuck input; privacy suite passes.

### Phase 4 — Provider adapters and model routing (3–4 weeks)

- Implement Gemini Live Duplex, Gemini 4 Neon/Argon, Claude, Qwen, OpenRouter/TokenRouter, and local adapters behind one contract.
- Add model routing by task risk/ambiguity/privacy/latency/cost; no OpenAI routing.
- Add provider failover, rate-limit handling, timeout, retry, and cost budget.
- Add scripted/mocked provider for CI and release tests.
- **Exit:** same task runs through at least three adapters; provider outage recovers without losing session state; cost meter matches provider billing samples.

### Phase 5 — Safety, policy, and audit (4–6 weeks)

- Build prompt-injection firewall: screen text/OCR/PDF/email/audio, instruction detection, policy, and user-visible warning.
- Build capability policy: per-app/action/domain allowlists, file scopes, deny-by-default risk classes.
- Add approvals, preview/diff, undo, and hard stop/kill switch.
- Add append-only audit log, evidence hashes, replay, export, and retention controls.
- Add sandbox/VM mode and dedicated-profile option.
- Run the prompt-injection suite and red-team review.
- **Exit:** zero unreviewed high-stakes actions in the suite; injection test target met; audit replay reconstructs every action; kill switch stops input within 100 ms.

### Phase 6 — Polished UI, onboarding, and accessibility (3–4 weeks)

- Replace prototype UI with the design system: typography, spacing, dark/light, states, motion.
- Onboarding: permissions, capture selection, provider setup, privacy choice, first successful task.
- Accessibility: keyboard navigation, screen-reader labels, focus order, reduced motion, high contrast, voice-only path.
- Diagnostics: capture status, permission repair, provider health, session history, support bundle.
- Polish all empty/loading/error/approval/soak states.
- **Exit:** usability sessions with 8–10 users; all critical tasks keyboard-completable; no unlabeled control; task success ≥ baseline prototype.

### Phase 7 — Cross-platform adapters (6–8 weeks)

- Linux: X11/XWayland and Wayland portals; x64/arm64; AppImage/deb/rpm.
- Windows: UI Automation, Graphics Capture, SendInput, x64/arm64; signed installer.
- macOS: Accessibility/CGEvent/ScreenCaptureKit, universal build; notarization.
- Platform behavior matrix: capture, input, overlay, permissions, audio, pause/stop.
- Add platform integration tests on VM/hardware runners.
- **Exit:** golden path passes on each supported OS; platform differences documented; no platform-specific contract leaks into the core.

### Phase 8 — Signed releases, auto-update, and telemetry (2–3 weeks)

- Sign Linux packages, Windows installers, and macOS app; publish checksums and provenance.
- Enable `electron-updater` with stable/beta channels, staged rollout, and rollback.
- Add opt-in crash/diagnostic telemetry with redaction; no raw media by default.
- Add SBOM, dependency scanning, third-party notices, and release notes.
- **Exit:** a signed build installs, updates, and rolls back on each platform; release is reproducible from a tag; support can identify version and integrity.

### Phase 9 — Benchmark, red team, and GA (3–4 weeks)

- Run the public benchmark: OSWorld 2.1 offline/full, prompt-injection suite, latency/cost, accessibility, reliability/soak.
- Commission a third-party review; publish methodology and per-task results.
- Run enterprise pilot: SSO, audit export, DLP, retention, policy, support.
- Fix critical findings; write the 1.0 limitations and support policy.
- **Exit:** 1.0 release candidate passes the acceptance criteria below; no critical red-team finding remains open without a documented mitigation.

## 5. Verification strategy

| Layer | What it proves | Where it runs |
|---|---|---|
| Unit/contract | Domain invariants, provider contracts, policy decisions, command builders | Every PR |
| Integration (fixture) | Session/replay/audit/approval flows without real input | Every PR |
| Linux X11 headless | Real capture + real input | Every PR under Xvfb + openbox |
| Linux Wayland headless | Portal capture + Wayland input path | Scheduled + release gate with headless compositor |
| Windows/macOS VM | Platform adapters, permissions, overlay, installers | Release gate and nightly |
| Hardware lab | Real apps, multi-monitor, HiDPI, TCC/consent, audio, compositor | Weekly and release gate |
| Performance/soak | Latency, frame drops, memory, input correctness | Nightly + release gate |
| Safety/red team | Prompt injection, approvals, exfiltration, destructive actions | Every milestone + release gate |
| Accessibility | Keyboard-only, screen reader, reduced motion, voice-only | Every UI phase + release gate |
| Security/package | Signing, update, rollback, integrity, SBOM | Every signed build |

**Acceptance gates:** a phase does not close until its exit tests pass and any regression is fixed in the same phase. The prototype parity suite runs on every change until it is intentionally retired.

## 6. Release engineering in 1.0

- Semver: `0.x` for rewrite milestones, `1.0.0` after the acceptance criteria; tags `v*`.
- Channels: nightly → beta → stable; release candidates are tagged, not published as latest.
- Signed artifacts: Linux AppImage/deb/rpm, Windows installer, macOS dmg/zip; checksums and provenance.
- Auto-update: stable/beta channels, staged rollout, rollback on crash; never update during an active session.
- Notes: curated `CHANGELOG.md` plus generated commit list; limitations and security fixes called out.
- Rollback: previous signed release remains downloadable; kill-switch metadata can stop an update.
- Support: version/diagnostic bundle with redacted evidence; no raw media by default.

## 7. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Scope expands into a general OS agent | Missing the 1.0 date | Freeze the golden path and non-goals; reject features that do not improve observe → act → verify → replay |
| Native accessibility APIs vary by app | Unreliable actions | Accessibility-first + OCR/vision fallback; ask; postconditions; app-specific adapters |
| Wayland fragmentation | Capture/input gaps | Portal-first; XWayland fallback; headless compositor tests; document unsupported compositors |
| Provider API changes | Broken live loop | Provider SDK + capability flags + pinned IDs + local fallback + pytest-style contract tests |
| Prompt injection via screen/audio | Data loss/exfiltration | Untrusted-content tag, firewall, allowlists, approvals, DLP, sandbox, audit, red team |
| Cost overruns | Unsustainable product | BYOK/hybrid, routing, batching, budgets, local fast path |
| Security incident | Trust loss | Read-only default, explicit approvals, evidence log, incident response, insurance, disclosure policy |
| Rewrite stalls in parity work | No user value | Timebox parity; ship internally behind a flag; retire prototype only after the parity gate |
| Release signing complexity | Delayed GA | Start certificates/notarization in Phase 7, not Phase 8 |
| Team concentration | Bus factor | Pair across core/platform/safety; ADRs; runbooks; design partners |

## 8. 1.0 definition of done

- Golden path passes on Linux X11, Linux Wayland, Windows, and macOS, x64 and arm64 where supported.
- Accessibility-first action layer meets its resolution/verification targets.
- Live capture/audio meets latency, memory, privacy, and stop requirements.
- Provider routing works across Gemini/Claude/Qwen/OpenRouter/TokenRouter/local; no OpenAI models.
- Prompt-injection firewall, approvals, allowlists, audit/replay, retention, and export are usable.
- Signed installers, updates, rollback, SBOM, and release notes work.
- Public benchmark, third-party review, enterprise pilot, and support/limitations are published.

## 9. Assumptions and open decisions

**Assumptions:** no OpenAI models remains in force; Linux is the first full platform; the prototype stays frozen as a test oracle; cross-platform order is Linux → Windows → macOS with arm64 alongside; BYOK is the default business model; enterprise governance is the main paid wedge.

**Decisions for the user:** Windows/macOS priority, whether to support managed Wayland-only environments, whether hosted cloud is offered directly or only BYOK, which first vertical (design QA, accounting, accessibility, legal ops), and whether the first signed release is a 1.0 RC or a 0.9 preview.
