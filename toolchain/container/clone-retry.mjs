// When to try the clone again, and how long to wait first. Its own module so test/clone-retry.test.ts can check it
// against git's real messages without a container.
//
// Why (2026-12-15): two builds of one account that start within seconds of each other (two blogs released at the
// same minute) got "The requested URL returned error: 429" from GitHub on the second clone, and the build failed with
// clone_failed although nothing was wrong with the project. A short wait and a second try is what GitHub asks for.
//
// 2026-12-18 (owner, fix A): GitHub's own 429 says how long to wait (retry-after: 300 seen on 12-16), and 70 s was not
// enough when its first quick retry also failed. A 429 now gets 10 s, 20 s, then the 5 minutes GitHub asks for.
//
// The token: it is attached to this repository's git requests for 3 minutes from the first one
// (EGRESS_LIMITS.gitAuthWindowMs). Every GitHub 429 on that fetch moves the end to 6 minutes from then, never past
// 10 minutes from the first use (gitAuthRetryWindowMs, gitAuthMaxMs; src/container.ts), so the last try still has it.

/** git's messages for a refusal or a network failure that a later try can get past. Not 401/403/404: those stay. */
export const CLONE_RETRY_RE =
  /returned error: (429|50[0234])\b|Connection reset|Connection timed out|Operation timed out|Could not resolve host|Failed to connect|early EOF|RPC failed|unexpected disconnect|SSL_ERROR_SYSCALL|gnutls_handshake/i;

/** Waits before try 2, 3 and 4 after a network error or a 5xx. */
export const CLONE_RETRY_DELAYS_MS = [10_000, 20_000, 40_000];

/** Waits before try 2, 3 and 4 after GitHub's 429: the last one is the 5 minutes GitHub asks for. */
export const RATE_LIMIT_DELAYS_MS = [10_000, 20_000, 300_000];

/** True when git's output is GitHub refusing with 429 (rate limited). */
export function isRateLimited(output) {
  return /returned error: 429\b/.test(output);
}

/** The wait before the next try after `failedTries` failures, or null to give up. */
export function cloneRetryDelay(failedTries, output) {
  if (!CLONE_RETRY_RE.test(output)) return null;
  const delays = isRateLimited(output) ? RATE_LIMIT_DELAYS_MS : CLONE_RETRY_DELAYS_MS;
  return failedTries > delays.length ? null : delays[failedTries - 1];
}
