# Lumen Compiler Workflows and Release Pipeline Plan

This plan covers the three GitHub Actions workflows that compile, test, package, and release Lumen for Linux. It is the delivery layer for the working prototype, not the polished-app rewrite.

## Goals

- Every push and pull request is checked without secrets.
- Every push to `main` produces downloadable Linux x64 `.AppImage` and `.deb` files.
- A `v*` tag, or a versioned `package.json` change on `main`, produces a GitHub Release with the installers, checksums, and update metadata.
- The release job refuses to publish when the tag and `package.json` version disagree.
- No private Actions minutes are required; the main repo is public.
- No OpenAI models, keys, or packages are involved in any workflow.

## Workflow map

| Workflow | Trigger | Runner jobs | Output | Release side effect |
|---|---|---|---|---|
| `ci.yml` | Push to `main`, pull request | Typecheck, unit tests, build, fixture Electron e2e, real X11 capture + `xdotool` e2e under Xvfb + openbox | `lumen-e2e-results` artifact with screenshots | None |
| `linux-packages.yml` | Push to `main`, `workflow_dispatch` | Typecheck, unit tests, AppImage + deb build, checksums | `lumen-linux-x64-installers` artifact | None |
| `release.yml` | Push of a `v*` tag, or a `package.json`/`release.yml` change on `main` | Version gate, typecheck, unit tests, AppImage + deb build, checksums, asset upload | GitHub Release assets | Resolves `v<package version>` (or the pushed tag), creates the tag if needed, uploads assets, then publishes as latest |

Only `Hocine123321/lumen-desktop` runs the jobs. The former `lumen-desktop-ci` mirror keeps the same code but skips its jobs, so there are no duplicate runs or billing failures.

## 1. `ci.yml` — the verification compiler

### What it runs

1. Node 24, pnpm 11, Electron runtime libraries, `xvfb`, `openbox`, and `xdotool`.
2. `pnpm install --no-frozen-lockfile` until `pnpm-lock.yaml` is committed.
3. `pnpm typecheck` for node and web TypeScript projects.
4. `pnpm test` for the unit suite (state machine, policy, scripted provider, Gemini adapter, xdotool command builder).
5. `pnpm build` for the Electron main, preload, and renderer bundles.
6. `xvfb-run -a pnpm test:e2e` for the fixture capture/driver path.
7. `xvfb-run -a -s "-screen 0 1280x1024x24" bash -c 'openbox --sm-disable …; pnpm test:e2e:x11'` for the real X11 path:
   - Electron `desktopCapturer` must return a screen source, not the fixture.
   - The UI must show capture mode `screen`.
   - `xdotool` must move the cursor and type into the real focused scratch field.
   - The action log must name `xdotool type`.
   - A screenshot is saved for inspection.

### Why real X11 in CI matters

The fixture path is deterministic and cheap, but it does not exercise the actual Linux capture or input stack. The Xvfb + openbox run exercises the real `desktopCapturer` and `xdotool` code without requiring a physical desktop.

It still does **not** prove:

- Real-compositor click-through, because Xvfb + openbox is not the user’s desktop compositor.
- macOS/Windows permissions, because there are none on Linux.
- Real Gemini calls, because no key is used in CI.
- A physical multi-monitor or HiDPI layout.

Those remain in the manual checklist in [PROTOTYPE.md](PROTOTYPE.md).

## 2. `linux-packages.yml` — the installer compiler

### Trigger

- Push to `main`.
- Manual `workflow_dispatch`.

### Build steps

```bash
pnpm install --no-frozen-lockfile
pnpm typecheck
pnpm test
pnpm dist:linux
```

`pnpm dist:linux` runs:

```bash
electron-vite build &&
electron-builder --linux AppImage deb --x64 --publish never
```

Expected files in `release/`:

| File | Purpose |
|---|---|
| `Lumen-x86_64.AppImage` | Portable Linux x64 executable |
| `lumen_amd64.deb` | Debian/Ubuntu x64 package; declares `xdotool` dependency |
| `SHA256SUMS.txt` | SHA-256 checksums for both installers |
| `latest-linux.yml` | Electron updater metadata for a future `electron-updater` integration |

The workflow uploads the four files as the `lumen-linux-x64-installers` artifact for 14 days. Nothing is published to Releases from this workflow.

### Why split this from `release.yml`

- Every main commit gets installers without creating a release.
- A failed package build is visible before a release tag exists.
- Release tags only do release work; they do not rebuild on every push.

## 3. `release.yml` — the GitHub Release compiler

### Trigger and permissions

- Trigger: push of a tag matching `v*`, or a `package.json`/`release.yml` change on `main`. The branch path lets a versioned package commit create `v<package version>` (and its tag) if it does not exist.
- Permissions: `contents: write` so the workflow can create the tag, create/edit the GitHub Release, and upload assets with `GITHUB_TOKEN`.
- Job is guarded to `Hocine123321/lumen-desktop`.

### Version gate

Before installing dependencies, the workflow resolves the intended tag and runs:

```bash
node scripts/check-release-version.mjs "$tag"
```

On a tag push, `$tag` is `GITHUB_REF_NAME`. On a main branch push, it is `v` plus the `package.json` version. The script requires that value to equal `v` plus the `package.json` version. Examples:

- `package.json` version `0.1.0` requires tag `v0.1.0`.
- A tag `v0.2.0` with version `0.1.0` fails before building or publishing.

This prevents a release whose tag, package metadata, and artifacts disagree.

### Release steps

1. Check out the full tag/commit history.
2. Resolve the release tag and verify it against `package.json`.
3. Install dependencies.
4. Run `pnpm typecheck` and `pnpm test`.
5. Build with `pnpm dist:linux`.
6. Write `release/SHA256SUMS.txt` for the AppImage and deb.
7. Create a **draft** GitHub Release with generated notes. On a branch push, this uses `--target $GITHUB_SHA` and creates the missing `v0.1.0` tag; on a tag push, it uses the existing tag.
8. Upload the AppImage, deb, checksums, and `latest-linux.yml` with `--clobber`.
9. Publish the draft as the latest release.

The draft-first flow means a partial upload is not visible as a normal release. Re-running the workflow finds an existing release and re-uploads the assets instead of failing at creation.

### Assets

| Asset | Required | Notes |
|---|---|---|
| `Lumen-x86_64.AppImage` | Yes | 123 MB class; chmod +x; no signing |
| `lumen_amd64.deb` | Yes | 97 MB class; depends on `xdotool`; no signing |
| `SHA256SUMS.txt` | Yes | SHA-256 for both installers |
| `latest-linux.yml` | If generated | Uploaded for a future `electron-updater` integration; the app is not wired to auto-update yet |

### Release notes

`gh release create --generate-notes` generates notes from commits since the previous release. The release title is `Lumen <tag>`. If the user wants curated notes, replace `--generate-notes` with a file or add a `CHANGELOG.md` policy later.

## How to cut a release

1. Decide the version. `0.1.0` is the first prototype release.
2. Update `package.json` to that version.
3. Commit the version bump (and release workflow/package metadata changes if needed).
4. Push `main` to the public repo. The `package.json` path triggers the Release workflow, which creates `v<version>` if it is missing.
5. Alternative: push the matching tag yourself after the package build is green:

```bash
git tag -a v0.1.0 -m "Lumen 0.1.0 prototype"
git push github v0.1.0
```

6. Watch the `Release` workflow. It must pass the version gate, tests, build, checksums, draft creation, tag creation (when needed), upload, and publish.
7. Open the GitHub Release and confirm:

- `Lumen-x86_64.AppImage`
- `lumen_amd64.deb`
- `SHA256SUMS.txt`
- `latest-linux.yml`

8. Download both installers and verify the checksums on Linux:

```bash
sha256sum -c SHA256SUMS.txt
```

9. Run the manual checklist in [PROTOTYPE.md](PROTOTYPE.md) on a real X11/XWayland desktop.

**First release status:** `v0.1.0` was created from `9ea3c08` and published successfully by [Release run 51176066355](https://github.com/Hocine123321/lumen-desktop/actions/runs/51176066355). The workflow created the missing tag from the versioned package commit; the direct pre-existing-tag path has not been exercised separately yet.

## Release channels and future tags

| Channel | Tag pattern | When |
|---|---|---|
| Prototype | `v0.1.0`, `v0.1.1` | First working vertical slice |
| Beta | `v0.2.0-beta.1` | After Plan 2 starts and needs wider testing |
| Stable | `v1.0.0` | After the polished rewrite, signing, and benchmark |

Current `release.yml` treats every `v*` tag as a normal latest release. Pre-release handling (`gh release create --prerelease` for tags containing `-`) is a planned improvement, not implemented yet.

## Rollback and recovery

| Problem | Recovery |
|---|---|
| Release job fails before the draft is created | Fix the workflow, re-run the tag job |
| Release job fails during upload | Re-run; existing release is found and assets use `--clobber` |
| Installer is wrong after publishing | Re-run after fixing the build, or upload a replacement asset on a new patch tag |
| Version mismatch | Bump `package.json`, commit, delete the bad tag/release, and create a new tag |
| Bad release should be hidden | Mark it as a draft or delete the GitHub Release; keep the tag only if it is still correct |
| Workflow needs a test before tagging | Use `linux-packages.yml` on `main`; the package.json-triggered Release path now creates the missing tag and release together |

## Security and permissions

- `ci.yml` and `linux-packages.yml`: `contents: read`; no secrets.
- `release.yml`: `contents: write`; only `GITHUB_TOKEN` is used to create and publish the Release.
- No signing keys, Apple certificates, Gemini keys, or OpenAI keys are present in any workflow.
- The build steps cannot create a release on a pull request.
- Third-party actions are pinned to major versions; pinning to full SHAs is a future hardening step.
- Artifacts are retained for 7 days (e2e) or 14 days (installers).
- Checksums are generated in the workflow and uploaded with the installers.

## Known gaps

- The AppImage and deb are **unsigned**. Linux may show an unknown-publisher warning on some desktops.
- The branch-triggered release path has run for `v0.1.0`; the direct pre-existing `v*` tag push path has not yet run separately.
- No `pnpm-lock.yaml` is committed; workflows use `--no-frozen-lockfile`. Commit the lockfile, then switch to `--frozen-lockfile` and restore pnpm caching.
- `latest-linux.yml` is uploaded, but the app does not use `electron-updater` yet, so builds do not auto-update.
- Linux x64 only; no arm64, rpm, Snap, Flatpak, Windows, or macOS package.
- No SBOM, build provenance attestation, reproducible-build check, or signed checksums.
- No release-candidate/pre-release distinction yet.
- The GitHub Release has generated notes, not a curated user changelog.
- Real-compositor click-through, TCC permissions, and real Gemini calls remain manual checks.

## Open decisions

1. Should the first release be `v0.1.0` or `v0.1.0-prototype`?
2. Should release notes be generated or curated from `CHANGELOG.md`?
3. Should the app remain unsigned until Plan 2, or should Linux signing/GPG checksums be added now?
4. Should arm64 installers be added before the first release tag?
5. Should `latest-linux.yml` be published even though auto-update is not wired yet?
6. Should the old `lumen-desktop-ci` mirror be archived now that the main repo is public?
