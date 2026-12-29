# `@swifttui/web`

**Browser runtime for [SwiftTUI](https://swifttui.sh) apps: draw a
Swift-authored UI through Canvas.**

[![npm](https://img.shields.io/npm/v/@swifttui/web)](https://www.npmjs.com/package/@swifttui/web)
![License](https://img.shields.io/badge/license-MIT-3DA639)

`@swifttui/web` is the browser host for SwiftTUI. A SwiftTUI app compiles to
`wasm32-wasi` and sends a structured raster surface on stdout. This package
loads the scene manifest and paints the surface on a canvas. It mounts an
ARIA tree for accessibility and sends input to the running app. Thus, the same
view code runs in a terminal and on a web page. The package does not load a
terminal emulator.

The build side (compiling your Swift app to wasm and capturing its manifest)
lives in the sibling
[`@swifttui/build`](https://www.npmjs.com/package/@swifttui/build) package.

- **Live demo:** <https://swifttui.sh/webexample>
- **Reference template:** [`swift-tui-counter-demo/WebExample`](https://github.com/SwiftTUI/swift-tui-counter-demo/tree/1.0.0-dev/WebExample)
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
with the canvas. The overlay is transparent and lets ordinary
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
sidecar.

`encodeAccessibilityActionMessage` and the exported action/value types expose
the same input format for custom hosts. Tokens and request IDs belong to the
scene runtime; discard them when that runtime closes. See the framework's
[accessibility contract](https://github.com/SwiftTUI/swift-tui/blob/main/docs/ACCESSIBILITY.md)
for supported controls and rejection results.

### Widget property extension

Current source accepts optional `HostWireAccessibilityNode.properties` on full
frames and deltas. `HostWireAccessibilityProperties` carries widget state,
validation descriptions, language, ordinary source text, authored paragraph/code/quotation text,
heading/tree levels, collection/table indexes and relationships. Missing properties clear prior attributes on retained elements;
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
duplicates are told apart by order. A child names the nearest preceding visible
node with its `parentId`. A forward reference resolves to the first visible
occurrence. The decoder rejects cycles before mounting, and children without
a visible parent mount at the root. Relationships that name a shared ID are
dropped as ambiguous. Read-only native editors retain focus but send no mutation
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

## App and scene storage

In a WASI app, `@AppStorage` saves small settings to the page's `localStorage`
in both worker and main-thread execution. Scenes share settings for the same
module origin and path. Query strings and fragments do not affect that key,
so a cache-busting URL still reads the previous preferences. A different
module path gets a separate store. The page handles storage for workers.
Sibling scenes and other open pages can observe changes without a reload.

`@SceneStorage` stays in the running scene. Switching scenes preserves it.
Reloading the page or creating a new scene runtime resets it. Explicit
in-memory Swift stores also stay out of browser storage.

If the browser denies storage access, the guest can still use memory. A
failed save, including a quota error, leaves the edit in memory. Older
guests and hosts can run without the optional descriptor. Settings are
plain text and are accessible to scripts on the page's origin. Keep
credentials out of this store. A WebSocket client connects to a running
native app whose settings belong to the server process.

## Canvas rendering

Each scene draws cells, box glyphs, decorations and images on a 2D canvas.
The painter draws box lines, blocks, braille, sextants (2×3), octants
(2×4), upper and right eighth blocks and hairline corners directly from
their geometry. These glyphs need no installed font.
Adjacent cells and solid block subdivisions share device-pixel boundaries,
including at fractional display scales.
Full and incremental paints clip ink to each declared span so a changed
cell leaves no stale pixels in its neighbors. Oversized fallback glyphs keep
their font size and may be clipped. Choose a font whose fallback metrics
fit the grid.

On both WebSocket and WASI scenes, Canvas draws faint text (`em & 4`) at
half the usual foreground alpha. This applies to font glyphs, geometric
glyphs and text decorations. The cell background keeps its own opacity.
Canvas draws overline (`em & 32`) along the top of the text span in the
foreground color, including over spaces and wide characters.
Canvas deliberately ignores blink (`em & 8`) so text stays visible and
the browser never introduces flashing on its own.

### Keyboard and pointer input

Set `wheelMode` on `WebHostSceneRuntimeOptions` to control wheel scrolling.
The default, `"chain"`, scrolls a region under the pointer while it can move
in that direction, then lets the page scroll. Use `"capture"` for a full-screen
app that handles every wheel over its grid, or `"passive"` to leave all
scrolling to the page.

The 1.0 development line drops the 0.x option `captureWheelInput` starting
with archive `1.0.0-dev.21`. Replace `true` with `wheelMode: "capture"` and
`false` with `wheelMode: "passive"`. An omitted option still means `"chain"`.

Ctrl/Command+wheel (including a trackpad pinch, which
browsers deliver as Ctrl+wheel) is left for browser zoom in every wheel mode.
The page advertises `editingInputV2` on each socket connection or at WASI
startup. Its convention is `apple` on Apple clients, `desktop` on recognized
desktop and Android clients, and `unknownBrowser` elsewhere. An older server
can ignore the declaration. Before a surface acknowledges it, the page sends
representable legacy input and leaves Command combinations to the browser.

With an acknowledgement, only cancelable shortcuts in the focused control's
capture list override browser defaults. Navigation, window and system shortcuts
retain priority. Key records keep Command distinct from Control and preserve
repeat, layout alternatives and lock state. Native text elements handle Option
text, AltGraph, dead keys and IME composition. Candidate navigation and
confirmation stay with the input method. One final composition goes to Swift.

Tab and Shift+Tab traverse semantic controls immediately unless a focused
editor explicitly captures the chord. Disabled controls are skipped. At the
ends of the control list, focus can leave the scene. When you type and move
on quickly, the browser keeps focus requests, early native edits and actions
such as Save in order. This includes Canvas presses. A delayed press is
discarded if its target or grid changes. An input method can start composing
before Swift confirms focus. Its commit still needs the matching document
and grant. A shortcut needs a current capture grant and cannot be replayed
on a later focus. The Edit button opens the focused editor's shared command
list. Its reserved space keeps pointer targets in place. Individual commands
remain available to assistive technology without adding a Tab stop for every
action. A field in an accessibility representation can have native focus with
no painted cells. It uses the native context menu and direct actions. The
Canvas cannot show an Edit panel there. Password fields block menu, copy
and cut events during composition and while focus is pending.

In a selectable-only document the active Find panel still accepts a software
keyboard and IME. Its filter leaves the document and its read-only semantics
intact. A touch selection shows a handle at each visible endpoint, including a
backward selection. An external plain-text drop uses the hit cell of an
editable, nonsecure input.

Native edits use replacement ranges and directed selection in UTF-16 units.
Undo and redo use Swift history. A browser keeps one request outstanding and
queues later edits in order. An unexpected reply, external text change or
loss of the target invalidates dependent edits and restores the authoritative
value. When Swift confirms an intentional rewrite such as overwrite or a
smart substitution, queued typing follows the new caret. Selection and
replacement ranges from the old text expire. A reconnect clears the entire
queue. Secure fields publish no value or selection and never issue copy or
cut requests. Native password proxies clear committed input and clear again
on blur, replacement and disposal.

Clipboard requests run on the originating browser. Browser permission,
activation policy and secure context requirements still apply. A trusted paste
shortcut can supply text through its native paste event. Clipboard shortcuts
use a captured logical character first, then the physical key alternative
for another layout. Only the matching acknowledged command can receive the
paste text. The browser reports a denied or timed-out operation to Swift
and does not automatically retry.
Hiding the scene or page expires an outstanding clipboard operation. A late
completion cannot submit text to the next document or connection.
Cut removes the selection only after a matching confirmed write. Literal
native paste and drop bypass key parsing. A replacement or clipboard payload
can contain up to 1 MiB of UTF-8, subject to the wire and transport limits.

Ordinary prose, headings and
authored paragraphs contain real text nodes; unchanged frames preserve those
nodes and native text selections. Inline link segments retain authored order
without duplicating a parent label. Actual screen-reader text-unit navigation
still requires qualification with the selected browser and reader.

The paint-only focus ring and caret use the same presented
geometry as the semantic bounds. The ring follows browser review focus without
moving the application's keyboard focus; the caret stays with its keyboard
editor. Adjacent black/white bands keep the ring visible over contrasting cell
backgrounds; forced colors use `CanvasText`/`Canvas`. Resize and repaint do not
move browser focus.

### Images and preferences

GIF containers display their first frame. Authored `AnimatedImage` supplies
producer-selected PNG frames and follows WASI suspension and reduced motion.
`style.reduceMotion` overrides the browser media query. Explicit Swift runtime
preferences remain authoritative.

In forced-color mode, text, geometric glyphs and decorations use the system
`Canvas` and `CanvasText` colors. A mode change repaints the scene even
without cell damage. Canvas preserves reverse video and producer opacity.
Images retain their content and need authored nonvisual alternatives.

### Typography and embedding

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
uses system fonts and a default 1.35 line height. Your
applications still need adaptable layouts and complete task validation at their
supported widths.

### Paint scheduling

Canvas paints through `requestAnimationFrame`. Every surface frame the
runtime receives within one animation frame is painted once, as the newest
frame. The frames it supersedes are not lost: their damage is unioned onto the
paint (a change of grid size or epoch, or a frame without damage, makes it a
full repaint), an image payload that only a coalesced frame carried is spliced
into the painted frame, and their accessibility announcements are delivered in
order with the paint. Frames are still decoded and applied in transport order;
only the paint is deferred.

The pending queue retains up to 1,024 announcements and 256 KiB of UTF-16
message and politeness text combined. Exceeding either limit stops the scene
with a diagnostic. A Canvas drawing failure still delivers the queued
announcements. The next frame repaints the full surface.

The decoder rejects malformed style fields, including non-string colors and
line patterns. Unknown line pattern names draw a solid line.

The host updates input routing, pixels and ARIA bounds together
with the visible frame when geometry revisions are negotiated. Legacy peers
without that capability retain newest-decoded-frame input routing.

The browser declares `geometryRevisions` and waits for the producer's revision-zero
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

Disposal aborts pending WASM fetches and terminates workers. Late loading
completions cannot mount or repaint a disposed host.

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
them on the canvas. It does
not load a terminal emulator and does not depend on `ghostty-web` or
`ghostty-vt.wasm`.

The host wire is the default `SwiftTUIWASI` browser transport. WebHost still
sets `SWIFTTUI_TRANSPORT=surface` explicitly so generated app environments are
self-describing.

The WebSocket bridge declares `relativeAccessibilityPaths` and the WASI
bridge sets `SWIFTTUI_HOST_WIRE_RELATIVE_ACCESSIBILITY_PATHS=1` by default.
This lets the producer encode a child ID as an earlier parent index and a
suffix in the same frame. The decoder restores the exact string `id` and
`parentId` before presenting the frame. It accepts literal IDs from older
producers and rejects invalid references or expansions over 4 MiB of UTF-8
path data. To exercise literal paths in WASI, set the environment value to
`"0"` when creating the bridge.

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

- Scene switching retains healthy runtimes. Hosts with their own scene picker
  can set `sceneNavigation: false` and call `controller.switchScene(id)`. This
  keeps the full catalog in `controller.scenes`.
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
2,147,483,647. Malformed full or delta records cannot replace the retained
decoder baseline. This structural constraint is separate from practical
canvas-allocation and record-size limits.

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

### WASI scene failure and retry

When loading or executing a WASI app fails, `createWebHostApp` disposes that
scene's runtime and bridge. The scene displays a short error and a **Retry
scene** button. Other scenes remain usable and keep their state. Returning to
the failed scene shows the same error. Switching scenes, resizing and resuming
the page never restart a failed app.

If the page showed application diagnostics before the failure, expand
**Application output** to read the last 16,384 UTF-16 code units. This
preserves messages such as a Swift fatal error before a generic WASM trap.
The disclosure strips web URLs and respects the debug-build filter. The
`onFailure` record excludes application output.

**Retry scene** or `await controller.retryScene()` creates a new bridge and
runtime for the selected failed scene. The new instance starts from its
initial state and may repeat startup effects. The host discards the previous
input queue. A retry has no effect on a healthy scene or while a retry is
underway. The button remains available with custom navigation and in
single-scene apps.

To diagnose a failure, pass `onFailure` to `createWasmSceneRuntimeFactory`.
The callback receives one `WasmSceneFailure` per failed runtime. It includes
the scene ID, execution mode, engine capabilities and effective lean and
retained-reuse settings. The phase identifies the worker module, setup, fetch,
compilation, profile validation, instantiation or the running WASI command.
The error name, message and optional stack are limited to 96, 512 and 16,384
UTF-16 code units respectively. The page shows only a one-line summary.

The `wasm` field identifies the file by a simple basename and, once fetched,
its byte length. With a failure observer installed, the host also computes
SHA-256 alongside compilation when Web Crypto is available. The record omits
the input stream and environment and strips web URLs from exceptions.
Engine-specific stack text can include function names and offsets. Treat it
as developer data.

### Keyboard focus

Native semantic controls participate in browser Tab/Shift-Tab order. Focus moves
immediately in the browser and the existing typed focus request informs Swift;
a rapid key after Tab therefore reaches the newly focused control without
waiting for a producer frame. Disabled controls are excluded from tab order.

### Semantic text and actions

`Text.paragraph()` marks independent text as an authored paragraph in the
accessibility tree. Swift owns wrapping, spacing and placement.

Custom semantic controls can advertise `customActions` alongside the `custom`
action kind. The browser exposes those names as native buttons in an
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

The browser applies additive `accessibilityFocusRequest` generations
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

The ARIA sidecar presents logical tabs and their active panels.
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
