# Platform notes: 0.1.0-rc1 on Linux, macOS and Windows

Task 6.2m. The input to 6.2r. Nothing was fixed here: each fix below is a proposal.

## What was measured

Gate `6.2h`, attempt 1: `measure.yml` run 51989965062 at `0d488cd`, on the installers of run 51912231454 (`7158f29`). Evidence: `/logs/ci/6.2h/accepted/` (the row of 6.2m writes it as `/logs/ci/6.2/`). The captures are not committed.

| System | Machine | App measured | Webview |
|---|---|---|---|
| Linux | `ubuntu-24.04`, x64 | installed rc1 `.deb` | WebKitGTK 2.52.6 |
| macOS | `macos-26`, arm64 | **a debug build of `7158f29`, not the rc1 `.dmg`** (DECISIONS #080) | the system's WKWebView |
| Windows | `windows-2025`, x64 | installed rc1 `.msi` | WebView2 158.0.4370.61 |

- The installed rc1 app from the `.dmg` and from the `.msi` each launched and exported a PDF holding the title, the text and the image.
- one-workflow: 7 of 7 steps passed on all three.
- Screenshots: `essay-fixture.md` in Produce mode, 800 px wide, device pixel ratio 1, light theme.
- A second Linux run, used for diagnosis only: the same rc1 `.deb` in an amd64 Ubuntu 24.04 container on a Mac, by the principal (`/logs/principal/6.2/linux-x64-rc1/`).

## Divergences

Sizes: **S** = one small task (configuration or a few lines, with its test). **M** = one task that adds a file to the app or changes several modules. **none** = accept.

"Seen" means it is in the captures. "Read" means it comes from the source code and nobody has tried it.

| # | Area | Linux | macOS | Windows | Basis | Proposed fix | Size |
|---|---|---|---|---|---|---|---|
| P1 | Text font | an Arial/Helvetica-like face; DejaVu Sans in the container run | Avenir | Arial | Seen. `App.css:2` asks for `Inter, Avenir, Helvetica, Arial, sans-serif`, and the app ships no font file | Ship Inter with the app and load it with `@font-face`. It adds a licensed file to the repository and the installers, so it needs Michael's OK and a DECISIONS note | M |
| P2 | Code font | a DejaVu-like monospace | a Menlo-like monospace | a Consolas-like monospace, visibly narrower | Seen. No file names a code font; `raw` boxes ask for `ui-monospace,monospace` (`schema.ts:89`) | Accept. If P1 is taken and identical code blocks are wanted, ship one monospace face in the same task | none |
| P3 | Scroll bars | thin overlay bar; takes no width | none painted, but the layout leaves about 17 px at the right | classic bar with arrows, 15 px wide | Seen: the save-style banner ends at x = 774, 757 and 759 of 800 | Accept the system's scroll bars. The centred column moves by a few pixels and nothing is cut off | none |
| P4 | Window height | 600 px of page | 568 px of page; the bottom 32 px of each capture is blank | 600 px of page | Seen (`screenshots.json`). The cause is not known, and it was seen on the debug build only | Check the installed app by hand at 6.4. No change unless a control is cut off | none |
| P5 | Dropping an image file on the editor | the file never reaches the page | the same | the same | **Read.** `tauri.conf.json` leaves `dragDropEnabled` at its default, on. `tauri-runtime-wry` 2.11.4 then answers every native drop as handled, so `image-paste.ts`'s `handleDrop` gets nothing. PRD task 2.6 promises paste **and drag**; the e2e specs test paste only | Set `"dragDropEnabled": false` on the window (the app listens for no Tauri drag event), add a test of the drop route, and drop a real file on each installed app | S |
| P6 | Dragging inside the editor (an image or selected text) | text: passes; image: unclear, since `wry` takes drags that carry a list of addresses | may be blocked | blocked | **Read.** Tauri's own note on `drag_drop_enabled`: disabling it "is required to use HTML5 drag and drop on the frontend on Windows". On macOS, `wry` 0.55.1 does not pass a handled drop on to the webview | The same setting as P5, then try both drags on each system | with P5 |
| P7 | Drag ghosts | not captured | not captured | not captured | **Read.** Outline, Rewrite and Reorder drag with `@dnd-kit`'s pointer sensor, which moves the app's own elements and makes no system ghost. Only the editor's own drags (P6) have one, drawn by the system | None. Look once by hand at 6.4 | none |

### What P1 changes on screen

- Lines break in different places. The heading "Origins: Quills, Reeds, and the Problem of Ink Supply" takes two lines on Linux and Windows and one on macOS.
- The same essay is 11671 px tall on Linux, 11893 px on macOS (21 screenfuls of 568 px) and 11815 px on Windows.
- The Linux face depends on what the machine has installed: the same `.deb` was 11911 px tall in the container run, in a wider face.
- 6.3 keeps a separate baseline per system, so P1 does not block it.

## Sentence segmentation

All 30 cases of `packages/core/test/sentences.cases.json`, with `Intl.Segmenter` run inside each webview and the app's own filter applied to its boundaries.

| Webview | As specified | Differing cases |
|---|---|---|
| WebKitGTK (Linux, CI) | 30 of 30 | none |
| WKWebView (macOS, debug build) | 30 of 30 | none |
| WebView2 (Windows) | 30 of 30 | none |
| WebKitGTK (Linux, container run) | 30 of 30 | none |

The unfiltered boundaries are also the same in all four, case for case. **No segmenter divergence; no fix proposed.**

## For 6.2r

- **Linux on Electron (PRD's fallback).** Nothing measured calls for it: on WebKitGTK the workflow passed, segmentation matched and the essay rendered in full.
- **Found on the way, the same on every system (size M).** PRD §4 says the rule-based segmenter is used when `Intl.Segmenter` is absent or fails its self-test. No app code calls `segmenterSelfTest()`, so a failing self-test changes nothing. All the webviews above give correct results; an older one might not.

## Not measured

- The installed macOS app's screen and segmenter: a release build has no WebDriver server.
- The AppImage: `measure.yml` checks its hash only. Gate `6.1.g2h` launched it and exported from it.
- The Intel half of the universal `.dmg`.
- Dark theme, high-density screens, the other three modes' screens, the source view, keyboard shortcuts.
- Any drag (P5 to P7).
