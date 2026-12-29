# SwiftTUI Web Packages

**SwiftUI semantics, drawn in terminal cells, now on a web page.**

The browser-host packages for [SwiftTUI](https://swifttui.sh). Author your `App`
once and ship the same `View` tree, `@State`, and `@FocusState` to the browser,
rendered through Canvas with a semantic
accessibility tree, without a rewrite or a terminal emulator such as `xterm.js`.

[![npm @swifttui/web](https://img.shields.io/npm/v/@swifttui/web?label=%40swifttui%2Fweb)](https://www.npmjs.com/package/@swifttui/web)
[![npm @swifttui/build](https://img.shields.io/npm/v/@swifttui/build?label=%40swifttui%2Fbuild)](https://www.npmjs.com/package/@swifttui/build)
![License](https://img.shields.io/badge/license-MIT-3DA639)

A SwiftTUI app compiles to `wasm32-wasi` and streams a structured raster surface.
`@swifttui/web` paints that surface on a canvas and mounts an ARIA tree.
The ARIA tree presents reading order, names, roles, hidden state, announcements
and focus. Link destinations use native anchors for HTTP, HTTPS, mail and
telephone URLs. Default links open in the browser or configured host callback;
custom Swift callbacks use the action route once. Other
schemes have no executable browser URL. Text values on non-range roles use
accessible descriptions; numeric range controls retain `aria-valuetext`.
With the typed action contract, assistive focus, activation,
adjustment and supported value edits route back to SwiftTUI.
The same `App` and `Scene` run in a terminal and on a web page. These two
packages support a **static WASI bundle** and a **localhost WebHost**.
The framework itself lives in
[`SwiftTUI/swift-tui`](https://github.com/SwiftTUI/swift-tui). This repository
contains the browser deployment packages.

> Status: beta. The public API can change as the framework develops.

The [runtime guide](packages/web/README.md#canvas-rendering) describes cell
metrics, accessibility and input. The [build guide](packages/build/README.md#build-the-browser-companion)
covers standalone companion pages.

| Package | Role |
| --- | --- |
| [`@swifttui/web`](packages/web) | Browser runtime: scene-manifest loading, Canvas rendering, ARIA mounting, WebSocket + WASI scene bridges |
| [`@swifttui/build`](packages/build) | Build tooling: manifest generation, Swift WASI builds, wasm validation, and the `swifttui-web` CLI |

The split keeps build-time Swift processes and filesystem work out of the
browser-safe runtime. Thus, any bundler can import the runtime.

**Run the demo:** a live SwiftTUI app compiled to `wasm32-wasi` and mounted via
`@swifttui/web` runs at <https://swifttui.sh/webexample>. The reference template
that produces it is
[`swift-tui-counter-demo/WebExample`](https://github.com/SwiftTUI/swift-tui-counter-demo/tree/main/WebExample).

## Development archives

The [counter demo](https://github.com/SwiftTUI/swift-tui-counter-demo/blob/main/WebExample/package.json)
selects two archives from `dev-packages/` at one immutable commit. These
packages support wire version 4.

Starting with `1.0.0-dev.22`, the development build package requires the
matching runtime version as a peer. Install both archives in the same app.
For example, from a project next to this checkout, run

```bash
bun add ../swift-tui-web/dev-packages/swifttui-web-1.0.0-dev.22.tgz \
        ../swift-tui-web/dev-packages/swifttui-build-1.0.0-dev.22.tgz
```

You can also use `npm install` with the same paths or use two URLs pinned to
the same commit. A runtime-only app can install just the web archive.
The published npm build package still installs its runtime dependency.

After changing package sources, run `bun install --frozen-lockfile` and
`bun run pack:dev N` with a greater integer than the one in
`dev-packages/current.json`. Commit the two new archives and that file before
updating the demo URLs. Never overwrite an archive. Keep old URLs available
for existing locks. Run `bun run pack:dev --check` to verify the source and
archive hashes without rebuilding.

## Installation

Both packages publish to npm as ESM with bundled TypeScript declarations. You
do not need Bun or a TypeScript toolchain to use them. They contain compiled
`dist/` JavaScript and declarations (`.js` + `.d.ts`):

```bash
npm install @swifttui/web @swifttui/build
```

Each tagged GitHub release also attaches npm-compatible tarballs:

```bash
npm install \
  https://github.com/SwiftTUI/swift-tui-web/releases/download/0.22.2/swifttui-web-0.22.2.tgz \
  https://github.com/SwiftTUI/swift-tui-web/releases/download/0.22.2/swifttui-build-0.22.2.tgz
```

## Basic use

Build a SwiftTUI app to WASI with the build package:

```bash
npx swifttui-web build --package-path ./TerminalApp --app MyApp
```

Mount the resulting manifest and wasm from the browser runtime:

```ts
import { createWebHostApp } from "@swifttui/web";
import { createWasmSceneRuntimeFactory } from "@swifttui/web/wasi";

await createWebHostApp({
  mount: document.getElementById("app")!,
  manifestUrl: new URL("./scene-manifest.json", import.meta.url),
  sceneRuntimeFactory: createWasmSceneRuntimeFactory(
    new URL("./assets/app.wasm", import.meta.url),
  ),
});
```

The WASI runtime starts only if the host page serves these two headers. The
headers enable the `SharedArrayBuffer`-backed stdin that the runtime uses.
Without them, the canvas stays blank:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

## Working on these packages

An app needs only the `npm install` command above; it does not need Bun or
the Swift toolchain. Workspace development commands, publishing notes, and the
cross-repo fixture-corpus contract live in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md); repository conventions live in
[AGENTS.md](AGENTS.md).

## Documentation and support

- **Read the DocC:** project site and live API reference at <https://swifttui.sh/docs/documentation/>
- **The framework:** [`SwiftTUI/swift-tui`](https://github.com/SwiftTUI/swift-tui) covers the authoring API, products, and the full platform matrix
- **Terminal apps** use the default [`SwiftTUI` import](https://github.com/SwiftTUI/swift-tui/tree/main).
- **Questions and issues:** <https://github.com/SwiftTUI/swift-tui-web/issues>

## License

MIT; see [LICENSE](LICENSE). Each published package (`@swifttui/web`,
`@swifttui/build`) also bundles the license text.

## Version compatibility

See the [compatibility policy](docs/COMPATIBILITY.md) for supported major lines,
independent dependency adoption, and experimental interfaces.
