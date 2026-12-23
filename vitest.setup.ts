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
// Every one of Tower's own settings, so that a new one can't be forgotten here, and what
// Claude Code sets, which would decide which window a test is.
const AMBIENT = /^(TOWER_.*|CLAUDE_PID|CLAUDE_CODE_SESSION_ID)$/i;

for (const key of Object.keys(process.env)) if (AMBIENT.test(key)) delete process.env[key];
