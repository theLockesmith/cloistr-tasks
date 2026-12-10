/**
 * Ends a Tasks session when its signer account is deleted or signed out
 * everywhere, and the private calendar feed when the account is deleted.
 *
 * Tasks tokens are self-contained, so nothing the signer does reaches them.
 * The signer answers one question instead: for this pubkey, sessions that
 * began before which moment have ended?
 *
 *   GET <SIGNER_INTERNAL_URL>/internal/v1/sessions-ended?pubkey=<hex>
 *   Authorization: Bearer <SIGNER_INTERNAL_API_SECRET>
 *   200 {"pubkey":"<hex>","ended_before":<unix seconds>|null,"account_deleted":<boolean>}
 *
 * null means nothing ended, or a pubkey the signer does not know (someone
 * signing in with their own key). An error never means "nothing ended".
 *
 * account_deleted is true only when this pubkey had a signer account that was
 * deleted and no current account holds the key. A signer that does not send it
 * yet changes nothing about what was last known.
 *
 * Both settings unset: the feature is off and no request is ever made.
 */

const CACHE_MS = 2 * 60 * 1000;
const TIMEOUT_MS = 2000;
// After a failed lookup, how long ordinary requests go without asking again.
// Otherwise every request would wait out the timeout while the signer is down.
const RETRY_AFTER_FAILURE_MS = 15 * 1000;

/** True when a session that began at signedInAt has been ended. */
function isEnded(endedBefore, signedInAt) {
  if (endedBefore === null) return false;
  // No usable sign-in time: it cannot be shown to be newer, so it has ended.
  return !Number.isInteger(signedInAt) || signedInAt < endedBefore;
}

/**
 * @returns {{ ended(pubkey, signedInAt): Promise<boolean>,
 *             endedForRefresh(pubkey, signedInAt): Promise<boolean|null>,
 *             accountDeleted(pubkey): Promise<boolean> }}
 */
export function createSessionsEnded({ url, secret, now = Date.now, log = console }) {
  const endpoint = `${url.replace(/\/+$/, '')}/internal/v1/sessions-ended`;
  const answers = new Map();  // pubkey -> { endedBefore, accountDeleted, askedAt }
  const failures = new Map(); // pubkey -> when the last lookup failed
  const pending = new Map();  // pubkey -> lookup shared by ordinary requests

  // Ask the signer. Resolves to ended_before (seconds or null), or undefined
  // when there is no valid answer. Never rejects.
  async function ask(pubkey) {
    const askedAt = now();
    const who = String(pubkey).slice(0, 8) + '...';
    try {
      const res = await fetch(`${endpoint}?pubkey=${encodeURIComponent(pubkey)}`, {
        headers: { Authorization: `Bearer ${secret}` },
        redirect: 'manual', // a redirect is not an answer, and must not carry the secret away
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 200) {
        const body = await res.json();
        const endedBefore = body?.ended_before;
        if (body?.pubkey === pubkey && (endedBefore === null || (Number.isInteger(endedBefore) && endedBefore >= 0))) {
          failures.delete(pubkey);
          // A slow early lookup must not replace the answer to a later one.
          const last = answers.get(pubkey);
          if (!(last?.askedAt > askedAt)) {
            const accountDeleted = typeof body.account_deleted === 'boolean'
              ? body.account_deleted
              : last?.accountDeleted ?? false;
            answers.set(pubkey, { endedBefore, accountDeleted, askedAt });
          }
          return endedBefore;
        }
        log.error(`Signer sessions-ended: unexpected 200 body for ${who}`);
      } else {
        await res.body?.cancel();
        // 400 and 401 are our mistake (bad pubkey, wrong secret), not an outage.
        const level = res.status === 400 || res.status === 401 ? 'error' : 'warn';
        log[level](`Signer sessions-ended: HTTP ${res.status} for ${who}`);
      }
    } catch (err) {
      log.warn(`Signer sessions-ended: no answer for ${who} (${err.cause?.code || err.name})`);
    }
    failures.set(pubkey, now());
    return undefined;
  }

  // The answer for ordinary requests: cached, falling back to the last one
  // however old. Undefined when there has never been one.
  async function lastAnswer(pubkey) {
    const known = answers.get(pubkey);
    const fresh = known && now() - known.askedAt < CACHE_MS;
    const failedAt = failures.get(pubkey);
    const backingOff = failedAt !== undefined && now() - failedAt < RETRY_AFTER_FAILURE_MS;
    if (!fresh && !backingOff) {
      if (!pending.has(pubkey)) {
        pending.set(pubkey, ask(pubkey).finally(() => pending.delete(pubkey)));
      }
      await pending.get(pubkey);
    }
    const answer = answers.get(pubkey);
    if (!answer) log.warn(`Signer sessions-ended: no answer yet for ${String(pubkey).slice(0, 8)}..., allowing the request`);
    return answer;
  }

  return {
    /** For ordinary requests. False when the signer has never answered. */
    async ended(pubkey, signedInAt) {
      const answer = await lastAnswer(pubkey);
      return answer ? isEnded(answer.endedBefore, signedInAt) : false;
    },

    /** For the calendar feed, which has no session. Signing out everywhere does not count. */
    async accountDeleted(pubkey) {
      return (await lastAnswer(pubkey))?.accountDeleted ?? false;
    },

    /** For a refresh: always asks. null means "could not ask, do not extend". */
    async endedForRefresh(pubkey, signedInAt) {
      const endedBefore = await ask(pubkey);
      return endedBefore === undefined ? null : isEnded(endedBefore, signedInAt);
    },
  };
}

const OFF = { ended: async () => false, endedForRefresh: async () => false, accountDeleted: async () => false };

/**
 * Build the check from the environment. Throws, naming the setting, when only
 * one is set or the URL is unusable: half a configuration would look on and
 * do nothing.
 */
export function sessionsEndedFromEnv(env = process.env, options = {}) {
  const url = env.SIGNER_INTERNAL_URL;
  const secret = env.SIGNER_INTERNAL_API_SECRET;
  if (!url && !secret) return OFF;
  if (!url) throw new Error('SIGNER_INTERNAL_API_SECRET is set but SIGNER_INTERNAL_URL is not. Set both, or neither.');
  if (!secret) throw new Error('SIGNER_INTERNAL_URL is set but SIGNER_INTERNAL_API_SECRET is not. Set both, or neither.');
  if (!/^https?:$/.test(URL.canParse(url) ? new URL(url).protocol : '')) {
    throw new Error('SIGNER_INTERNAL_URL must be an http or https URL.');
  }
  return createSessionsEnded({ url, secret, ...options });
}
