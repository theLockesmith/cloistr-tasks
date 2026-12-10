// middleware/auth.js - Nostr authentication with JWT sessions
import { createHash, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import { sessionsEndedFromEnv } from '../lib/sessionsEnded.js';

dotenv.config();

// JWT secret — required from the environment; no fallback.
const KNOWN_DEV_SECRETS = [
  'cloistr-tasks-jwt-secret-change-in-production',
  'cloistr-dev-secret-change-in-production',
];
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start.');
  process.exit(1);
}
if (KNOWN_DEV_SECRETS.includes(JWT_SECRET)) {
  console.error(
    'FATAL: JWT_SECRET is set to a known placeholder (%s). Generate a real secret:\n  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64\'))"',
    JWT_SECRET,
  );
  process.exit(1);
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';

// How long after signing in a session can still be refreshed, in seconds. The
// same 30 days as the signer's own token. After that the user signs in again.
const MAX_SESSION_AGE = 30 * 24 * 60 * 60;
// Replicas' clocks may differ slightly; a sign-in time further ahead is invalid.
const CLOCK_SKEW = 5 * 60;

// Asks the signer whether a session has ended (account deleted, or signed out
// everywhere). Off unless both SIGNER_INTERNAL_* settings are set.
let sessionsEnded;
try {
  sessionsEnded = sessionsEndedFromEnv();
} catch (error) {
  console.error('FATAL: %s Refusing to start.', error.message);
  process.exit(1);
}

// When the user signed in, in unix seconds. Tokens issued before auth_time
// existed count from their issue time.
const signInTime = (claims) => (claims.auth_time === undefined ? claims.iat : claims.auth_time);

// Which session a token belongs to. Set at sign-in and kept by every refresh,
// so it names all of a session's tokens and no other session's. Tokens issued
// before sid existed get one from what a refresh has always kept the same.
const sessionId = (claims) => claims.sid
  || 'derived:' + createHash('sha256').update(`${claims.pubkey}:${signInTime(claims)}`).digest('hex');

// Where signed-out sessions are recorded. A function, because server.js creates
// its pool after this module loads (and tests swap it).
let getPool = () => { throw new Error('no session store'); };
const setSessionStore = (fn) => { getPool = fn; };

// Record that the user signed out of the session this token is for. An expired
// token will do: the session may have been refreshed since. Throws
// JsonWebTokenError if the token is not ours, anything else if not recorded.
async function endSession(token) {
  const claims = jwt.verify(token, JWT_SECRET, { ignoreExpiration: true });
  // The latest any token of this session could expire: refreshed at the last
  // moment allowed, then used for its whole lifetime.
  const { iat, exp } = jwt.decode(issueJWT(claims.pubkey).token);
  const keepFor = MAX_SESSION_AGE + CLOCK_SKEW + Math.max(exp - iat, (claims.exp - claims.iat) || 0);
  const pool = getPool();
  await pool.query('DELETE FROM ended_sessions WHERE expires_at < NOW()');
  await pool.query(
    `INSERT INTO ended_sessions (session_id, expires_at)
     VALUES ($1, NOW() + make_interval(secs => $2))
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId(claims), keepFor],
  );
}

// Is the session this (already verified) token is for over? 'live'; 'ended' when
// the user signed out of it or the signer ended it; 'unknown' when our own
// record cannot be read.
async function sessionState(token) {
  const claims = jwt.decode(token);
  try {
    const { rowCount } = await getPool().query('SELECT 1 FROM ended_sessions WHERE session_id = $1', [sessionId(claims)]);
    if (rowCount > 0) return 'ended';
  } catch (error) {
    console.error('Session lookup failed:', error.message);
    return 'unknown';
  }
  return (await sessionsEnded.ended(claims.pubkey, signInTime(claims))) ? 'ended' : 'live';
}

// No `action`: the token may well be good, so this is not a sign-out.
const sessionUnknown = (res) => res.status(503).json({ error: 'Cannot check your session right now. Try again later.' });

// True when the signer account behind this pubkey has been deleted.
const accountDeleted = (pubkey) => sessionsEnded.accountDeleted(pubkey);

// Verify JWT token and extract user info
function verifyJWT(token) {
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    return {
      id: decoded.pubkey, // Use pubkey as user ID
      pubkey: decoded.pubkey,
      username: decoded.username || null,
      email: decoded.email || null,
      firstName: decoded.firstName || null,
      lastName: decoded.lastName || null,
      roles: decoded.roles || []
    };
  } catch (error) {
    console.error('JWT verification failed:', error.message);
    return null;
  }
}

// Issue a new JWT for authenticated user. auth_time is when the user signed
// in and sid which session this is: new, unless a refresh passes on the originals.
function issueJWT(pubkey, additionalClaims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    pubkey,
    auth_time: now,
    sid: randomUUID(),
    ...additionalClaims,
    iat: now
  };

  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

  // Calculate expiration timestamp
  const decoded = jwt.decode(token);
  const expiresAt = new Date(decoded.exp * 1000).toISOString();

  return {
    token,
    expiresAt,
    expiresIn: decoded.exp - decoded.iat
  };
}

// Re-issue a valid JWT with a new expiry and the SAME sign-in time and session. Throws if
// the token itself is not valid. Otherwise returns one of:
//   { issued }            the new token
//   { refused: 'over' }   the sign-in is more than MAX_SESSION_AGE old, or the
//                         signer has ended the session: sign in again
//   { refused: 'unknown' } the signer could not be asked: not extended, but the
//                         current token stays valid until it expires
async function refreshJWT(token) {
  const claims = jwt.verify(token, JWT_SECRET);
  const signedInAt = signInTime(claims);
  const age = Math.floor(Date.now() / 1000) - signedInAt;
  if (!Number.isInteger(signedInAt) || age > MAX_SESSION_AGE || age < -CLOCK_SKEW) return { refused: 'over' };

  const ended = await sessionsEnded.endedForRefresh(claims.pubkey, signedInAt);
  if (ended === null) return { refused: 'unknown' };
  if (ended) return { refused: 'over' };

  return {
    issued: issueJWT(claims.pubkey, {
      username: claims.username || null,
      email: claims.email || null,
      auth_time: signedInAt,
      sid: sessionId(claims)
    })
  };
}

// Authentication middleware - validates JWT and sets req.user
const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

    if (!token) {
      return res.status(401).json({
        error: 'Access token required',
        action: 'login_required'
      });
    }

    // Verify JWT
    const user = verifyJWT(token);

    if (!user) {
      return res.status(403).json({
        error: 'Invalid or expired token',
        action: 'login_required'
      });
    }

    const state = await sessionState(token);
    if (state === 'unknown') return sessionUnknown(res);
    if (state === 'ended') {
      return res.status(401).json({
        error: 'This session has ended. Please sign in again.',
        action: 'login_required'
      });
    }

    // Add user to request object
    req.user = user;
    next();
  } catch (error) {
    console.error('Token verification failed:', error);
    return res.status(403).json({
      error: 'Token verification failed',
      details: error.message
    });
  }
};

// Optional authentication middleware - validates token if present but doesn't require it
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

    if (!token) {
      req.user = null;
      return next();
    }

    // Verify JWT
    const user = verifyJWT(token);
    const state = user && await sessionState(token);
    if (state === 'unknown') return sessionUnknown(res);
    // Null if verification failed or the session has ended
    req.user = state === 'live' ? user : null;

    next();
  } catch (error) {
    console.error('Optional auth error:', error);
    req.user = null;
    next();
  }
};

// Ownership middleware - ensures user owns the resource
// Note: This requires pool to be passed as parameter since we can't use dynamic import in middleware
const requireOwnership = (pool) => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      // Extract resource ID from request params
      const resourceId = req.params.listId || req.params.taskId || req.params.templateId;

      if (!resourceId) {
        return res.status(400).json({ error: 'Resource ID required' });
      }

      // Check ownership based on resource type
      let query;
      if (req.params.listId) {
        query = 'SELECT user_id FROM task_lists WHERE id = $1';
      } else if (req.params.taskId) {
        query = `
          SELECT tl.user_id FROM tasks t
          JOIN task_lists tl ON t.list_id = tl.id
          WHERE t.id = $1
        `;
      } else if (req.params.templateId) {
        query = `
          SELECT tl.user_id FROM task_templates tt
          JOIN task_lists tl ON tt.list_id = tl.id
          WHERE tt.id = $1
        `;
      }

      const result = await pool.query(query, [resourceId]);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Resource not found' });
      }

      if (result.rows[0].user_id !== req.user.id) {
        return res.status(403).json({ error: 'Access denied' });
      }

      next();
    } catch (error) {
      console.error('Ownership check error:', error);
      res.status(500).json({ error: 'Failed to verify ownership' });
    }
  };
};

export {
  authenticateToken,
  optionalAuth,
  requireOwnership,
  verifyJWT,
  issueJWT,
  refreshJWT,
  accountDeleted,
  endSession,
  setSessionStore,
  JWT_SECRET,
  JWT_EXPIRES_IN
};
