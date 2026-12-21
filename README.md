# OmniPDF

A local Windows PDF workspace: view, annotate, fill forms, sign, print, and OCR.
Open several documents at once — each PDF gets its own tab.

Built on [pdf.js](https://mozilla.github.io/pdf.js/) for rendering and
[pdf-lib](https://pdf-lib.js.org/) for document edits, wrapped in Electron.
Nothing leaves the machine.

## Requirements

- Windows 10/11 (electron-builder produces a per-user NSIS installer)
- Node.js 22+ and npm
- No Acrobat, Ghostscript, or other PDF tooling required

## Quick start

```bash
npm ci
npm start
```

## Verify

```bash
npm run selftest   # core checks: forms, annotations, rotation, delete, extract, signing, signatures, OCR, recents
npm run smoke      # Electron: rendering, text, widgets, tabs, find, metadata, print layout
```

## Chrome viewer for Gmail attachments

`chrome-extension/` is a separate Manifest V3 extension that opens PDFs in a
touch-friendly Chrome tab. It reuses the PDF.js renderer and adds an
**Open in OmniPDF** button beside PDF attachments in Gmail. This first Chrome
version is read-only: signing, OCR, annotation editing and form saving remain
in the desktop app. It requires Chrome 140 or newer and has no server
component; Gmail bytes go from the signed-in Gmail tab into local extension
storage only long enough for the viewer to consume them.

```bash
npm run chrome:build
```

Then open `chrome://extensions`, enable **Developer mode**, choose **Load
unpacked**, and select the `chrome-extension/` directory. Open a local PDF with
the toolbar's **Open** button, or use the Gmail attachment button/right-click
menu. The extension fetches Gmail attachments with the signed-in Gmail session
and keeps the bytes only until the viewer reads them.

The build step copies PDF.js and the app icons into ignored directories
(`chrome-extension/vendor/` and `chrome-extension/icons/`), so rerun
`npm run chrome:build` after changing `pdfjs-dist`. The viewer supports touch
pinch-to-zoom, trackpad pinch, fit width/page, search, page navigation and
printing. It is not published to the Chrome Web Store; load it unpacked for
local use.

For a Chrome Web Store upload ZIP, run:

```bash
npm run chrome:package
```

That writes `dist/chrome/OmniPDF-Chrome-<version>.zip` and its SHA-256 file.
The listing copy, permission justifications, privacy answers, screenshots and
promo tile are in `store/`; see `store/README.md` and [PRIVACY.md](PRIVACY.md).

To verify the packaged extension itself, run:

```bash
npm run chrome:smoke
```

It packages the ZIP, extracts it into a fresh temporary Chrome profile, loads
it through Chrome's DevTools pipe, and checks the fixture viewer's text layer
and the diagnostics panel in both the popup page and the actual action popup
opened by Chrome. The harness lives in `scripts/` and is not included in the
ZIP.

`selftest` runs against `assets/fixture.pdf` and is pure Node — no display needed.
`smoke` exits non-zero if the renderer fails to load, produce text, or exercise the
new renderer paths, including the two-finger pinch preview and commit.

To verify an installed Windows build's page-46 restore and taskbar Jump List,
opt in with a built NSIS setup:

```bash
npm run verify:packaged -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
```

Close OmniPDF before running the packaged check. The check installs the setup at
the normal per-user location, uses an isolated profile, saves page 46 of a
generated 60-page PDF, restarts the app, and checks that the page and offset are
restored. It then verifies that OmniPDF's Windows custom destination list
contains the recent PDF and switches to the "No recent documents" placeholder
after history is cleared. It restarts the installed build once more without
reopening the PDF and checks that the placeholder persists and that Windows'
automatic recent destinations do not bring the cleared PDF back. The installed
build is left in place; the user's existing OmniPDF Jump List is backed up and
restored. It is Windows-only and is not part of `npm run dist`, `selftest`, or
`smoke`.

To run the built setup interactively and fail on its exit status or a fresh
crash report, opt in with:

```bash
npm run verify:packaged-installer -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
```

Close OmniPDF first. The check launches the one-click setup without `/S`,
records its exit code, and compares Windows Error Reporting (WER) reports
before and after the run. It fails if the setup exits nonzero, times out, or
leaves a new OmniPDF report. If no WER report store can be read, it fails
rather than claiming a clean run. The setup installs at the normal per-user location
and launches the app when it finishes; the check closes that app afterward.
Use `--timeout` or `--wer-wait` to adjust the limits. It is Windows-only and is
not part of `npm run dist`, `selftest`, or `smoke`.

To smoke-test a built installer without interacting with it, run the setup
silently and verify its exit code, installed version, and new OmniPDF crash
reports:

```bash
npm run verify:installer -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
```

The default `install` mode launches the setup with a literal `/S`, waits for it
to exit, then compares Windows Error Reporting (WER) reports before and after
the run. It reads the installed `resources/app.asar` version (falling back to
executable metadata) and fails if the installer exits nonzero, the installed
version differs from the expected version, or a new OmniPDF report appears.
The expected version comes from the installer filename (for example
`OmniPDF-Setup-1.2.3.exe` expects 1.2.3); a filename without a version falls
back to `package.json`, so checking an explicit older setup does not require an
extra flag. `--runs <n>` repeats the install and version check, `--wer-wait
<seconds>` controls how long to wait for WER to publish a report, and
`--expect-version` overrides the expected version. Close OmniPDF first; install
mode leaves the target installed.

Clean uninstall mode installs and verifies the target, then runs its
uninstaller silently and fails unless the install directory is removed:

```bash
npm run verify:installer -- --mode uninstall --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
```

The uninstaller is discovered in the install directory; use `--uninstaller` to
override it. A successful run leaves OmniPDF uninstalled.

Upgrade mode installs `--from`, verifies that version, then installs
`--installer` over it, verifies the target version, and checks both steps for
new WER reports:

```bash
npm run verify:installer -- --mode upgrade \
  --from dist/1.2.3/OmniPDF-Setup-1.2.3.exe \
  --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
```

The baseline version is parsed from the `--from` filename; use
`--from-version` if it is not present. Upgrade mode leaves the target installed.
All modes verify the normal per-user install directory
(`%LOCALAPPDATA%\Programs\OmniPDF`). The one-click setup has no destination
switch, so the check cannot install into a custom directory; there is no
`--install-dir` option. All modes are Windows-only and are not part of
`npm run dist`, `selftest`, or `smoke`.

Git Bash rewrites a bare `/S` argument through MSYS path conversion to `S:/`,
so the installer would run interactively instead of silently. To pass the
literal NSIS switch manually from Git Bash, use either:

```bash
MSYS_NO_PATHCONV=1 ./dist/1.2.4/OmniPDF-Setup-1.2.4.exe /S
./dist/1.2.4/OmniPDF-Setup-1.2.4.exe //S
```

The smoke check passes `/S` through `child_process` without a shell, so it is
not affected by this conversion.

If no WER report store is readable, the check prints a warning and reports
"WER check unavailable" (a limited pass) instead of claiming the run was
crash-free. `--wer-root <path>` (repeatable) scans a specific store instead of
the system ones. `npm run test:installer` uses a temporary store and stub
executables to exercise the new-report failure, clean run, missing-WER, clean
uninstall, and upgrade paths without writing to the real WER archive or
installing OmniPDF.

## Auto-updates

Installed builds check a generic HTTPS feed shortly after launch and every six
hours, then download updates in the background. The update installs when you
quit, or immediately from the banner's "Restart now". The toolbar's persistent
"Updates" button shows the current state; once a build is downloaded it becomes
"Restart to update", even if the banner was dismissed. Nothing is discarded
silently: quitting with unsaved documents asks first, and "Restart now"
confirms which documents would be lost.

The feed URL lives in `build.publish[0].url` in `package.json` and points at
this repository's GitHub Releases feed. For local testing, or to point an
installed build at a different host, set `OMNIPDF_UPDATE_URL` before launch.

A release is the contents of `dist/`: `OmniPDF-Setup-<version>.exe`, its
`.blockmap`, and `latest.yml`. Bump `version`, move the notes into the
`CHANGELOG.md` section `## [<version>]`, commit the change, and push a matching
`v<version>` tag. The workflow in `.github/workflows/release.yml` is the only
step that publishes: it builds the installer from the tag, takes the release
notes from the same tag's CHANGELOG section, waits for CI to pass on that
commit, then uploads all three files to a draft release, downloads them again
to compare with the build, and only then publishes. Installed copies then pick
them up. A hand publish starts the same workflow and is taken back to draft at
once, so a wrong hand upload is not served while the build runs. A note edit
starts it too, but the release stays live until the build and CI are done and
its files are about to be replaced; then it goes to draft for the upload and
verification and is published again with the notes from the CHANGELOG. Do not
upload a release by hand. Update activity is logged to `updates.log` in the app
data directory (Help > Open Update Log).

The newest `v<major>.<minor>.<patch>` tag becomes the repository's latest
release. Older tags are published without that marker, so `latest/download`
keeps pointing at the newest version. Tags that are not
`v<major>.<minor>.<patch>` are rejected, and a release for one is moved back to
draft, so use a draft or prerelease for a documentation-only tag. If a run
fails after it takes a release back to draft, that release stays a draft until
a later run passes.

Serve the feed from a host that supports HTTP range requests (S3, R2, nginx);
without them electron-updater falls back to a full installer download.

Builds are **unsigned by default**, so SmartScreen warns on first install and
updates cannot be cryptographically attributed. For signed releases, add the
code-signing certificate and its password as the repository secrets
`CSC_LINK` and `CSC_KEY_PASSWORD` (or set them for a local `npm run dist`),
then add the certificate's publisher name as `win.publisherName` so
electron-updater verifies the downloaded installer before running it. Without
the signing secrets the release workflow builds an unsigned installer.

## Build, package and install

```bash
node scripts/png-to-ico.mjs     # only if you changed the icon drawing
npm run dist                    # electron-builder: dist/OmniPDF-Setup-<version>.exe
```

`npm run dist` produces a per-user NSIS installer (no UAC) in `dist/`, plus
`latest.yml` and `.blockmap` files used by updates. It creates Start Menu /
desktop shortcuts and registers an `Open with` handler for `.pdf`. It does
**not** change your default handler — Windows `UserChoice` is user-controlled,
so set that through Explorer if wanted. `scripts/install.ps1` remains as a
developer shortcut that copies `dist/win-unpacked` into place.

### Regenerating assets

The files in `assets/` are generated but committed, so a fresh clone builds and
tests without extra steps. To rebuild them:

```bash
powershell -ExecutionPolicy Bypass -File scripts/make-icon.ps1  # 512px master + all sizes
node scripts/png-to-ico.mjs                                     # pack the multi-size .ico
node scripts/make-fixture.mjs                                   # test PDF
```

`assets/ocr-sample.png` is the OCR fixture; without it the OCR checks are
skipped rather than failed. `assets/chrome-icon-128.png` is the store-specific
icon with 96px artwork inside 16px transparent padding; it is copied by
`chrome:build` into the extension.

## Layout

```
main.js               Electron main: app:// protocol, window, menu, IPC
preload.js            contextBridge surface (no Node in the renderer)
src/main/updater.js   update feed, background download, install-on-quit
src/main/recent.js    recently opened PDFs (persisted locally)
src/main/signatures.js saved drawn/imported signature images
src/core/edit.js      form filling, annotation flattening, rotate/delete, extract
src/core/sign.js      local signing identity + PKCS#7 signing
src/core/ocr.js       tesseract worker + searchable-PDF construction
src/core/util.js      WinAnsi sanitising, colour parsing
renderer/app.js       viewer, annotations, widgets, search, dialogs
renderer/index.html   markup
renderer/styles.css   theme
scripts/              install, icon, fixture, selftest, one-off removal helper
```

`src/core/*` deliberately contains no Electron imports, which is why the test
suite can exercise it in plain Node.

## How it works

**Tabs.** Each open document is a tab with its own pdf.js document, page order,
rotations, annotations and form values. Switching tabs tears down the page DOM
and rebuilds it from that tab's state, so only the active tab holds live
elements. Opening the same path twice focuses the existing tab instead of
duplicating it; closing a dirty tab asks before discarding. Ctrl+T / Ctrl+O open
a file in a new tab, Ctrl+W closes one, Ctrl+Tab and Ctrl+Shift+Tab cycle.
Ctrl+P prints, Ctrl+D shows document properties, and Ctrl+G focuses the page
box. PageUp/PageDown step pages, while Ctrl+Home/End jump to the first or last
page. F3 and Shift+F3 move through find results.

**Serving.** The renderer is served over a custom `app://bundle` scheme rather
than `file://`, so ES modules and module workers load normally. `/vendor/*` maps
to `node_modules/pdfjs-dist`. Chromium's code caches are cleared on launch —
otherwise a previously compiled renderer module can shadow edits on disk, which
produces confusing "my fix did nothing" behaviour.

**Coordinates.** Annotations are stored in PDF user space, not screen space, so
they survive zoom and page rotation. Screen mapping is done with the viewport's
affine transform directly; pdf.js v6 removed the `PageViewport` conversion
helpers this originally used.

**Zoom.** Ctrl/Cmd-wheel, touchpad pinch, the toolbar controls and two-finger
touch pinch all use the same bounded scale. Touch pinch previews with a CSS
transform while the fingers move, then commits one page resize at the final
scale and keeps the PDF point under the gesture in place.

**Save pipeline.** Order matters: fill forms → draw annotations → apply
rotations → delete pages (descending, so earlier indices stay valid). Annotations
are flattened into page content, so they are no longer editable after a save.
A signed PDF is written byte-for-byte; making further edits asks before saving a
modified copy without the prior signature.

**Signing.** A self-signed RSA-2048 identity is created on first use at
`%APPDATA%\OmniPDF\signer.p12`. The signature is a detached PKCS#7 over the
document byte range (placeholder via `@signpdf/placeholder-pdf-lib`, applied by
`@signpdf/signpdf`). The visible signature can be drawn with a mouse, pen, or
touch, or imported as PNG/JPEG. After choosing Sign, click the page once to
place the dashed box, drag it, then choose **Add signature** and draw or import
the signature. That places a movable preview; drag it to its final position and
choose **Sign document** to apply the PKCS#7 signature immediately. **Save**
only writes the file: it refuses while an unapplied preview is on the page. The
**×** button discards the preview, and Undo after signing returns to the movable
preview. Print and Extract use the document's current bytes, so they include a
signature only after **Sign document**. Saved signatures live under
`%APPDATA%\OmniPDF\signatures` and are embedded as an appearance; they do not
change the signing identity.

**History.** Each tab keeps up to 40 document snapshots. The toolbar arrows
walk backward and forward through form edits, annotations, page rotation and
deletion, OCR, signing, and saves. Snapshots include the PDF bytes for
operations that rewrite the document, so going back after signing or OCR
restores the earlier PDF rather than only its visible annotations.

**Printing.** Print uses the current document state, including pending form
values, annotations, rotations and deletions. Those edits are flattened into a
temporary PDF, each page is rendered at 150 DPI, and the result is handed to
Chromium's system print dialog. Printing never saves or changes the open file.

**Recent files and properties.** The ten most recently opened or saved PDFs are
stored in `recent.json` under the app data directory and shown on the start
screen and under File > Open Recent. Missing files are pruned automatically.
File > Properties (Ctrl+D) shows metadata, PDF version, page size, file size and
location. Find results can be stepped with the toolbar arrows or F3/Shift+F3.

**OCR.** Pages are rasterised at 200 DPI, recognised by tesseract, then replaced
with the image plus an invisible, word-positioned text layer.

## Known limitations

- **Annotations flatten on save.** They become page content and cannot be edited
  or removed afterwards.
- **Signatures are tamper-evident, not identity-verified.** There is no
  third-party CA, so verifiers report the signer as unknown unless they
  explicitly trust the generated certificate. A drawn or imported signature is
  only a visible appearance; importing a `.p12` identity is still unsupported.
- **OCR rasterises.** Correct for scans; wrong for vector documents.
- **No page reordering.** Deletion, rotation and extraction only. pdf-lib's
  page-tree mutation silently corrupted ordering, so the feature was removed
  rather than shipped broken.
- **No XFA.** Deprecated in PDF 2.0 and proprietary; AcroForm only.
- **No text editing or PDF/A validation.**
- **Printing rasterises.** Printed pages go through the system print dialog at
  150 DPI; very large documents take longer to prepare and use more memory.
- **Windows only**, due to the packaging and install scripts.
- **Auto-updates are unsigned until a certificate is configured.** SmartScreen
  warns on first install; set the signing secrets before distributing.

## Notes for future sessions

- `scripts/force-remove-xchange.ps1` and `scripts/finish-remove-xchange.ps1`
  are one-off tools written to remove PDF-XChange Editor on this machine after
  its MSI cache went missing (installer error 1612). They are not part of the
  app; keep or delete as you like.
- If the taskbar shows a stale icon after a rebuild, Windows is serving
  `%LOCALAPPDATA%\Microsoft\Windows\Explorer\iconcache_*.db`. Stop Explorer,
  delete those files, and restart it.
