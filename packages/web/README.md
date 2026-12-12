# `@swifttui/web`

**Browser runtime for [SwiftTUI](https://swifttui.sh) apps: draw a
Swift-authored UI through Canvas or an experimental DOM renderer.**

[![npm](https://img.shields.io/npm/v/@swifttui/web)](https://www.npmjs.com/package/@swifttui/web)
![License](https://img.shields.io/badge/license-MIT-3DA639)

`@swifttui/web` is the browser host for SwiftTUI. A SwiftTUI app compiles to
`wasm32-wasi` and sends a structured raster surface on stdout. This package
loads the scene manifest and renders that surface using Canvas by default, or
DOM with `renderer: "dom"`. It mounts an
ARIA tree for accessibility and sends input to the running app. Thus, the same
view code runs in a terminal and on a web page. The package does not load a
terminal emulator.

The build side (compiling your Swift app to wasm and capturing its manifest)
lives in the sibling
[`@swifttui/build`](https://www.npmjs.com/package/@swifttui/build) package.

- **Live demo:** <https://swifttui.sh/webexample>
- **Reference template:** [`swift-tui-counter-demo/WebExample`](https://github.com/SwiftTUI/swift-tui-counter-demo/tree/main/WebExample)
  (≈60 lines of embedding code)
- **The framework:** [`SwiftTUI/swift-tui`](https://github.com/SwiftTUI/swift-tui)

## Installation

The package publishes to npm as ESM with bundled TypeScript declarations, so
no TypeScript toolchain is necessary to use it:

```bash
npm install @swifttui/web
```

The package contains compiled JavaScript and declarations in `dist/`
(`.js` + `.d.ts`). You do **not** need Bun or a TypeScript build step. Subpath entry points
(`./wasi`, `./wasi-worker`, `./manifest`, `./websocket`, `./testing`) and the
`./style.css` asset are declared in `package.json` `exports`.

## Assistive control actions

When a runtime publishes `actionTarget` and `actions`, the ARIA sidecar sends
node-targeted focus, activation, increment/decrement and typed value requests
through the scene's existing WebSocket or WASI input channel. Toggle checked
state, disclosure expansion, numeric ranges, disabled state and nonsecure text
come from runtime frames. Text fields/editors and numeric controls use native
browser inputs. Secure fields use password inputs and never receive their text
from a frame; local drafts clear on blur.

Semantic elements keep the same scene-space bounds as the painted controls,
including nested groups and native inputs, so assistive focus outlines align
with the canvas or DOM surface. The overlay is transparent and lets ordinary
pointer input reach the painted surface; only the announcement sink uses a
clipped screen-reader-only box.

The announcement sink uses a live-region text alternative instead of a second
Text node, so its messages do not add duplicate browser Find or copy results.
It preserves announcement order and priority, replaces its child for repeated
imperative messages, and leaves unchanged frames silent.

Requests carry increasing scene-local IDs. Returned acknowledgements let the
host retain newer edits while older frames arrive, then reconcile to the
runtime's accepted or rejected state. Runtime focus and value updates do not
emit new requests. Removed/replaced elements cannot dispatch through stale
listeners. Runtimes without action metadata retain the presentation-only
sidecar, including the currently pinned 0.15.0 browser fixture.

`encodeAccessibilityActionMessage` and the exported action/value types expose
the same input format for custom hosts. Tokens and request IDs belong to the
scene runtime; discard them when that runtime closes. See the framework's
[accessibility contract](https://github.com/SwiftTUI/swift-tui/blob/main/docs/ACCESSIBILITY.md)
for supported controls and rejection results.

### Widget property extension

Current source accepts optional `HostWireAccessibilityNode.properties` on full
frames and deltas. `HostWireAccessibilityProperties` carries widget state,
validation descriptions, language, ordinary source text, authored paragraph/code/quotation text,
heading/tree levels, collection/table indexes and relationships. Canvas and DOM
use one adapter. Missing properties clear prior attributes on retained elements;
unknown optional object keys are ignored, while malformed known fields reject
the frame. A producer can omit the object.
Older adapters ignore the extension, so rich semantics require matching updated
producer and adapter sources, as paired framework and browser 0.20.1 provide.

Relationship lists contain wire node IDs, never DOM IDs. The adapter resolves
present, nonhidden same-scene targets and drops missing, duplicate and self
references. DOM IDs are collision-free and scoped to each mounted tree. Wire IDs
are occurrence-free, so duplicate siblings can share one; each still gets its
own element and DOM ID. A control is keyed by its own `actionTarget`, so its
element does not change when a duplicate sibling appears or leaves; other
duplicates are told apart by order. A child names the nearest preceding node
with its `parentId`, and a relationship that names a shared ID is dropped as
ambiguous. Read-only native editors retain focus but send no mutation
requests. The Swift runtime independently rejects read-only assistive
mutations. Role-appropriate properties remain the control author's
responsibility; metadata alone does not implement selection, validation, popup
keyboard behavior or a complete widget pattern.

A matching producer may also send `selection` on a Picker node: a presentation
and ordered options with opaque `id`, `label` and `isEnabled`. The adapter uses
native select popups/listboxes and radio groups, retaining choices by ID and
sending one text `setValue` command on a native change. Swift owns the selected
value; pending values wait for acknowledgement. Removed/disabled options are
not actionable. Native popup expansion is browser-local; it does not claim to
mirror the terminal menu expansion. This current-source path still requires
actual Safari/VoiceOver qualification.

Radio and segmented options may include a scene-cell `rect` for their rendered
option route. The adapter uses it for the native input's bounds, excluding the
control's title, padding and borders. Native presses on these inputs send the
typed selection change without also entering the surface pointer handler.
Older producers without option rectangles retain approximate outline placement;
custom styles need `option.route` to supply precise bounds.

## API

```ts
import { createWebHostApp } from "@swifttui/web";

const controller = await createWebHostApp({
  mount: document.getElementById("app")!,
  manifestUrl: new URL("./scene-manifest.json", import.meta.url),
  style: {
    palette: {
      foreground: "#eceff4",
      background: "#1e222a",
      cursor: "#56b6c2",
      selectionBackground: "#2e3440",
      selectionForeground: "#eceff4",
    },
    theme: {
      foreground: "#eceff4",
      background: "#1e222a",
      tint: "#56b6c2",
      link: "#5ba3ff",
    },
  },
});

await controller.switchScene("dashboard");
controller.setStyle({ cursorBlink: true, theme: { tint: "#79c0ff" } });
```

For a static WASI-hosted app, use the WASI subpath:

```ts
import { createWasmSceneRuntimeFactory } from "@swifttui/web/wasi";
```

Worker entrypoints can delegate to:

```ts
import { startWasmSceneWorker } from "@swifttui/web/wasi-worker";

startWasmSceneWorker();
```

The page that hosts the WASI runtime must serve
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` so the `SharedArrayBuffer`-backed
stdin works.

## Renderers

**The DOM renderer is experimental.** It is opt-in, has documented typography and
performance limits, and is not a production-qualified or WCAG-conformant
host profile. Canvas remains the default. Release 0.20.1 includes the packaged
fonts and correlated geometry described below. Use matching framework and
browser versions for the complete geometry and semantic transport.

One option selects between two surface presenters. Both presenters consume the
same frames:

```ts
await createWebHostApp({
  mount,
  manifestUrl,
  renderer: "dom", // Experimental; "canvas" is the default.
});
```

- **`"canvas"`** (default) paints cells on one 2D `<canvas>` DOM node. It draws
  exact box seams and decoration patterns. Each declared cell span owns its
  glyph and decoration pixels: ink is clipped to that span on both full and
  incremental paints. Italic or fallback-font overhang that previously escaped
  a span on full paints is now clipped, so changing or removing a cell leaves
  no stale pixels in its neighbors. This is a rendering behavior change;
  authored spans and public API signatures are unchanged.
  Canvas preserves the selected font's glyph size and hard-clips oversized
  fallback glyphs; it does not scale them to fit. This differs from the Apple
  host's scale-to-fit fallback. If a browser font makes a declared single-cell
  glyph wider than one cell, its excess ink is truncated. Select a font whose
  fallback metrics fit the grid when that distinction matters.
- **`"dom"` (experimental)** renders fixed-width lead cells in absolutely positioned rows. It uses
  browser font shaping and fallback for emoji and CJK. Text stays sharp at each
  page zoom, and the element tree is inspectable. Drag read-only text or nonsecure
  TextField/TextEditor content directly to select and copy it. Buttons, links,
  disabled controls, secure fields and other control labels are not selectable;
  their pointer input remains application-owned. There is no selection mode or
  modifier-key override. Selection is based on the committed frame's semantic
  control bounds and link runs; ordinary Text needs no special annotation.
  Custom interactive views must publish a control role or action metadata to
  exclude their labels. Empty grid space and geometric chrome do not start a
  selection. Plain clicks in fields still focus/place the app caret; dragging
  copies the painted text, without changing the app's editing selection. Native
  semantic inputs retain keyboard editing and selection.
  Box, block and Braille characters use cached SVG backgrounds from
  shared renderer-neutral geometry, with one original text node for browser find.
  Underline and strikethrough have independent color and geometry in the same
  SVG background: solid, dot, dash, dash-dot, dash-dot-dot, double and curly.
  SVG edge antialiasing can differ from Canvas. DOM metrics are measured in
  the styled mount and refreshed on font loading, style changes, resize,
  viewport zoom and DPR changes. Each wire lead keeps its original Unicode
  text and declared span. Measured inline advances place subsequent runs at
  their cell origins, with contiguous equal-style ASCII coalesced for measured
  monospaced faces. DOM mode uses no grapheme splitting or Canvas measurement.

  Unchanged cell text nodes survive row damage, full paints, theme changes and
  resize. Changing/removing selected text, shrinking away its row, or changing
  its span into/out of a link clears the active selection and publishes the
  new data immediately. It never freezes app updates. Whitespace remains real
  text, including sparse gaps and leading/trailing spaces. Copy writes the
  selected original Unicode once, with LF between rows; wide continuation
  columns add no second grapheme. WebKit may normalize decomposed text when
  reading the native clipboard back into a page; the copied clipboard text
  preserves it. Ctrl/Cmd-C copies the selection; Ctrl/Cmd-F remains browser find.
  Native find crosses inline style and link boundaries in Chromium, Firefox
  and Playwright WebKit. Find and print cover the mounted viewport only, never an offscreen virtual
  collection. The companion `style.css` print rules preserve the committed
  grid and hide semantic helpers and diagnostic output. Reflow/scrolling that
  replaces selected cells clears the Range; repeated text is not an identity.

  Protocol links use native anchors with safe HTTP(S) navigation, a new tab
  and `noopener noreferrer`. The optional `onOpenHyperlink` hook handles
  ordinary activation (including custom schemes) once; those custom schemes never
  become navigable `href`s. Anchors retain browser context menus and modified
  clicks, bypass app pointer capture, and stay out of the tab order because
  the semantic sidecar owns keyboard accessibility. Modified HTTP(S) clicks
  and middle clicks navigate natively even when a hook is installed. Link labels
  remain nonselectable even with Alt/Option held. Resolved styles and SVG
  backgrounds are cached per painter, bounded to 512 entries each, and invalidated by metric/theme changes.

The option is also available for each scene runtime through
`WebHostSceneRuntimeOptions.renderer`. The package exports `DomSurfacePainter` for custom DOM runtimes.

DOM host keyboard routing leaves all Command shortcuts to the browser, plus
Ctrl+F, +, =, -, 0, L, R, T, W, N, Tab, PageUp and PageDown. Ctrl+C passes through
when browser text is selected; Alt+Left/Right retain browser navigation.
With either renderer, Ctrl/Command+wheel (including a trackpad pinch, which
browsers deliver as Ctrl+wheel) is left for browser zoom in every wheel mode.
Other recognized characters, Enter, Space, arrows, Backspace, Escape, Home and
End enter Swift input.
Within the semantic control list, Tab and Shift+Tab move browser focus immediately
and send the shared typed focus action. Disabled controls are skipped; the first
and last controls retain native browser exits. This also covers Safari's default
policy of excluding non-text controls from its ordinary tab sequence. Without
interactive semantic controls, Tab enters Swift input.
Native semantic editing proxies own editing and clipboard events and send
typed edits with directed UTF-16 selection when the producer advertises `editText`
and `selectText`; older producers receive the existing value changes. Selection-only
review sends the expected text and does not write the application binding. Incoming
frames preserve local composition, pending edits and unchanged native values, so
acknowledgements retain the browser undo history. Composition sends the final
committed value and caret once; this does not add shared Swift pre-edit/IME support.
Candidate navigation and confirmation stay in the native editor, including Safari's
confirming Enter after composition ends. A subsequent ordinary Enter still reaches
Swift from single-line fields. Secure proxy values are cleared
on blur, replacement, removal and disposal and never copied into attributes.
Nonsecure `textSelection: [anchor, head]` snapshots update native selection in
either direction. Secure fields omit that state. Ordinary prose, headings and
authored paragraphs contain real text nodes; unchanged frames preserve those
nodes and native text selections. Inline link segments retain authored order
without duplicating a parent label. Actual screen-reader text-unit navigation
still requires qualification with the selected browser and reader.

The paint-only focus ring and caret in both presenters use the same presented
geometry as the semantic bounds. The ring follows browser review focus without
moving the application's keyboard focus; the caret stays with its keyboard
editor. Adjacent black/white bands keep the ring visible over contrasting cell
backgrounds; forced colors use `CanvasText`/`Canvas`. Resize and repaint do not
move browser focus. Native text selection temporarily suppresses the overlay.

### Experimental DOM quickstart

The framework's default native companion and `build:web` output include only
Canvas. DOM requires an explicit build opt-in; a query parameter alone cannot
add it to a Canvas-only bundle. Build a standalone DOM page with Bun installed:

```sh
npx swifttui-web build:web --renderer dom --dist browser-dom
```

Use `--renderer canvas` for Canvas, or omit the flag. A native app can serve the
generated directory with `RuntimeConfiguration.browserAssetsPath`; see the
[custom companion example](https://github.com/SwiftTUI/swift-tui/blob/main/Platforms/WebHost/Sources/SwiftTUIWebHostCLI/SwiftTUIWebHostCLI.docc/Browser-Companion.md#opt-into-the-experimental-dom-renderer).
Custom web bundlers can define `SWIFTTUI_WEB_RENDERER` to the string literal
`"dom"` or `"canvas"` to omit the unused painter. See
[build configuration](../build/README.md#choose-the-browser-renderer).
Without a build define, the runtime API retains both painters and defaults to Canvas.

The renderer consumes the same Swift raster frames and WASM artifact as Canvas;
it does not translate a Swift view tree into browser flow layout. Size the mount
explicitly and include the package stylesheet:

```html
<div id="counter" style="width: 100%; height: 24rem"></div>
```

```ts
import { createWebHostApp, DOM_FONT_ASSET_PATH } from "@swifttui/web";
import { createWasmSceneRuntimeFactory } from "@swifttui/web/wasi";
import "@swifttui/web/style.css";

const output = new URL("./TerminalApp/dist/", import.meta.url);
const controller = await createWebHostApp({
  mount: document.getElementById("counter")!,
  manifestUrl: new URL("scene-manifest.json", output),
  renderer: "dom", // Experimental.
  style: { fontSize: 16 }, // Omit fontFamily to use the packaged DOM profile.
  domFont: { assetBase: new URL(DOM_FONT_ASSET_PATH, output) },
  sceneRuntimeFactory: createWasmSceneRuntimeFactory(
    new URL("assets/app.wasm", output),
    { workerModuleURL: new URL("./wasm-scene-worker.js", import.meta.url) },
  ),
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) void controller.dispose();
});
```

Bundle `wasm-scene-worker.js` as an ESM entry point containing:

```ts
import { startWasmSceneWorker } from "@swifttui/web/wasi-worker";
startWasmSceneWorker();
```

Use `@swifttui/build` with `--renderer dom` (or `renderer: "dom"` in its build API)
to generate the manifest/WASM and copy the font assets as
described below. Worker execution requires the existing WASI isolation headers;
renderer choice does not change that execution contract. A custom runtime
factory can instead use the same renderer with a WebSocket-backed Swift app.

The maintained [counter example](https://github.com/SwiftTUI/swift-tui-counter-demo/tree/main/WebExample)
provides `npm run build:dom`, `npm run dev:dom`, and a `/dom.html` page sharing
the ordinary counter artifact. Its bootstrap also supports released 0.15.1 by
detecting the packaged-font API rather than requiring it.

### Experimental support boundary

| Area | Current boundary |
| --- | --- |
| Presentation | Fixed cell allocation, measured inline HTML text, SVG decorations and HTML images. No browser-flow re-layout or paragraph shaping across independent cells. |
| Native find | Visual text preserves original Unicode once, including sparse spaces and row breaks. Native find crosses inline style/link boundaries. Live announcements use text alternatives without duplicate searchable Text nodes. |
| Selection and print | Mounted viewport only. Plain dragging selects text outside semantic controls; clipboard serialization excludes control labels. Native fields support keyboard selection. Replaced selected content clears selection. Offscreen content is not exported. |
| Accessibility | The shared semantic sidecar sends typed actions to Swift; visible text is not a second accessible control tree. The complete DOM control/AT journey and bounded WCAG claim are not qualified. Shared host-native IME/pre-edit presentation is excluded; committed Unicode, paste and final composition values are delivered exactly once. |
| Browser evidence | Qualification is scoped to macOS desktop. Automated checks use Chromium 149, Firefox 151 and Playwright WebKit 26.5; actual Safari 27 has bounded control, keyboard, selection, find and enlargement observations. VoiceOver output remains unqualified. |
| User text spacing | Ordinary prose reflows at 320 CSS px and remains operable with doubled text size in the compiled WASI fixture. Uniform user CSS letter/word spacing and line-height overrides are measured and renegotiated with Swift; Chromium, Firefox, and WebKit cover .12em/.16em spacing, 1.5/2 line height, pointer activation, and override removal. `Text.paragraph()` publishes authored paragraph boundaries. Supporting producers reserve whole rows for uniform CSS paragraph `margin-bottom`; ordinary unmarked text has no inferred paragraph boundary. This bounded profile is not a blanket WCAG conformance claim. |
| Performance | The integrated inline painter measured 1.03/1.14ms p95 for partial/full 120×40 updates and 93.50ms for dense 240×80 replacement on the macOS reference machine. The dense workload exceeds its 50ms target and is accepted for experimental use. Full host/soak qualification is separate. |
| Mobile and preferences | Media-query emulation exists. Real Windows High Contrast and physical mobile interaction/AT are unqualified; emulation is not that evidence. |

Use the experimental renderer for evaluation and test it with your own content
and target browsers. The detailed behavior, asset policy, transform limits,
fallbacks, memory bounds and disposal semantics follow in this section.

### Images, preferences and resource ownership

DOM images use clipped placement wrappers in wire order above the cell layer,
matching the portable prepared-image contract. Repeated payload IDs may have
multiple placements. Reordering and restyling retain image nodes and sources;
removed/replaced images invalidate decode callbacks. Raw GIF containers display
only their first frame in both presenters. Authored `AnimatedImage` supplies
producer-selected PNG frames and follows WASI suspension and live reduced
motion. `style.reduceMotion` overrides the browser media-query preference;
explicit Swift runtime reduced motion remains authoritative.

Both Canvas and DOM use system Canvas/CanvasText colors for text, geometric
glyphs and decorations in forced-color mode. Canvas also repaints on a mode
change with no cell damage and preserves reverse-video selection. DOM uses
full ink opacity; Canvas retains producer opacity, including hidden content.
Images retain their content and need authored nonvisual alternatives.
Media-query changes invalidate
presentation and update the producer's motion preference. Windows High Contrast
and physical-device qualification are separate from browser emulation.

`runtime.resourceStatistics` exposes cells, row separators, image nodes,
semantic nodes, style/geometry caches, image bytes, pending/failed images,
font-face leases and paint-queue ownership. A painter retains at most one
row per admitted row, at most one cell per grid column (including sparse runs),
one separator between rows, and two elements per admitted image placement.
At most one independent background/decoration element is retained per text run.
Shaping measurements own at most the distinct text/style keys in the current
frame, with temporary hidden probes removed before presentation. Rows/cells disappear with their
viewport content; semantic nodes correspond only to the current wire tree.

Each DOM painter admits at most 256 placements, 64 MiB decoded image bytes and
64 MiB retained payload characters measured as two-byte JavaScript units.
Rejected images produce a bounded visible diagnostic. Style and geometry
caches each hold at most 512 entries. A runtime leases four packaged font
faces, temporarily eight while replacing a visible font configuration; shared
configurations reuse document font resources. Disposal releases all leases.
The paint queue carries at most 64 MiB image bytes for IDs still referenced by
its candidate; missing bytes use the existing bounded recovery protocol.
Pending announcements are limited to 1,024 messages / 256 KiB. Exceeding that
limit stops the session visibly instead of silently losing assistive output.
WebSocket disconnected input is limited to 1,024 records / 1 MiB, and output
before binding to 256 records / 16 MiB. Exceeding either stops the session;
reloading starts a new one. These limits supplement the host-wire record and
grid bounds, rather than changing them.

### DOM typography and embedding

DOM mode defaults to the four bundled Ioskeley Mono faces (regular, bold,
italic and bold italic), with synthesis and discretionary ligatures disabled.
The normal-width WOFF2 files total 407,732 bytes. Their upstream project,
embedded version, SHA-256 hashes and SIL Open Font License are included under
`fonts/` in this package. The supplied bytes are shipped without modification;
their original source build and release tag are not recorded. Browser typography
checks cover face advances, baselines and Latin samples, including canonical
decompositions, at 12, 14, 16, 20, 24 and 32 CSS px. Other glyphs remain best
effort; the painter preserves their original Unicode and corrects the next run
origin without scaling glyph artwork. `@swifttui/build` with `--renderer dom` copies them into
`assets/swifttui-fonts/7d231a426067/` beside an app's output. Custom build systems
can call its `copyDomFontAssets(outputDirectory)` API. Serve these assets from
your origin; no external font service is required. The runtime resolves the
directory against `document.baseURI`. For a different deployment layout, set
`domFont: { assetBase: new URL("./fonts/", import.meta.url) }` on the app or
scene runtime.

The first coherent DOM presentation waits for all four faces, concurrently
with app startup, for at most two seconds by default. `domFont.timeoutMs`
configures that wait (capped at ten seconds). While waiting, the mount exposes
a loading status. Failure chooses and measures Menlo, Consolas, Liberation
Mono or the platform monospace fallback once and reports a diagnostic. A late
preferred font cannot replace that session's fallback. An explicit style
change or remount starts a new font transaction. Multiple embeds share loaded
faces in the same document; disposal releases only the disposing embed's
ownership. A supplied `style.fontFamily` opts into the embedder's custom font
and its fallback stack.
`runtime.fontReady` resolves the active transaction's readiness/fallback result;
`runtime.fontStatus` exposes its settled result. `runtime.geometrySnapshot`
exposes the current immutable CSS geometry for host diagnostics.

Under a Content Security Policy, allow the selected asset origin in `font-src`
(normally `'self'`). The DOM presenter sets scoped CSS properties through the
element's `style` API, which is distinct from setting a raw style attribute
under [`style-src-attr`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/style-src-attr).
Its owned SVG glyph backgrounds and wire images require `img-src data:`.
Permit the embedder's own stylesheet through its chosen stylesheet policy.
These requirements are separate from the app's existing script, worker and
WASM policy. A blocked font follows the bounded fallback policy above; no
browser security setting needs to be disabled.

The typography corpus covers 12, 14, 16, 20, 24 and 32 CSS px. CJK falls back
through PingFang SC, Hiragino Sans and Noto Sans CJK SC; emoji falls back through
Apple Color Emoji, Segoe UI Emoji and Noto Color Emoji. Availability and artwork
depend on the OS. No CJK font is bundled. The line box includes measured
fallbacks. Text run origins follow declared cell allocations; ink is clipped at
the row boundary, without scaling fallback artwork. The host preserves combining
clusters, emoji sequences and wire cell order. Paragraph bidi reordering and
contextual shaping across independent cells are outside this cell-wire profile;
Arabic/Indic paragraph fidelity requires a richer shared text contract.

Give the app mount a definite size through your stylesheet, flex/grid layout or
inline styles; the host preserves those sizing rules. The runtime measures the
mount's content box, preserving fractional origins
and subtracting borders/padding. Hidden or sub-cell mounts defer presentation
until measurable. CSS zoom and positive axis-aligned scale/translation are
supported; rotation, skew, reflection and perspective report an embedding
diagnostic and suspend geometry changes. CSS cell pitch stays independent of
device scale. Actual text enlargement remeasures pitch and requests layout.
Call `runtime.refreshGeometry()` after changing ancestor CSS that does not
otherwise trigger a resize observation. Oversized mounts use the wire's bounded
viewport (1,024 cells per axis and 65,536 total cells) with a diagnostic.

Canvas measures computed `font-size`, `font-family`, `line-height`,
`letter-spacing`, and `word-spacing` on `canvas.webhost-scene__surface`. Uniform
user CSS overrides enlarge the painted glyphs and renegotiate the grid; the
semantic overlay and review-focus ring use that same presented geometry. Canvas
retains system fonts and a default 1.35 line height. The DOM packaged-font
profile below retains its 1.5 default. These measurements preserve geometry;
applications still need adaptable layouts and complete task validation at their
supported widths.

### Paint scheduling

Both renderers paint through `requestAnimationFrame`. Every surface frame the
runtime receives within one animation frame is painted once, as the newest
frame. The frames it supersedes are not lost: their damage is unioned onto the
paint (a change of grid size or epoch, or a frame without damage, makes it a
full repaint), an image payload that only a coalesced frame carried is spliced
into the painted frame, and their accessibility announcements are delivered in
order with the paint. Frames are still decoded and applied in transport order;
only the paint is deferred.

Both painters update input routing, pixels or text, and ARIA bounds together
with the visible frame when geometry revisions are negotiated. Legacy peers
without that capability retain newest-decoded-frame input routing.

Both Canvas and DOM hosts declare `geometryRevisions` and wait for a producer's revision-zero
acknowledgement before sending revision-bearing geometry or pointer records.
A capable producer captures the revision before layout and echoes it on every
full or delta frame. A resize or font change retains the old presentation until
the newest requested revision arrives; late old replies cannot replace it.
User text-size changes reproject the visible frame and its semantic bounds
together while waiting. `geometrySnapshot.sourceRevision` identifies its
producer layout; `projected: true` marks this temporary display. The matching
producer frame clears that marker. A wait longer than one second produces a
visible diagnostic; the terminal's `data-geometry-pending` attribute identifies
the outstanding revision.

Pointer events name the visible source geometry and are rejected by Swift if its
current request or applied interaction map has moved on. Changing geometry
cancels an active pointer gesture without activating its former target. Pointer
cancellation, lost capture, window blur, scene suspension and disposal also
release ownership. The host sends an explicit `cancelled` mouse record; current
Swift receivers clear drag recognizers and scroll-pan anchors without calling
completion actions. Older receivers may ignore this additive event.

An older producer remains usable with legacy resize/input records, but does not
provide the correlated-geometry guarantee. Reconnecting resets correlation,
queued paints and decoder state; delayed Blob conversions cannot reach the next
session. Typography revisions are independent of transport `epoch`/`gen`.

Resizes and restyles paint a complete matching frame as soon as available.
A document becoming visible again remeasures before painting; disposal cancels
pending paints, font callbacks and socket work. WASI pipe consumers release delivered byte chunks instead of retaining an unread
copy of the stream. Diagnostic subscribers remain observers; `StdIOPipe.consume`
is the explicit exclusive delivery path. A chunk queued before the consumer
attached and then refused by it stays queued, and later writes cannot overtake
it.

Pending WASM fetches are aborted,
workers are terminated, and late loading completions cannot mount or repaint a
disposed host. Worker failures retain a visible diagnostic while releasing their
execution resources.

`WebHostAppOptions.paintScheduling` (forwarded to every scene runtime as
`WebHostSceneRuntimeOptions.paintScheduling`) accepts an animation-frame pair
(`{ requestAnimationFrame, cancelAnimationFrame }`) or `"synchronous"`, which
paints every frame as it arrives — the behavior before batching. A host with no
`requestAnimationFrame` paints synchronously. `WebHostSceneRuntime.paintStatistics`
reports frames presented, paints delivered, and frames coalesced.
`ManualAnimationFrameScheduler` from `@swifttui/web/testing` is a hand-ticked
pair for deterministic tests:

```ts
import { ManualAnimationFrameScheduler } from "@swifttui/web/testing";

const clock = new ManualAnimationFrameScheduler();
const runtime = new WebHostSceneRuntime({ ..., paintScheduling: clock });
// present frames …
clock.tick(); // paints them, once
```

## Surface transport

This package uses SwiftTUI's host wire transport for WASI. The Swift runner
emits structured raster-surface records on stdout, and the browser host draws
them with the configured renderer (canvas rects/text or DOM elements). It does
not load a terminal emulator and does not depend on `ghostty-web` or
`ghostty-vt.wasm`.

The host wire is the default `SwiftTUIWASI` browser transport. WebHost still
sets `SWIFTTUI_TRANSPORT=surface` explicitly so generated app environments are
self-describing.

Wire input is bounded to 4 MiB per UTF-8 record, a 1,024-cell axis and 65,536-cell
grid area, with bounded rows, styles, images, and recovery state. Over-budget
input retains the last valid frame and requests a deduplicated keyframe repair.
The shared [allocation policy](https://github.com/SwiftTUI/swift-tui/blob/main/docs/HOST-WIRE-CONTRACT.md#allocation-budgets)
defines exact units, framing recovery, and bitmap limits.

Single-finger pans use the scroll extents and drag targets under the initial
touch. A scroll view claims a pan when it has room in that direction. A slider
or capturing gesture claims drags within its published `dragRegions`. Taps
still reach controls, and swipes over passive content scroll the containing
page, including across an iframe. Leave the surface and its ancestors at the
browser's default `touch-action` when embedding a scene.

Forwarded wheel input reaches Swift in whole terminal cells, the unit of
`ScrollWheelEvent`. A pixel delta is divided by the presented cell width or
height, a line delta is one cell per line, and a page delta is the presented
grid's columns or rows. Travel under one cell carries to the next wheel event
(a reversal drops it); the surface still consumes that event, so the page does
not scroll underneath. Each axis of one `scrolled` record carries at most 16
cells. Larger per-event travel is clamped and its excess is discarded, not
deferred.

## Notes

- Scene switching is controller-managed and retains existing scene runtimes.
- Runtime issues go to the browser console: errors use `console.error`,
  warnings use `console.warn`. The page shows them too when the application is
  a debug build. Text that a WASI application writes to standard error goes to
  both. See
  [Where reports go](https://github.com/SwiftTUI/swift-tui/blob/main/docs/DIAGNOSTICS.md).
- Terminal styling is host-owned through `WebHostTerminalStyle`, which carries
  one active palette/theme pair plus the runtime payload sent into SwiftTUI.
- Hosts with multiple themes swap entire `WebHostTerminalStyle` objects. The
  library does not provide a built-in mode switcher.
- `BrowserWASIBridge` sets `SWIFTTUI_TRANSPORT=surface` and decodes surface
  frames before handing them to the canvas runtime.
- Hyperlink cells from the app use `links` and `linkTargets` on the frame. A
  click opens an `http(s)` target in a new tab. The `onOpenHyperlink` runtime
  option can open the target instead. A pointer cursor identifies linked
  cells. Accessibility nodes that the app marks `hidden` do not enter the ARIA
  tree. The runtime exposes the frame `focusIndicator` and
  `preferredGridSize` values to hosts.

## Developing this package

Development happens in the
[`swift-tui-web`](https://github.com/SwiftTUI/swift-tui-web) workspace, not
against the published tarball. The workspace commands and build pipeline are
documented in the repository's `docs/DEVELOPMENT.md` and
`packages/web/AGENTS.md`. An app that uses this package needs only
`npm install`; it does not need Bun or the Swift toolchain.

Full SwiftTUI API reference: <https://swifttui.sh/docs/documentation/>.

## License

MIT; see [LICENSE](LICENSE).

## Canvas image ownership and retention

Each scene's Canvas painter owns its decoded images. It retains up to 256
entries and approximately 64 MiB of decoded RGBA pixels, evicting inactive
images in least-recently-used order. The current paintable image set stays
pinned: it may exceed these soft limits until images leave the frame. This
avoids repeated decoding and payload recovery when the visible set exceeds the
cache budget. The estimate excludes browser-specific overhead and is not a
hard process-memory limit. Revisited evicted images use the existing image
payload recovery protocol. Images whose identifiers exceed the recovery limit
are never evicted: they stay retained until they are replaced or the scene is
disposed.

Scene disposal closes retained images and any obsolete decode that finishes
later. Custom `CanvasSurfacePainter` decoders transfer ownership of each result
and must not share a closable result with another owner. The painter supports
`maxDecodedImageCacheEntries` and `maxDecodedImageCacheBytes` for custom hosts.

Surface records require nonnegative integer grid dimensions no larger than
2,147,483,647, matching the Android host's grid representation. Malformed full
or delta records cannot replace the retained decoder baseline. This structural
constraint is separate from practical canvas-allocation and record-size limits.

### WASM execution and engine classification

`executionMode: "auto"` prefers a worker when shared input is available. Without
SharedArrayBuffer it selects main-thread execution only when both
`WebAssembly.Suspending` and `WebAssembly.promising` are functions. Explicit
`"worker"` and `"main-thread"` preferences remain available; caller environment
settings override profile recommendations.

Error stack metadata is advisory. Only unambiguous V8 signals disable the lean
profile by default; Gecko, JSC and unknown engines retain conservative defaults.
Conflicting markers and shared `@` stack frames without `sourceURL`/`fileName`
classify as unknown. Modern sourceURL-free WebKit therefore may report unknown.
This diagnostic label never substitutes for the independent JSPI capability
check. Main-thread non-lean qualification is separate from engine classification.

Native semantic controls participate in browser Tab/Shift-Tab order. Focus moves
immediately in the browser and the existing typed focus request informs Swift;
a rapid key after Tab therefore reaches the newly focused control without
waiting for a producer frame. Disabled controls are excluded from tab order.

### Authored paragraphs

With a supporting Swift producer, apply `.paragraph()` after styling a `Text`
to mark one paragraph. The DOM host groups its existing visible runs into a
`<p>` element. Uniform `p { margin-bottom: 2em !important; }` overrides are
rounded up to whole cell rows and returned to Swift in the geometry request.
Swift owns wrapping and reserves that space in addition to authored stack gaps.
Removing the override restores zero additional rows. Older producers and hosts
retain their existing layout; ordinary text and newlines do not infer paragraphs.

The contract covers disjoint paragraph bounds in the visible viewport. It does
not add a hidden source-text mirror, offscreen Find, paragraph-specific unequal
margins, or browser-owned layout. Overlapping paragraph rectangles fall back to
ordinary raster text. Apply uniform overrides through a stylesheet or ancestor
class/style change; after direct CSSOM edits, call `refreshGeometry()`.

Custom semantic controls can advertise `customActions` alongside the `custom`
action kind. Both presenters expose those names as native buttons in an
associated action group and send typed requests through the normal transport.
Adjustment-only steppers retain spinbutton semantics without accepting arbitrary
text input. Disabled/read-only state, removal and authoritative values remain
owned by the producer. This adapter behavior is not a screen-reader acceptance
claim; qualify the actual application and reader combination.


## Accessibility preferences

`createWebHostApp` includes an **Accessibility settings** disclosure with native
selects and a **Use system settings** reset. Choices apply to active, new and
retained scenes, and survive reload/reconnect in the same tab and origin through
`sessionStorage`. Closing that tab ends the persistence scope. Unavailable storage
falls back to in-memory choices. Connection credentials are never stored.
Embedders with their own accessible settings may use `accessibilitySettings: false`.

`WebHostTerminalStyle` accepts `reduceMotion`, `contrast` (`standard` or `increased`),
`differentiateWithoutColor`, `reduceTransparency` and `accessibilityPalette`. An explicit
boolean `false` overrides detection. Setting a field to `undefined` returns it to
automatic detection. Stored user choices override initial host style options;
subsequent `app.setStyle` calls update the controls and every retained scene.

Automatic detection watches `prefers-reduced-motion`, `prefers-contrast`,
`prefers-reduced-transparency` and `forced-colors` live. Forced colors requests
increased contrast and differentiation without hue. Browsers that do not expose
a preference leave it unspecified. No screen-reader detection is used. Swift
receives the choices over both style transports; explicit runtime/CLI choices
have precedence over browser detection, and authored subtree overrides apply
locally. Palette propagation alone is not a whole-app contrast or WCAG claim.

## Assistive focus and named navigation

Canvas and DOM presenters apply additive `accessibilityFocusRequest` generations
once, independently of the application's keyboard focus. Observable native DOM
focus reports `accessibilityFocus`/`accessibilityBlur` only when the Swift node
advertises those actions. Disabled nodes remain reviewable; activation guards
remain in effect. DOM events do not expose an independent screen-reader virtual
cursor.

Authored `navigationCategories` appear in the scene's **Navigate content**
disclosure. Native group/destination selects and **Go to content** move semantic
review without sending ordinary keyboard focus to Swift. Groups follow the
currently committed visible tree, including modal scope and removal. Browser
heading and landmark navigation continue to use the semantic roles.

## Composite controls

The shared Canvas/DOM sidecar presents logical tabs and their active panels.
Left/Right and Home/End review enabled tabs; Enter/Space activates the reviewed
choice. The selected tab or current review target supplies the list's single
Tab stop, with recovery when that target is removed.

Menu triggers expose `popup`, `expanded` and `controls`. Arrows enter and move
within the current menu; Escape/Left dismisses that menu through its typed
Boolean action and returns to its trigger. Nested popup scope is independent,
and disabled commands are skipped. Programmatic closure restores a surviving
trigger. Disclosure content is a sibling region of its trigger, so nested
controls remain operable. `properties.modal` maps to `aria-modal`; a modal alert
uses `alertdialog`. Framework Back and Dismiss operations use the existing named
custom-action buttons. These browser behaviors are covered by the automated
engine matrix; screen-reader task and announcement qualification is separate.


### Host input and scene discovery

`encodeAccessibilityActionMessage` validates runtime arguments and throws a
`TypeError` naming the invalid field before returning any bytes. Its return
value remains `Uint8Array`. Correlation IDs are bounded ASCII decimal UInt64
strings, emitted without leading zeros. Text selection offsets are UTF-16
units within the supplied text. Unknown actions, malformed strings, nonfinite
values and commands above the wire record limit are rejected.

The accessibility mount correlates replies with the exact outstanding request
and action target. A later reply does not acknowledge earlier requests. Pending
requests expire after 30 seconds, are capped at 256, and are retired when their
target disappears or the connection resets. Invalid optional replies are
ignored without discarding the frame.

Scene catalogs accept `defaultSceneId`, the legacy `defaultSceneID`, and legacy
arrays. An explicit existing scene wins over descriptor flags; otherwise a
single true flag wins, then declaration order. Duplicate IDs, conflicting keys,
unknown defaults, nonboolean flags and ambiguous flags are errors. Serialization
emits `defaultSceneId` and derives every legacy flag from that selection. An
empty catalog cannot be mounted in the browser.

## Host contract profiles

`contract-profile.json` identifies the wire schema and generated bindings in
this package, together with `swifttui.wasi-command/1` and
`swifttui.companion/1`. The public framework's `Contracts/1` kit defines those
profiles. WASI modules are checked before instantiation: exported wasm32 memory,
a `() -> ()` `_start`, and implemented WASI Preview 1 function imports are
required. Missing exports/imports, unsupported execution modes and worker-load
failures report a stable `wasi.*` prefix. Worker mode requires SharedArrayBuffer
and the browser's isolation requirements; JSPI mode requires its WebAssembly
suspension APIs. A package must include its module, scene catalog and selected
worker asset. Package versions and wire capabilities remain independent.
