const defaultBrowserJourneyPort = 4173;

const configuredPort = process.env.SWIFTTUI_BROWSER_JOURNEY_PORT;
const parsedPort =
  configuredPort === undefined
    ? defaultBrowserJourneyPort
    : Number(configuredPort);

if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
  throw new Error(
    `SWIFTTUI_BROWSER_JOURNEY_PORT must be an integer from 1 through 65535; received ${configuredPort}.`,
  );
}

// Playwright exports the named capture to its workers. Bind the socket
// once in Bun so no other job can claim the port between lookup and listen.
export function browserJourneyServer(cwd?: string) {
  return {
    command: "bun run serve.ts",
    cwd,
    env: { SWIFTTUI_BROWSER_JOURNEY_OWNER: String(process.pid) },
    wait: {
      stdout:
        /SwiftTUI browser journey fixture: (?<PLAYWRIGHT_TEST_BASE_URL>http:\/\/127\.0\.0\.1:\d+)\//,
    },
    timeout: 120_000,
    reuseExistingServer: false,
  };
}

export const browserJourneyPort =
  configuredPort === undefined && process.env.SWIFTTUI_BROWSER_JOURNEY_OWNER
    ? 0
    : parsedPort;

// Qualification policy: same-origin assets, WASM compilation and runtime styles.
export const browserFixtureCSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'";
