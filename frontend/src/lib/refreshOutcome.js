/**
 * Does this answer from POST /api/auth/refresh mean the session is over?
 *
 * Only a refusal of the session itself does: 401 (ended, or too old to renew)
 * and 403 (invalid or expired token). Anything else, such as the 503 sent while
 * the signer cannot be asked or a gateway's 502/504, says nothing about the
 * session. Signing out on those also cleared the shared Cloistr sign-in.
 */
export const refreshEndsSession = (status) => status === 401 || status === 403;
