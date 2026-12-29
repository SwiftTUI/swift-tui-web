# Changelog

All notable changes to the `@swifttui/web` and `@swifttui/build` packages are
documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
preserves supported contracts from 0.21.0 until the next major release.
Breaking changes require 1.0.0; see [COMPATIBILITY.md](docs/COMPATIBILITY.md).

Additional release notes are available on
[GitHub Releases](https://github.com/SwiftTUI/swift-tui-web/releases).

## [Unreleased]

### Removed on the 1.0 development line

- Starting in `1.0.0-dev.21`, replace `captureWheelInput: true` with
  `wheelMode: "capture"` and `captureWheelInput: false` with
  `wheelMode: "passive"`. The default remains `"chain"`. The 0.x line
  retains the boolean option under the [compatibility policy](docs/COMPATIBILITY.md).

### Added

- Canvas editors negotiate `editingInputV2` with WebSocket and WASI hosts.
  The focused control can claim shortcuts while native text elements handle
  composition, selection and committed text. Command and Control have
  separate bindings.
- Clipboard requests belong to the originating connection and editor.
  A cut removes the selection only after a matching confirmed write.
  See [Keyboard and pointer input](packages/web/README.md#keyboard-and-pointer-input)
  for browser reservations, permissions and fallback behavior.

### Fixed

- Typing, tabbing through a second field and activating Save in quick
  succession preserves the order of edits and control actions. A Canvas
  click also waits for the preceding edits to reach Swift.
- Rapid typing follows the confirmed caret after overwrite or a smart
  substitution. Starting composition while the field gains focus now
  preserves the commit for that field.
- Clipboard shortcuts can use the physical key on non-Latin layouts when
  no binding claims the logical letter.
- Moving focus between a text field and another control keeps the Canvas
  in place so the next pointer event lands on the displayed control.
- Backspace in a read-only editor stays on the page in WebKit, including
  while a new focus request is still pending.
- Orca now speaks live updates in Firefox, including copy confirmation,
  Edit menu choices and Find results. The announcement stays out of the
  document's searchable text.

## [0.22.2] - 2026-11-28

The browser runtime's accessibility mount is restructured without a behavior
change: the listeners of an actionable element are now separate, named steps.
The compiled browser fixture builds against SwiftTUI 0.25.1 instead of 0.20.1.
The public APIs and supported protocol contracts are unchanged from 0.22.1.

## [0.22.1] - 2026-11-23

The build CLI selects the Swift 6.4.3 WASI SDK by default. The browser
runtime preserves input method editor (IME) confirmation in native editors.

## [0.22.0] - 2026-11-10

The browser runtime and build CLI retain their paired package identity and
supported protocol contracts. This is the final synchronized organization
release; later releases version independently under the major-compatible policy.
The frozen compiled framework fixture remains at 0.20.1.

## [0.21.0] - 2026-11-05

The browser runtime and build CLI continue to ship together. The packed build
package selects the exact paired web package. Browser/WASI compatibility is
qualified through named host, surface and launch profiles, including recovery
after a missed frame. The compiled Swift fixture selects the published 0.20.1
framework selection. A future web update does not require the framework to
replace its deliberately selected browser bundle.

## [0.20.1] - 2026-11-01

Coordinated package metadata for SwiftTUI 0.20.1. The browser runtime and build
APIs are unchanged from 0.20.0. The browser qualification fixture consumes
framework 0.20.0 and will advance to 0.20.1 after coordinated release acceptance.

## [0.20.0] - 2026-10-30

Coordinated package metadata for SwiftTUI 0.20.0. The browser runtime and build
APIs are unchanged from 0.19.5. The browser qualification fixture now consumes
framework 0.19.5 and will advance to 0.20.0 after coordinated release acceptance.

## [0.19.5] - 2026-10-26

Coordinated package metadata for SwiftTUI 0.19.5, with five browser-runtime
repairs. The compiled browser fixture stays on framework 0.19.4 until
coordinated release acceptance.

### Fixed

- Wheel travel between 16 and 17 cells clamps to 16 and discards the excess,
  as documented, instead of carrying it into the next wheel; the bound applies
  to the carried plus new travel (STUI-1274).
- Sub-cell wheel travel is carried in the wheel's device unit, so travel that
  adds up to an exact number of cells is sent on the wheel that completes it,
  not one wheel late (STUI-1275).
- A wheel the host leaves to the page or the browser (Ctrl/Command+wheel,
  passive mode, a pointer outside the grid, a chain-mode fall-through) applies
  the reversal rule and drops carried travel when it reverses (STUI-1276).
- Duplicate accessibility siblings that share an occurrence-free wire id each
  keep their own element and DOM id, keyed by their `actionTarget`, so
  activating one no longer targets the other (STUI-1259).
- `StdIOPipe.consume` keeps a queued chunk that the newly attached consumer
  refuses, and the chunks after it, so none is lost or overtaken (STUI-1294).

## [0.19.4] - 2026-10-25

Coordinated package metadata for SwiftTUI 0.19.4, with two browser-runtime
repairs and the expanded conformance corpus. The compiled browser fixture
stays on framework 0.19.3 until coordinated release acceptance.

### Fixed

- Wheel and trackpad scrolling reaches Swift as proportional, bounded cell
  deltas instead of one cell per event. Pixel deltas divide by the presented
  cell size and carry sub-cell travel to the next event, line deltas are one
  cell per line, page deltas are the presented grid, and each axis of one
  wheel record carries at most 16 cells (STUI-1191).
- The WASI bridge no longer sends a second copy of an image or keyframe resync
  request when a `StdIOPipe.subscribe()` observer declines a write that a
  pending read, the readable queue or the exclusive consumer already took; a
  request the exclusive consumer refuses is still retried once (STUI-1252).

## [0.19.3] - 2026-10-25

Coordinated package metadata for SwiftTUI 0.19.3, with two browser-runtime
repairs. The compiled browser fixture remains on framework 0.19.0 until
coordinated release acceptance.

### Fixed

- `StdIOPipe` observers registered with `subscribe()` now see a write that
  satisfies a pending read, and a declining observer rejects that write as on
  the queued path (STUI-1181).
- The Canvas renderer leaves Ctrl/Command+wheel to the browser for zoom, as the
  DOM renderer already did (STUI-1190).

## [0.19.2] - 2026-10-24

Coordinated package metadata for SwiftTUI 0.19.2, with expanded browser-runtime
contract coverage and seeded test generation. Browser runtime and build-tool
behavior are unchanged. The compiled browser fixture remains on framework
0.19.0 until coordinated release acceptance.

## [0.19.0] - 2026-10-21

Coordinated package metadata for SwiftTUI 0.19.0. Browser runtime and build-tool
behavior are unchanged. The browser qualification fixture covers SwiftTUI
0.18.3 and advances after coordinated release acceptance. Artifact publication
leaves the GitHub release body empty for separately authored release notes.

## [0.18.3] - 2026-10-17

Coordinated package metadata for SwiftTUI 0.18.3. The browser qualification
fixture covers the published SwiftTUI 0.18.2 framework.

## [0.18.2] - 2026-10-17

Coordinated release metadata for SwiftTUI 0.18.2. Browser runtime and build-tool behavior are unchanged. The browser qualification fixture now covers framework 0.18.1 and advances to 0.18.2 after coordinated release acceptance.

## [0.18.1] - 2026-10-17

Lockstep release for the SwiftTUI 0.18.1 bug fixes. Browser runtime and build-tool
behavior are unchanged from the published 0.18.0 artifacts. The browser
qualification fixture covers framework 0.18.0 and advances after coordinated
release acceptance.

## [0.18.0] - 2026-10-14

### Added

- `swifttui-web build:web` and `buildBrowserBundle` produce standalone browser
  companions without a Swift or WASM build. Choose Canvas or experimental DOM
  explicitly; DOM bundles include their fonts and license (STUI-945).
- A self-starting local DOM demo for browser development (STUI-942).

### Changed

- Explicit renderer builds exclude the unused renderer and reject attempts to
  select it at runtime. Canvas remains the default; framework companions use a
  Canvas-only bundle. General runtime imports retain both renderer choices
  unless the bundler sets the renderer define (STUI-945).
- Experimental DOM rendering uses packaged Ioskeley Mono fonts (STUI-926).

## [0.17.0] - 2026-10-12

Lockstep release for SwiftTUI 0.17.0. Browser runtime and build-tool behavior
are unchanged from 0.16.0. The browser qualification fixture now covers
framework 0.16.0; it advances to 0.17.0 after coordinated release acceptance.

## [0.16.0] - 2026-10-08

Browser hosts expose richer control and document semantics, preserve native
text interaction, and carry live accessibility preferences to the runtime.
Use matching framework and browser versions for the new capabilities; the
documented browser and assistive-technology qualification limits still apply.

### Added

- Native assistive Picker choices, shared widget properties, composite
  navigation and modal semantics, and custom assistive actions in Canvas and
  DOM presenters. Selection uses live opaque option tokens rather than labels
  or array offsets (STUI-654, STUI-655, STUI-658, STUI-659, STUI-660).
- Independent assistive focus, named content navigation, and native scene
  selection for shared terminal companions (STUI-656, STUI-665).
- Native editor text selection and composition, directed edit ranges, and
  structured authored paragraphs with negotiated text spacing (STUI-579,
  STUI-662).
- Live browser preference controls and initial Canvas preference handshakes;
  Canvas typography uses shared measured geometry, forced system colors are
  respected, and review focus has a contrasting presentation (STUI-668,
  STUI-669, STUI-671).

### Fixed

- DOM text can be selected without a global selection mode. Paragraph copy,
  native Find, and row separators remain accurate through retained updates;
  unchanged resize notifications preserve retained styles (STUI-559, STUI-641,
  STUI-642).
- Default semantic links open through the browser host, and assistive Picker
  activation stays on its native control with placed option bounds
  (STUI-658, STUI-713).
- Hover and cursor updates resume after an off-surface pointer release,
  including a scene switch during a press (STUI-710).
- Pointer cancellation, WASI disposal and paused-worker wakeup release their
  owned resources; retained pipe data and browser diagnostics remain bounded
  (STUI-569, STUI-573, STUI-579).
- Assistive action dispatch recovers after presentation errors, and native
  editor text is redacted from browser test diagnostics (STUI-660, STUI-662).

## [0.15.1] - 2026-09-25

Lockstep version bump only; the package contents are unchanged from 0.15.0.
The SwiftTUI framework 0.15.1 caps its `swift-collections` dependency below
1.7.0 (see the swift-tui changelog), and every lockstep package moves with it.

## [0.15.0] - 2026-09-25

Paints are batched per animation frame, the experimental DOM presenter is
qualified and bounded, browser accessibility gains semantic control actions,
and two optional diagnostic seams make input-to-presentation latency
measurable.

### Changed

- Batch surface paints with `requestAnimationFrame` (STUI-143). Every frame
  the runtime receives within one animation frame is painted once, as the
  newest frame, with the damage of the coalesced frames unioned and image
  payloads that only a coalesced frame carried spliced in, so content-addressed
  images are never re-requested because their record was skipped. Frames are
  still decoded and applied in transport order; pointer geometry,
  `preferredGridSize`, and `focusPresentation` advance on receipt, while the
  painted surface and the ARIA sidecar advance with the paint, and imperative
  announcements from every coalesced frame are delivered in order. Resizes,
  restyles, and a document becoming visible paint synchronously and fully.
  A Chrome journey measured a 120-frame burst of full 80x24 repaints at 1
  paint and 38 ms of main-thread time, against 119 paints and 166 ms before.

### Added

- `WebHostAppOptions.paintScheduling` and
  `WebHostSceneRuntimeOptions.paintScheduling`: an animation-frame pair to
  paint through, or `"synchronous"` for the previous paint-per-frame behavior.
  Hosts without `requestAnimationFrame` paint synchronously.
- `WebHostSceneRuntime.paintStatistics`: frames presented, paints delivered,
  frames coalesced, and whether a paint is pending.
- `ManualAnimationFrameScheduler` in `@swifttui/web/testing`: a hand-ticked
  animation-frame pair for deterministic paint tests.
- `WebHostSceneRuntimeOptions.onSurfacePainted`: called after every completed
  presenter paint (Canvas or DOM) with the applied frame, `performance.now()`
  after the paint returned, and the number of frames the paint superseded.
  A diagnostic seam for input-to-presentation measurement; it marks an
  observable presentation boundary, not a physical display timestamp
  (STUI-618).
- `WasmSceneRuntimeFactoryOptions.onInputWritten`: called when each logical
  input write settles in the shared stdin ring (or the main-thread executor's
  queue) with its size, `performance.now()`, and outcome. Marks where the
  host's part of input ingress ends (STUI-618).
- Experimental DOM presenter: measured typography and geometry with packaged
  fonts (STUI-545), stability across browser platforms (STUI-548), layout and
  input correlated with captured geometry revisions (STUI-552), presentation
  fidelity with bounded retained resources (STUI-558), native links and
  geometric glyphs with selected-node preservation (STUI-144, STUI-366 to
  STUI-369), and a documented support boundary (STUI-581).
- Browser accessibility: semantic control actions connected to the runtime
  (STUI-356), accessibility bounds aligned with rendered controls (STUI-539),
  assistive navigation preserved across unchanged frames, and native
  password semantics preserved (STUI-541).
- Browser engines are qualified with compiled Swift WASM in the e2e lane
  (STUI-147).

### Fixed

- Host wire decoding and raster allocation are bounded (STUI-303).

## [0.14.0] - 2026-09-20

### Changed

- Publish both browser packages for coordinated release 0.14.0. Browser APIs
  and behavior are unchanged from 0.13.5.

## [0.13.5] - 2026-09-16

### Changed

- Publish both browser packages for coordinated Swift 6.4 release 0.13.5.
  Browser APIs and behavior are unchanged from 0.13.4.

## [0.13.4] - 2026-09-15

### Changed

- Build browser applications with Swift 6.4.0 and its matching WebAssembly SDK.

## [0.13.3] - 2026-09-14

### Changed

- Document current browser rendering and accessibility behavior.
- Publish both browser packages for coordinated release 0.13.3.

## [0.13.2] - 2026-09-13

### Changed

- Qualify full-grid canvas clipping cost and document fallback glyph behavior.
- Publish both browser packages for coordinated release 0.13.2.

## [0.13.1] - 2026-09-12

### Changed

- Publish both browser packages for coordinated release 0.13.1. Browser package
  behavior is unchanged from 0.13.0.

## [0.13.0] - 2026-09-10

### Changed

- Publish both browser packages for coordinated release 0.13.0. Browser package behavior is unchanged.


## [0.12.1] - 2026-09-09

### Changed

- Publish both browser packages at the corrected coordinated 0.12.1 version.
  Package behavior is unchanged from 0.12.0.

## [0.12.0] - 2026-09-08

### Changed

- Publish `@swifttui/web` and `@swifttui/build` at the coordinated 0.12.0
  version. Browser package behavior is unchanged from 0.11.3; the updated
  framework supplies the style, input, layout, animation, and lifecycle fixes.

## [0.7.0] - 2026-08-06

### Changed

- **Browser/WASI environment variables now use `SWIFTTUI_*` exclusively.**
  Manifest capture, host-wire negotiation, render mode, scene selection,
  sizing, diagnostics, and render-style keys no longer use legacy prefixes.

## [0.1.15] - 2026-07-22

### Changed

- **Stack-lean engines default `SWIFTTUI_LEAN_RETAINED_REUSE=1`.** Engines
  that keep the stack-lean resolve profile (JSC, Gecko, unknown) now opt
  the SwiftTUI WASI runtime into retained reuse under that profile. A
  reuse hit short-circuits the resolve descent — the stack-safety
  direction — and cuts the steady WebKit worker pipeline from 27.6 to
  10.8 ms/frame (measured 2026-07-22 against the granular-observation
  WebExample). Caller-provided environment still wins, and wasm builds
  predating swift-tui 0.1.15 simply never read the variable. V8 remains
  non-lean, where the flag is inert.

## [0.1.14] - 2026-07-21

### Added

- **DOM surface renderer.** `createWebHostApp({ renderer: "dom" })` (and
  `WebHostSceneRuntimeOptions.renderer`) presents surface frames as an
  absolutely positioned DOM element tree instead of a `<canvas>`: one row
  container per grid row, one `<span>` per styled cell run, `<img>` elements
  for surface images. Native font shaping and fallback (emoji, CJK), crisp
  text at any page zoom, an inspectable element tree, and native text
  selection — hold Alt/Option and drag to select and copy the app's text
  while plain drags remain pointer input for the app. Damage-scoped frames
  rebuild only the touched rows; grid alignment stays exact by stretching
  each glyph advance to the cell width via `letter-spacing`. Box-drawing
  characters render as font glyphs and underline/strikethrough patterns map
  to CSS `text-decoration`, so hairline details may differ from the canvas
  painter. The canvas renderer remains the default and is unchanged. New
  exports: `DomSurfacePainter`, `WebHostSurfacePainter`,
  `WebHostSurfaceRendererKind`, `SurfaceMetrics`,
  `resolvedSurfaceForeground`, `resolvedSurfaceBackground`; the demo
  bootstrap honors a `?renderer=dom|canvas` query parameter.

## [0.1.13] - 2026-07-21

### Added

- **Hidden scenes suspend their apps** instead of burning CPU. A scene that
  cannot be seen — switched to the background, or any scene while the
  document is hidden — now parks its WASI run loop between `poll_oneoff`
  waits *and freezes its monotonic clock*, so pending timeouts keep their
  remaining time, animation clocks observe no elapsed time, and resume is
  burst-free. Both execution modes are covered: the worker path parks on a
  `SharedArrayBuffer` pause cell (`Atomics.wait`), the JSPI main-thread path
  awaits a resume promise. Continuously animating demos (e.g. the Game of
  Life scene, ~25% of a core on Safari) now cost ~0% CPU whenever hidden;
  hidden-tab burn matters especially on Safari/WebKit, which does not
  throttle worker `Atomics.wait` timeouts. Opt out per app with
  `createWebHostApp({ suspendHiddenScenes: false })` or per runtime with
  `suspendWhenHidden: false`; embedders can also drive
  `WebHostSceneRuntime.setDocumentVisible(...)` from their own visibility
  signal (e.g. an `IntersectionObserver` for off-screen iframes). New
  `./wasi` exports: `PausableMonotonicClock`, `createWasmPauseCell`,
  `setWasmPauseCellPaused`, `WorkerWasmPauseGate`, `MainThreadWasmPauseGate`,
  `installPausableClockTimeGet`. The worker start message gains an optional
  `pauseCell` key; older workers ignore it and keep the old always-running
  behavior.

## [0.1.12] - 2026-07-21

### Changed

- **Stack-lean profile default is OFF on confirmed V8 workers**
  (`stackProfileEnvironmentDefaults` → `SWIFTTUI_STACK_LEAN_PROFILE: "0"`
  iff `engine === "v8"`), exiting the 0.1.10 lean-everywhere hold. The
  hold's stated exit condition is met: the 0.1.9 coalescing was
  completed-frame disposal (fixed by 0.1.11's `async-no-cancel` render
  mode), not lean-vs-non-lean publication behavior, and the live
  non-lean + `async-no-cancel` combination measures the same
  distinct-generation coverage as lean at roughly half the per-frame
  pipeline cost. JSC stays lean (worker stack budget); Gecko stays lean
  by live measurement (its worker overflows the non-lean shape). The
  main-thread (JSPI) hold is unchanged pending a JSC main-thread soak
  and per-release Safari 27 depth-budget re-measurement. Overrides:
  `SWIFTTUI_STACK_LEAN_PROFILE` in the caller environment or the
  examples' `?leanProfile=` page seam.

## [0.1.11] - 2026-07-20

### Changed

- **`BrowserWASIBridge` now defaults `SWIFTTUI_RENDER_MODE` to
  `async-no-cancel`** (engine-blind, both worker and main-thread execution
  modes). The 0.1.9 live coalescing was completed-frame *disposal* under
  supersession — visual-only drops (`dropped_completed`) plus pre-start
  cancels (`cancelled_before_start`) saturating at the starvation floor —
  not transport publication: on the single-threaded WASI drive, tick
  invalidations surface exactly where the async driver's supersession
  predicate samples. `async-no-cancel` keeps scheduler intent-merging as
  the backpressure valve but commits every completed frame; measured on
  the deployed Life scene it lifts distinct-generation coverage 0.22 →
  0.86 (worker) / 0.88 (main-thread) with per-frame cost unchanged, and
  live lean sessions measure zero drops/cancels, so the default is safe
  engine-blind. Callers and the examples' `?renderMode=` page seam
  override via `environment`; rollback is the one-line default.

## [0.1.10] - 2026-07-20

### Added

- **Main-thread (JSPI) wasm execution mode.** `MainThreadWasmExecutor` runs
  the app wasm on the main thread with `poll_oneoff` wrapped in
  `WebAssembly.Suspending` and `_start` via `promising`, backed by
  `MainThreadInputQueue` (no SharedArrayBuffer → no COOP/COEP requirement).
  Opt-in via the `executionMode: "main-thread"` factory option; `"auto"`
  (the default) selects it only when JSPI is available and SharedArrayBuffer
  is not — workers remain the auto default on JSPI-capable engines.

### Changed

- **Stack-lean defaults are held ON for every engine** (reverts 0.1.9's V8
  lean-off default). Under the non-lean profile, framework reuse gates
  coalesce per-tick frame emission — a worse live regression than lean's
  resolve cost. The hold's exit condition is framework-side per-tick frame
  emission under reuse. `stackLeanRecommended` is still reported for
  visibility; nothing applies it.
- **`@swifttui/build` default wasm linear-memory stack raised 1 MiB → 16 MiB**
  (`-z stack-size=16777216`). The 1 MiB default overflowed
  (`memory access out of bounds`) in deep non-lean scenes on every engine.

## [0.1.9] - 2026-07-20

### Added

- **`WasmEngineCapabilities`**: engine-family classification from Error
  mechanics (V8 `    at ` stack frames vs JSC/Gecko `fn@url` shapes; Gecko
  split by the `fileName` instance property, JSC by `sourceURL` with a
  stack-shape fallback for trunk WebKit) and JSPI capability detection
  (`supportsJSPI` requires both `WebAssembly.Suspending` and `promising`).
  `BrowserWASIBridge` injects engine-derived stack-profile environment
  defaults before caller overrides, and accepts injectable
  `engineCapabilities`.
- Engine-differentiated stack-lean default (V8 → non-lean). Reverted in
  0.1.10 — see above.

## [0.1.8] - 2026-07-20

Lockstep release across the SwiftTUI org; no changes to the web packages. The
release vehicle for `swift-tui`'s WASI depth-capped chunked resolve (the
Safari/WebKit worker stack-overflow fix), which ships to browsers through the
re-vendored bundle.

## [0.0.20 – 0.1.7] - 2026-06-16 – 2026-07-18

Backfilled summary (individual entries were not written at release time):

- **0.1.5** (2026-07-12): consume the F19 additive wire fields (hyperlinks,
  hidden, focus presentation, preferred grid) and add the version-skew guard
  with a shared canonical totality fixture (F57/F54).
- **0.1.0** (2026-06-24): split the `WebHostSceneRuntime` god-class into
  focused collaborators; keyed diff-and-reuse for the ARIA accessibility
  tree; code-quality fixes (wasm strip-failure restore, ring-buffer overflow
  handling).
- **0.0.23** (2026-06-19): default wheel mode to `"chain"` so embeds let the
  page scroll.
- Remaining tags (0.0.20, 0.0.21, 0.0.24–0.0.27, 0.1.1–0.1.4, 0.1.6, 0.1.7)
  were org lockstep releases with no functional web-package changes beyond
  packaging/publishing setup (npm provenance, release-tag publishing).

## [0.0.19] - 2026-06-10

Lockstep release across the SwiftTUI org (the Android host preview lands in
`swift-tui`; no functional changes to the web packages). `@swifttui/web` and
`@swifttui/build` attached to the GitHub `0.0.19` release as tarballs.

### Added

- `LICENSE` (MIT) at the repo root and inside both publishable packages
  (`packages/web`, `packages/build`) so the npm tarballs ship the license text
  they declare in `package.json`.
- README: a "See it running" link to the live browser demo
  (<https://swifttui.sh/webexample>) and the `WebExample` reference template, and
  a License section.

## [0.0.18] - 2026-06-07

- Lockstep release across the SwiftTUI org. `@swifttui/web` and
  `@swifttui/build` published to npm and attached to the GitHub `0.0.18` release
  as tarballs.

[Unreleased]: https://github.com/SwiftTUI/swift-tui-web/compare/0.21.0...HEAD
[0.21.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.21.0
[0.20.1]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.20.1
[0.20.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.20.0
[0.19.5]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.19.5
[0.19.4]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.19.4
[0.19.3]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.19.3
[0.19.2]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.19.2
[0.19.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.19.0
[0.18.3]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.18.3
[0.18.2]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.18.2
[0.18.1]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.18.1
[0.18.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.18.0
[0.17.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.17.0
[0.16.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.16.0
[0.15.1]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.15.1
[0.15.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.15.0
[0.14.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.14.0
[0.13.5]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.5
[0.13.4]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.4
[0.13.3]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.3
[0.13.2]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.2
[0.12.1]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.12.1
[0.12.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.12.0
[0.7.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.7.0
[0.1.15]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.15
[0.1.14]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.14
[0.1.13]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.13
[0.1.12]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.12
[0.1.11]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.11
[0.1.10]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.10
[0.1.9]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.9
[0.1.8]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.1.8
[0.0.19]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.0.19
[0.0.18]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.0.18

[0.13.0]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.0

[0.13.1]: https://github.com/SwiftTUI/swift-tui-web/releases/tag/0.13.1
