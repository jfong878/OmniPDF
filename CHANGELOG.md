# Changelog

All notable changes to OmniPDF are recorded here. Releases follow Semantic
Versioning.

## [1.2.8] - 2026-12-31

### Fixed

- This fix covers any PDF: memory is freed as you scroll, and pages and
  thumbnails redraw after a graphics crash. Each visited page kept a full-page
  page canvas and a full-page annotation overlay (about 17 MB each for a
  5104x6592 scanned page), so graphics memory rose with every page visited
  until the graphics process crashed on a 120-page scanned book. Far pages now
  release both canvases and their decoded page image as you scroll, and render
  again when they come back. Annotation overlays are full size only for pages
  near the viewport.
- After a graphics crash, pages and thumbnails redraw instead of staying blank
  or turning black. The main process sends a GPU-lost event, and the window
  clears stale render flags, replaces the affected page, thumbnail and
  annotation canvases with new ones, and redraws the pages near the viewport
  and the thumbnail strip. `npm run smoke` now checks this recovery path.
- Decoded page image data is released after page renders, thumbnails, print
  and OCR, and when you scroll away, switch tabs or switch pages in a tab.

### Updating

- Installed copies of OmniPDF (1.2.7 or earlier) check for updates shortly
  after launch and every six hours, download 1.2.8 in the background, and
  install it when you quit. Choose **Restart now** in the update banner to
  install at once, or choose **Help > Check for Updates…** to check by hand.
- You can also download `OmniPDF-Setup-1.2.8.exe` from the GitHub release
  page and run it. This release is unsigned, so Windows SmartScreen may ask
  you to confirm before it installs.

## [1.2.7] - 2026-12-21

### Fixed

- Every thumbnail now shows the whole page, for any PDF: pages with /Rotate 90,
  180 or 270 (or an inherited /Rotate), tiny or huge MediaBox and CropBox
  sizes, very tall or very wide pages, mixed page sizes, shifted or inherited
  MediaBox entries, /UserUnit and CropBox pages all draw the full rotated
  MediaBox in the strip. The fit is recomputed from the page's real rotated
  size on every render, in-app rotation, window resize and display scale
  change (1x to 2x), never inherits the main view zoom, and is guarded in CSS
  (page aspect ratio plus height limits and object-fit: contain) so a bitmap
  can never be clipped or cropped to the CropBox. Plain `npm run smoke` now
  checks a 48-page size/rotation/crop grid, zoom, window resize and rebuild,
  and `npm run selftest` checks 240 fit combinations and the page-box reader;
  either run fails loudly if a thumbnail is clipped or zoomed.
- Zooming a long PDF no longer blanks the pages just outside the viewport.
  After a burst of zoom clicks the deferred bitmap release blanked every page
  outside a 300 px band, including the pages the pre-render margin keeps
  ready, so scrolling one page could land on a 1x1 canvas for seconds. The
  release now keeps every page in the pre-render margin, never blanks a page
  that is on screen, and stops instead of blanking anything if the reader
  scrolls while it runs. The Chrome extension's viewer gets the same fix.
- A page the release has already blanked shows its thumbnail the moment it is
  scrolled or jumped to, instead of a white 1x1 canvas until the full render
  lands. Jumping ten pages after zooming out measured six blank pages for 2.9
  seconds before this; the thumbnail appears at once and the full render
  replaces it. A page that has never been painted gets the same preview, since
  the viewer now tracks whether a page actually holds a bitmap instead of
  guessing from the canvas size.
- The zoom-settle band is computed from the viewer's scroll offset and each
  page's cached position, not with a rectangle read for every page: at 1,024
  pages the old check forced two synchronous layout passes on every zoom.
- The settled refresh renders the pages the reader can see first, then works
  outward, so a page on screen is never queued behind the pages above it. Each
  zoom step also stops re-blanking the ~1,000 already-blank canvases, which
  was one canvas reset per page per step.
- Page renders now preempt the thumbnail strip. Decoding every thumbnail of a
  1,024-page book up front starved the pages the reader was waiting for, so a
  page could stay blank for seconds even when the release had treated it
  correctly. The strip pauses while a page is rendering, bounded so a stuck
  render cannot stop it.
- The page navigator now follows a scroll as it happens. A long scroll kept
  resetting the trailing timer that tracked the current page, so the page
  number and the strip stayed on the old page until the reader paused. The
  strip also scrolls to the current page before it refills its window, which
  can take a second per thumbnail, and a scroll that kept moving restarted
  that refill before it reached the strip. Scrolling the strip itself keeps it
  under the reader's control for a moment, instead of pulling it back.

### Updating

- Installed copies of OmniPDF (1.2.6 or earlier) check for updates shortly
  after launch and every six hours, download 1.2.7 in the background, and
  install it when you quit. Choose **Restart now** in the update banner to
  install at once, or choose **Help > Check for Updates…** to check by hand.
- You can also download `OmniPDF-Setup-1.2.7.exe` from the GitHub release
  page and run it. This release is unsigned, so Windows SmartScreen may ask
  you to confirm before it installs.

## [1.2.5] - 2026-11-30

### Fixed

- Zooming a long PDF no longer stalls. The viewer measures page positions once
  per zoom step instead of reading every page's layout mid-resize, so a
  460-page book zooms in well under a second instead of several seconds. The
  Chrome extension's viewer gets the same fix.
- Deleting the page that holds a signature box placed before the sign dialog
  now discards the box, says so in the status line, and one Back restores the
  page and the box together, matching the placed-signature case.

## [1.2.4] - 2026-11-23

### Fixed

- Removed the SpiderBanner plugin from the NSIS one-click installer. Its
  unloaded DLL crashed at exit; the installer now shows the standard progress
  page and exits cleanly for interactive and silent installs.
- An empty OmniPDF history now commits a custom "Recent Documents" category
  containing a non-file "No recent documents" item. Windows otherwise restores
  its automatic Recent category, which can include unrelated PDFs. The empty
  state is also committed on first launch.

## [1.2.3] - 2026-11-22

### Fixed

- The viewer text-layer smoke check now waits for the viewer module to expose
  `window.__smokeTextLayer` (up to 15 seconds) instead of probing immediately
  after `did-finish-load`. The race with module fetch timing made the check
  fail intermittently.

## [1.2.2] - 2026-11-22

### Fixed

- Reopening a PDF now centers the saved page in the left thumbnail navigator
  immediately, including deep into long documents. Thumbnails reserve their
  page aspect ratio and the current page renders first, so the strip no longer
  reflows and pushes the active thumbnail out of view while it fills in.
- The Windows taskbar Jump List now mirrors the in-app recent-document history.
  Removing a file from either list removes it from both and drops its saved
  reading position. Clearing the in-app history only empties OmniPDF's own
  Jump List category; it never clears the machine-wide Windows recent-documents
  list.

### Verified

- `npm run smoke` reopens page 46 of a 60-page document and checks that the
  viewer, page field and centered active thumbnail all match the saved place
  immediately, throughout thumbnail rendering, and after every thumbnail has
  rendered. The mid-render samples catch the strip reflowing under the active
  page, which the final recenter would otherwise mask.
- `npm run selftest` covers the exported annotation colors, fonts and geometry
  as well as saved reading positions, including legacy recent-file files and
  removal.

## [1.2.1] - 2026-11-20

### Added

- Annotation editing now includes Draw color and width choices, Text color,
  font and size choices, and move/resize handles with undo/redo history.

### Fixed

- Text annotation previews now scale with the page zoom instead of rendering at
  a fixed CSS-pixel size, so notes keep the size shown in the editor when the
  annotated PDF is saved and reopened. Preview fonts now use
  PDF-metric-compatible families (Arial, Times New Roman, Courier New) so the
  editor matches the flattened PDF.

### Verified

- The installed Windows build saved and reopened green ink and a purple serif
  note at 196% zoom; the reopened note measured within 6 px of the editor's
  resized preview, and the exported PDF contained the exact colors and
  Times-Roman font.

## [1.2.0] - 2026-11-19

### Added

- Editable zoom percentage in the desktop toolbar. Click the zoom label, type a
  value such as `150` or `150%`, and press Enter or leave the field to apply it.
  Values are clamped to 25–500%; Escape or an invalid entry restores the
  current zoom.

### Fixed

- Fit-width now gives every page in a mixed-size PDF the same displayed width.
  Each page is scaled relative to its own native width, so Letter, A4, wide
  printouts and scanned pages line up instead of changing width page by page.
- Ctrl/Cmd-wheel and touchpad pinch zoom no longer resize every page on every
  event. The viewer previews the zoom with a CSS transform and commits a single
  page resize after the gesture, in both the desktop reader and the Chrome
  extension viewer.
- The "up to date" update message now names the running app version instead of
  the feed's latest version. The feed can be older than a local build that has
  not been published yet, which made the app report a stale version.

### Verified

- `npm run smoke` opens a mixed-size fixture and a page-size variant at uniform
  widths (`1202`, `1202`, `1202`) and verifies that typing `150%` applies 1.5×
  zoom and a `150%` label.
- `npm run chrome:smoke` sends a synthetic Ctrl-wheel gesture and verifies the
  page width stays unchanged during the preview transform, then commits once
  after the gesture.
- A packaged desktop probe verified typed zoom values, the 500% clamp, and
  uniform widths across all pages.

## [1.1.1] - 2026-11-18

### Added

- Two-finger pinch-to-zoom in the desktop viewer. The gesture previews with a
  CSS transform and commits one page resize at the final scale, keeping the PDF
  point under the fingers. Single-finger scrolling, Ctrl/Cmd-wheel and touchpad
  pinch are unchanged.
- Graphics-process (GPU) exits are appended to `gpu-process.log` in the desktop
  reader's user data folder (`%APPDATA%\omnipdf\gpu-process.log` on Windows),
  one JSON line per exit with timestamp, exit code, reason and service name.
  The diagnostic only records; it never changes how pages render.
- Documents open at fit width, so Letter, A4, wide printouts and scanned books
  share the same on-screen page width instead of each opening at a fixed zoom.

### Fixed

- Two-finger pinch now works on Windows touchscreens. Chromium was exposing
  touch points but not TouchEvent handlers to the desktop reader, so the
  gesture never reached the viewer; touch events are now enabled explicitly.
- Zoom changes no longer reset a page's render queue. A cancelled render now
  finishes unwinding before the new scale starts, and a render that resolves
  after cancellation is discarded instead of painting a stale bitmap over the
  newest one, in both the desktop reader and the Chrome viewer.
- Zooming no longer flashes a white or blank page while the delayed
  high-resolution rerender is in flight. Pages now render into an offscreen
  canvas and replace the visible bitmap in one step, in both the desktop reader
  and the Chrome viewer.

### Verified

- `npm run smoke` commits two synthetic two-finger pinches in a row. The
  second lands while the first commit's rerender is still in flight and cancels
  it; only the final scale's rendered key, viewport and visible ink are checked.
- Launching the packaged 1.1.1 build with a temporary profile and terminating
  its GPU process wrote a timestamped `exitCode: -1` / `reason: crashed` entry
  to `gpu-process.log`, and the reader stayed open.

## [Unreleased]

### Added

- Inserted annotations can be dragged while any annotation tool is active, so
  a text note or box can be moved immediately after it is created without
  switching to Select first.
- A placed signature is a movable preview until **Sign document** is chosen;
  that applies the digital signature immediately, and **Save** now only writes
  the file. The preview can be discarded with its **×** button, and Undo after
  signing returns to the movable preview.
- Chrome Web Store release packaging with `npm run chrome:package`, a compliant
  128px store icon, privacy policy, listing copy, screenshots, and promo tile.
- A **Diagnostics** panel in the Chrome extension popup that lists recent Gmail
  fetch and transfer failures with the failing stage, message, filename, HTTP
  status, byte count, elapsed time, and a redacted Gmail attachment URL; any
  other scheme or host is dropped. Entries stay
  in local extension storage, are capped at 25, and can be copied or cleared.

### Fixed

- Gmail attachment detection now handles Gmail's current attachment-card markup,
  where the anchor's accessible text concatenates "Preview attachment …" and
  the PDF filename without whitespace. The injected button now uses the clean
  filename instead of the concatenated label.
- Gmail PDF detection no longer requires the filename to appear in the link
  itself. Names are also read from the attachment card, nearby titles and
  labels, and URL parameters, and unnamed attachment links are recognised by
  PDF labels and icons.
- The Chrome viewer reserves the scrollbar gutter before fitting the first
  page, so a document that introduces a vertical scrollbar opens at the true
  fit width instead of overflowing horizontally by the scrollbar width.
- A per-page render error in the Chrome viewer now keeps its explanation
  visible when the failed page scrolls into view. The observer's redundant
  render no longer clears the card and leaves the page blank.

### Verified

- `npm run smoke` also holds a page's text-layer request open across a page
  rebuild in both the desktop reader and the Chrome viewer. The stale response
  resolves after the rebuilt page renders, and must leave that page's text
  layer and text item cache untouched.
- Live Gmail attachment test on 2026-11-17: the production `gmail.js` injected
  both **Open in OmniPDF** buttons on a signed-in message, fetched a 5.0 MB PDF
  (`%PDF-1.4`), stored the `pending:` transfer, and sent `open-transfer` to the
  viewer. The refreshed Store Gmail screenshot is a sanitized 1280×800 mockup;
  all message content and attachment labels are placeholders.
- Packaged Chrome extension on 2026-11-18 in Chrome for Testing 158: small
  (306×396) and wide (1584×612) PDFs opened at the measured fit width; a
  19-click rapid zoom to 500% produced no blank or black frames across 79
  samples; and an injected page-2 render failure showed only that page's error
  card while pages 1 and 3 rendered.
- Store asset audit on 2026-11-18: every screenshot and the promo tile uses
  fictional content only. The viewer and search screenshots were regenerated
  from the real Chrome viewer with the fictional Northwind Community Picnic
  sample document, which matches the fictional Gmail mockup.

## [1.1.0] - 2026-11-05

### Added

- Movable signature placement: choose Sign, click a page, drag the dashed box,
  then confirm or cancel.
- Per-tab document history with toolbar back/forward arrows. Snapshots cover
  form edits, annotations, rotation/deletion, OCR, signing and saves.
- Printing from the current document state (Ctrl+P), with pending edits
  flattened and pages rendered for the system print dialog.
- Ten-item recent-files list on the start screen and under File > Open Recent.
- Fit page and actual-size zoom controls, plus Ctrl+2 and Ctrl+1 shortcuts.
- Find-result stepping with toolbar arrows, F3/Shift+F3, and Escape to clear.
- Page navigation shortcuts: Ctrl+G, PageUp/PageDown, Ctrl+Home/End.
- Document properties dialog (Ctrl+D) with metadata, page size and file size.

### Fixed

- Late change events from detached form widgets could overwrite restored state
  and truncate the redo branch; detached inputs are now ignored.

### Verified

- `npm run selftest` covers core editing, signing, OCR and recent-file storage.
- `npm run smoke` verifies find navigation, metadata, recent-list rendering and
  print-page preparation (3 fixture pages rendered at 1275px wide).
- A live-renderer CDP pass verifies fit page, fit width, actual size and zoom-in,
  find next/previous and F3, Escape clearing, and keyboard page navigation.

## [1.0.7] - 2026-11-04

### Fixed

- Restored click-to-place signing on blank page areas. The PDF form layer was
  covering the full page and swallowing pointer input before it reached the
  signature/annotation overlay.
- Form fields remain clickable independently of the page overlay.

### Verified

- Drawn signatures: mouse drawing reached the Sign dialog and embedded a
  signature in the PDF.
- Imported signatures: PNG import populated the pad, saved the signature to
  the local library, and embedded it in the PDF.
- `npm run selftest`, `npm run smoke`, and form-field pointer checks pass.

## [1.0.6] - 2026-11-03

### Fixed

- JPEG-2000 and JBIG2 image-only scans render correctly with bundled PDF.js
  WASM decoders and ICC-profile support.
- Zoom buttons are incremental; Ctrl/Cmd-wheel and touchpad pinch work, with
  bounded canvases to avoid high-zoom crashes.

### Added

- Reusable drawn and imported signatures, with signed PDFs preserved
  byte-for-byte and their PKCS#7 signature intact.
