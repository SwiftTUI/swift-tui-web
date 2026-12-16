# Browser and compiled WASM journeys

Playwright runs the owned browser journeys in Chromium, Firefox and WebKit.
Every project uses the browser revision pinned by `@playwright/test` in
`bun.lock`. Fixtures import the built public package entry points in `dist/`
and are served with COOP/COEP headers.

## Running the journeys

The development branch speaks wire version 4. Compiled journeys need a
matching Swift producer. The standalone `Fixtures/BrowserApp` manifest stays
pinned to the public HTTPS `swift-tui` tag **0.25.1** and records transitive
versions in `Package.resolved`. On `1.0.0-dev`, run compiled checks in a
coordination workspace that supplies the matching development framework.

Run these commands from the web repository root in that workspace.

```bash
bun install --frozen-lockfile
bunx playwright install --with-deps chromium firefox webkit
bun run test:browser
```

The full command builds both packages, compiles the Swift fixture and runs the
matrix. Compiling requires Node 24, Bun 1.3.14, swiftly with the repository's
`.swift-version` (6.4.3), the matching `swift-6.4.3-RELEASE_wasm` SDK, and
Binaryen 130 (`wasm-opt`). Swiftly supplies `llvm-objcopy`. Ubuntu CI installs
these using `.github/workflows/test.yml` and
`Scripts/install_browser_fixture_toolchain.sh`.

After building, run `bun run test:browser:built --project=webkit` to repeat one
engine without rebuilding the Swift app. Run `bun run build:browser-fixture`
again after changing its Swift sources, manifest or dependency lock. A missing
compiled fixture fails server startup with the rebuild command.

`SWIFTTUI_BROWSER_EXECUTABLE` overrides only the Chromium executable for local
diagnostics; leave it unset for the pinned CI matrix. JSON results, HTML reports,
state attachments, failure screenshots and retained failure traces go beneath
`.build/browser-journey/`. Open the report with
`bunx playwright show-report .build/browser-journey/report`.

CI builds one WASM artifact, then downloads those exact bytes into three
independent browser jobs (`fail-fast: false`). Each job uploads its reports even
on failure. Build output is uploaded separately; compiler/package failures are
distinguishable from browser/runtime failures.

Playwright starts a server on a free loopback port and reads the bound URL
from its startup message. To choose a fixed port, set
`SWIFTTUI_BROWSER_JOURNEY_PORT` to an integer from 1 through 65535.

To check server cleanup after building the fixture, leave another service on
port 4173 and run `bun run test:browser:built BrowserNavigation --project chromium`.
The test must pass without using that service. Repeat with a free port set
explicitly, then terminate the Playwright process while the test is running.
Within a few seconds the fixture's `/health` endpoint must be unreachable and
the same command must be able to bind the port again.

To inspect the fixture after building, run `bun packages/web/e2e/serve.ts`.
Open `/compiled-wasm.html` at the printed address. Choose an example or call
`window.__compiledWasm.start`. The **Stress tests** disclosure holds Deep
(96 wrappers) and Animation. The direct link `/compiled-wasm.html?scene=deep`
starts the same Deep worker. A stopped scene stays stopped until you choose
**Retry scene**, which creates a new runtime. Other scenes keep their state.
Developer diagnostics for the last four failures are available through
`window.__compiledWasm.snapshot().failures`.

### macOS WebKit navigation harness

The pinned WebKit 2311 can exhaust native AppKit window-animation threads when
the display sleeps during a long run (STUI-909;
[upstream diagnosis](https://github.com/microsoft/playwright/issues/42385#issuecomment-5539073362)).
The symptom is an initial `page.goto` that issues no network request, even
though the fixture server is healthy. Short slices can pass independently.

On macOS only, `webkit-macos.sh` launches Playwright's pinned executable with
the process-local `NSAutomaticWindowAnimationsEnabled=NO` preference. It keeps
Playwright's default arguments, including headed/headless selection. It does
not write persistent user defaults or change web-page animations, timeouts,
retries, assertions or the Linux CI launch. Reassess this workaround when
updating the pinned browser version.

`BrowserNavigation.browser.ts` is the reduced regression: it opens, navigates
and closes 120 fresh contexts in one browser process without loading SwiftTUI
code. Run `bun run test:browser:built BrowserNavigation --project=webkit` after
the normal build. For manual macOS qualification, leave the display asleep
during the run and wake it afterward; the test itself never changes display
power state. The regression runs in all three engine projects under the
180-second navigation timeout and zero-retry policy. Other browser tests retain
their configured budgets.

## Compiled Swift WASM

`CompiledWasm.browser.ts` executes the two counter scenes in `Fixtures/BrowserApp`,
which also contains animation/deep-tree probes, images, an accessibility action
scene, richer controls and nested scrolling. `build-wasm-fixture.ts` calls the
public `@swifttui/build` entry point to capture the native scene manifest and
compile, optimize, strip and validate the WASI module. The generated binary
stays in `.build/`.

`CompiledWasmDeep.browser.ts` runs in the regular browser suite. It checks
paint and semantics at 96 wrappers, state across switches, producer-acknowledged
resize, pause and resume, teardown, and explicit retry after a real WASM trap.
Its finite workload makes no timing guarantee. The separate opt-in
`JspiQualification` suite still measures input and page responsiveness.

The journey uses `createWebHostApp`, `createWasmSceneRuntimeFactory` and
`startWasmSceneWorker`. Keyboard and pointer events increment Swift `@State`;
real stdout frames and the presented accessibility tree prove the result.
Alpha and Beta keep independent counters through repeated controller scene
switches. Disposal removes the host elements and closes both browser workers, or
settles both actual JSPI export promises, including the hidden scene.

The accessibility scene includes a **Focus Name** button that sets Swift
`@FocusState`, and visible **Decorative star / Decorative dot** text inside an
`accessibilityHidden()` group. These provide app-driven focus and hidden-subtree
observations for native accessibility inspection and screen-reader walkthroughs.

| Engine project | Required engine classification | Worker prerequisites | JSPI journey |
| --- | --- | --- | --- |
| Chromium | V8; full stack profile | Cross-origin isolation and SharedArrayBuffer | Run when both JSPI functions exist |
| Firefox | Gecko; lean stack profile | Cross-origin isolation and SharedArrayBuffer | Run when both JSPI functions exist |
| WebKit | JSC with sourceURL, otherwise unknown; lean profile | Cross-origin isolation and SharedArrayBuffer | Run when both JSPI functions exist |

The capability test records the browser version, engine probe and both JSPI
function types. A missing capability produces an explicit skipped main-thread
test with a reason; an available capability must pass the entire journey.
Skips do not count as JSPI execution evidence. The main-thread journey also
requires zero workers, so a worker fallback cannot pass it. These small
functional journeys do not qualify production responsiveness or change the
runtime's automatic execution-mode policy.

## Synthetic browser/WASI transport

`AccessibilityActions.browser.ts` checks typed assistive requests and value
acknowledgements, plus actual browser bounds for nested controls and native
inputs over the canvas. Moving or hiding a semantic parent
preserves scene-space child bounds, and the transparent overlay leaves pointer
hit testing on the painted surface. These checks do not observe a screen
reader's own focus outline.

`PreviewReadiness.browser.ts` connects the real `WebHostSceneRuntime` and
`BrowserWASIBridge` to a deterministic TypeScript transport peer. It does not
execute WASM. It checks actual browser events and pixels:

- key and pointer records cross the public WASI bridge;
- the ARIA tree has stable reading order, names, roles, hidden-content
  filtering, a live announcement, and runtime-origin focus;
- a `ResizeObserver` change reaches the WASI resize pipe;
- wheel input is captured while the published region can scroll and falls
  through to page scrolling at its lower boundary;
- two tab counters survive repeated Alpha → Beta → Alpha → Beta switches; and
- a decoded PNG is painted at 25% opacity, then repainted at 75% from a frame
  that repeats its image identity without `dataBase64`.

This is a browser-host/WASI-transport journey, not a second implementation of
the Swift view graph. The synthetic transport peer changes its frame in
response to the real wire input so the browser boundary stays deterministic;
Swift `TabView` archive behavior remains owned and tested in `swift-tui`.

`AccessibilityActions.browser.ts` drives the built public runtime through the
same bridge with a synthetic semantic frame. All three engines verify focus,
activation, adjustment, native input editing, acknowledgements, rejected-value
restoration, disabled nodes, removed listeners and update-echo suppression.
These protocol checks do not execute Swift or listen to a screen reader.

## Semantic presentation boundary

| Checklist item | Browser status | Journey evidence |
| --- | --- | --- |
| Reading order | Presented | Ordered `data-accessibility-id` tree |
| Names and roles | Presented | `tablist`, `tab`, `textbox`, `status`, and `img` attributes |
| Focus visibility | Runtime-origin only | Focused editor node and `focusIndicator` |
| Live announcements | Presented | Polite counter announcement |
| Hidden content | Presented | Inactive panel is absent from the ARIA tree |
| Text cursor anchoring | Projected from the focused node | `AccessibilityFocus.browser.ts` checks the painted caret against shared presented geometry |
| Assistive activation, adjustment, editing, value/state, and assistive-origin focus | Supported when runtime action metadata is available | `AccessibilityActions.browser.ts` exercises the adapter with a synthetic peer |

## Animation-frame paint batching

`PaintBatching.browser.ts` drives the public runtime on the public WASI bridge
with a synthetic peer and lets each engine's own `requestAnimationFrame` paint.
For a 120-frame burst delivered in one task it asserts one paint against 119
for the same runtime under `paintScheduling: "synchronous"`, and that the
canvas pixels after the single unioned paint equal the pixels after painting
every frame — for one-cell deltas on a 20x6 grid and for full repaints of an
80x24 grid. It logs both runtimes' main-thread time as `PAINT-BATCHING`. A
second case moves a hyperlink between two frames and, inside the same task,
clicks both rows with pointer events that carry the engine's real mouse
pointer id (learned from a genuine `page.mouse.move`, since Firefox numbers
the mouse 0 and the others 1): the click resolves against the newest frame
while the pixels still show the previous one.

## Incremental Canvas pixel oracle

`CanvasDamage.browser.ts` imports the production Canvas painter through its own
fixture and compares each engine's actual pixel buffers after repeated partial paints
against a full repaint. Cases include translucent overlapping images, disjoint
damage, nonzero placement/clip origins, and device scales 1 and 2. It verifies
composition and clipping independently of the unit tests' recording contexts.
It also checks adding, changing, and removing italic glyphs at measured
monospace cell dimensions: full and partial paints produce the same pixels,
and glyph ink stays inside its declared span.

The same fixture decodes a raw animated GIF. Repeated paints must keep the
first red frame. `ImageTiming.browser.ts` checks that the compiled Swift
`AnimatedImage` follows live motion preferences and suspends offscreen.

## Canvas geometry and input

`BrowserBundle.browser.ts` builds the companion, loads the resulting page and
checks that it mounts a single canvas. `CanvasGeometry.browser.ts` checks hidden
mounts, narrow containers, CSS zoom, fractional padding, transformed pointer
coordinates, semantic bounds and the diagnostics for unsupported transforms.
Cancellation, lost capture and window blur must end a gesture exactly once.

`CanvasGeometryRevision.browser.ts` delays producer responses to exercise
stale-frame rejection, correlated resizes, type enlargement and focus through
continuous input. `GeometryCorpus.browser.ts` feeds Swift-generated frames
through the WASI and WebSocket bridges. `CanvasReading.browser.ts` checks the
compiled reading scene at 320 CSS pixels, enlarged text and custom spacing,
including scrolling and control activation.

Run `bun run test:browser:w2` from the repository root to exercise input,
resizing, presentation and recovery under adverse conditions. The Chromium
suite uses its own server and synthetic transport, so it can run without
compiling the Swift fixture.

## Measured JSPI policy qualification

Run `SWIFTTUI_JSPI_QUALIFY=1 bun run test:browser:built JspiQualification` after
building the fixture. These performance samples are opt-in; default CI explicitly
skips them. The compiled fixture adds a 256-label animated scene and a
96-wrapper tree beside the two functional counters. The input workload performs
50 increments per sample; the deep-tree workload performs five (three samples
in either case). Each sample lasts at least three seconds. Tests retain CPU,
input-to-frame latency, heartbeat, delivered-frame, hidden/resume and teardown
measurements. CPU is the sum of cumulative process time for the browser process
tree beneath the Playwright worker, using `ps` on macOS/Linux; it includes browser
and automation overhead and is not a WASM instruction counter. On macOS, WebKit
XPC processes can escape the descendant tree, so WebKit CPU is incomplete and
cannot qualify a faster default. Performance
bounds decide policy in a dated report, not a flaky pass/fail CI threshold.

## Compiled controls and lifecycle

`CompiledControls.browser.ts` checks Swift state for buttons, toggles,
adjustment, text and secure input, paste, committed composition, a picker,
disclosure, modal presentation, retained scenes and nested scrolling. It checks
that a conditional control returns in the same order on the canvas and in the
accessibility tree, and that cancelling a real drag leaves the next drag usable.
The WASI process-launch control reports its unavailable native PTY capability.
Secure input suites disable traces, video and screenshots. The fixture
redacts observed editable input records.

`WasmLifecycle.browser.ts` covers disposal during worker and JSPI startup,
worker failures and deployment without isolation. `WasmDeployment.browser.ts`
checks the same-origin content security policy and visible failure when a
browser cannot load the WASM asset.
