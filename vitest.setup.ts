/**
 * Hermetic test environment.
 *
 * `remoteConfig()` reads `TOWER_URL` / `TOWER_TOKEN` from `process.env` by default, so a
 * developer who has those exported for a real server — which is the normal state for anyone
 * running `tower work` — would have the unit suite silently talk to **production**. That was
 * observed: six CLI tests failed because they were colliding with live claims on a hosted
 * instance rather than the temp-dir store they intended to use.
 *
 * Tests must never depend on, or reach, the machine's ambient configuration.
 */
const AMBIENT = [
  "TOWER_URL",
  "TOWER_PROXY_URL",
  "TOWER_TOKEN",
  "TOWER_AGENT",
  "TOWER_USER",
  "TOWER_SESSION_FIRST_MS",
  // Set inside Claude Code, where they would decide which window a test is.
  "CLAUDE_PID",
  "CLAUDE_CODE_SESSION_ID",
] as const;

for (const key of AMBIENT) delete process.env[key];
