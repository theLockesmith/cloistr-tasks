// backend/server.js - Task Manager Backend with Nostr Authentication
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import crypto from 'crypto';
import dotenv from 'dotenv';
import promClient from 'prom-client';
import webpush from 'web-push';

import { initializeDatabase, createPool, createAppPool } from './database/init.js';
import { emptyToNull, toIntOrNull, isDoneColumnName } from './utils.js';
import { authenticateToken, optionalAuth, issueJWT, refreshJWT, accountDeleted, endSession, setSessionStore } from './middleware/auth.js';
import { authenticateTokenOrNip98 } from './middleware/nip98.js';
import { listAccess, hasAccess, templateAccess, taskAccess, cardAccess } from './lib/access.js';
import { notifyBoardContributors } from './lib/notify.js';

// Import nostr-tools for signature verification
import { verifyEvent, getPublicKey } from 'nostr-tools/pure';
import { nip19 } from 'nostr-tools';

dotenv.config();

// ── Field-length validation ────────────────────────────────────────────────
// Generous caps for the TEXT columns (8192 clears any realistic NIP-44 sealed
// value).  Labels use 2000 to stay safely under the btree page limit on the
// UNIQUE(user_id, name) index.
// NIP-98 HTTP Auth. The only event kind /api/auth/verify will accept.
const AUTH_EVENT_KIND = 27235;

const FIELD_LIMITS = { name: 8192, title: 8192, label_name: 2000 };

function fieldTooLong(value, field, limit) {
  if (value != null && String(value).length > limit) {
    return {
      error: `${field} exceeds maximum length of ${limit} characters`,
      field,
      limit,
      actual: String(value).length,
    };
  }
  return null;
}

// ── Board activity log ──────────────────────────────────────────────────
// Called inline from route handlers, after the DB operation they're
// recording has already succeeded. Never throws: a logging failure must
// not fail the request that triggered it.
async function logActivity(listId, cardId, actorPubkey, action, detail) {
  try {
    await pool.query(`
      INSERT INTO board_activity (list_id, card_id, actor_pubkey, action, detail)
      VALUES ($1, $2, $3, $4, $5)
    `, [listId, cardId, actorPubkey, action, detail ?? null]);
  } catch (error) {
    console.error('Error logging board activity:', error);
  }
}

// recurring_deadline stores a time-of-day (HH:MM, 24h) that a recurring task
// template should be completed by each day. Empty/undefined/null is valid
// (no deadline); anything else must match the strict HH:MM shape.
const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function invalidDeadline(value) {
  if (value === undefined || value === null || value === '') return false;
  return !TIME_HHMM_RE.test(value);
}
// ── Web Push (VAPID) ────────────────────────────────────────────────────
// Optional: if the keys aren't set, the /api/push/* endpoints stay
// registered (so the frontend doesn't need to feature-detect) but sends
// are silently skipped — see lib/notify.js. Generate a pair with
// `node scripts/generate-vapid-keys.js`.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:notifications@cloistr.xyz';
const pushConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushConfigured) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('⚠️  VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY not set — push notifications disabled');
}

const app = express();
const port = process.env.PORT || 3000;

// Global database pool
let pool;
setSessionStore(() => pool);

// Prometheus metrics setup
const register = new promClient.Registry();
register.setDefaultLabels({ app: 'cloistr-tasks-backend' });
promClient.collectDefaultMetrics({ register });

// Custom metrics
const httpRequestDuration = new promClient.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5]
});
register.registerMetric(httpRequestDuration);

const httpRequestsTotal = new promClient.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code']
});
register.registerMetric(httpRequestsTotal);

const activeConnections = new promClient.Gauge({
  name: 'http_active_connections',
  help: 'Number of active HTTP connections'
});
register.registerMetric(activeConnections);

const dbQueryDuration = new promClient.Histogram({
  name: 'db_query_duration_seconds',
  help: 'Duration of database queries in seconds',
  labelNames: ['operation'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1]
});
register.registerMetric(dbQueryDuration);

// Middleware to track metrics
const metricsMiddleware = (req, res, next) => {
  // Skip metrics endpoint itself
  if (req.path === '/metrics') {
    return next();
  }

  activeConnections.inc();
  const start = process.hrtime.bigint();

  res.on('finish', () => {
    activeConnections.dec();
    const duration = Number(process.hrtime.bigint() - start) / 1e9;
    const route = req.route?.path || req.path;
    const labels = {
      method: req.method,
      route: route,
      status_code: res.statusCode
    };
    httpRequestDuration.observe(labels, duration);
    httpRequestsTotal.inc(labels);
  });

  next();
};

// Middleware
app.use(helmet());
app.use(cors());
app.use(morgan('combined'));
app.use(express.json());
app.use(metricsMiddleware);

// User sync/creation function for Nostr users
async function syncUser(userInfo) {
  try {
    const pubkey = userInfo.pubkey || userInfo.id;
    console.log('Syncing Nostr user:', pubkey);

    // Upsert user using pubkey as primary identifier
    await pool.query(`
      INSERT INTO users (id, pubkey, email, username, first_name, last_name, last_login)
      VALUES ($1, $1, $2, $3, $4, $5, NOW())
      ON CONFLICT (id) DO UPDATE SET
        pubkey = COALESCE(EXCLUDED.pubkey, users.pubkey),
        email = COALESCE(EXCLUDED.email, users.email),
        username = COALESCE(EXCLUDED.username, users.username),
        first_name = COALESCE(EXCLUDED.first_name, users.first_name),
        last_name = COALESCE(EXCLUDED.last_name, users.last_name),
        last_login = NOW(),
        updated_at = NOW()
    `, [pubkey, userInfo.email || null, userInfo.username || null, userInfo.firstName || null, userInfo.lastName || null]);

    // Create default user settings if they don't exist
    await pool.query(`
      INSERT INTO user_settings (user_id)
      VALUES ($1)
      ON CONFLICT (user_id) DO NOTHING
    `, [pubkey]);

    return true;
  } catch (error) {
    console.error('Error syncing user:', error);
    return false;
  }
}

// Format pubkey as npub for display
function formatPubkeyAsNpub(pubkey) {
  try {
    return nip19.npubEncode(pubkey);
  } catch (error) {
    return pubkey.substring(0, 8) + '...' + pubkey.substring(pubkey.length - 4);
  }
}

// Initialize database and start server
async function startServer() {
  try {
    console.log('🚀 Starting Task Manager API...');
    
    // Initialize database
    await initializeDatabase();
    
    // Create database connection pool
    pool = createAppPool();
    
    console.log('✅ Database connection established');
    
    // Start the server
    app.listen(port, () => {
      console.log(`🎉 Task Manager API running on port ${port}`);
      console.log(`📊 Health check: http://localhost:${port}/health`);
      console.log(`🔐 Auth: Nostr (NIP-07/NIP-46)`);
    });
    
  } catch (error) {
    console.error('💥 Failed to start server:', error);
    process.exit(1);
  }
}

// Prometheus metrics endpoint
app.get('/metrics', async (req, res) => {
  try {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (error) {
    res.status(500).end(error.message);
  }
});

// Health check endpoint
app.get('/health', async (req, res) => {
  try {
    // Test database connection
    await pool.query('SELECT 1');
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      database: 'connected',
      auth: 'nostr'
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      database: 'disconnected',
      error: error.message
    });
  }
});

// Nostr auth configuration endpoint (for frontend)
app.get('/api/auth/config', (req, res) => {
  res.json({
    auth_type: 'nostr',
    supported_nips: ['NIP-07', 'NIP-46'],
    challenge_endpoint: '/api/auth/challenge',
    verify_endpoint: '/api/auth/verify'
  });
});

// Generate authentication challenge
app.get('/api/auth/challenge', async (req, res) => {
  try {
    // Generate random challenge
    const challenge = crypto.randomBytes(32).toString('hex');
    const nonce = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    // Store challenge in database. The expiry is computed by Postgres: the
    // column is TIMESTAMP without time zone and is compared against NOW(), so
    // a JS Date (sent in the Node process's local zone) would be off by the
    // UTC offset on any server not running UTC.
    await pool.query(`
      INSERT INTO auth_challenges (challenge, nonce, expires_at)
      VALUES ($1, $2, NOW() + INTERVAL '5 minutes')
    `, [challenge, nonce]);

    // Clean up old challenges
    await pool.query(`
      DELETE FROM auth_challenges
      WHERE expires_at < NOW() OR (used = true AND used_at < NOW() - INTERVAL '1 hour')
    `);

    res.json({
      challenge,
      nonce,
      expires_at: expiresAt.toISOString()
    });
  } catch (error) {
    console.error('Error generating challenge:', error);
    res.status(500).json({ error: 'Failed to generate challenge' });
  }
});

// Verify signed Nostr event and issue JWT
app.post('/api/auth/verify', async (req, res) => {
  try {
    const { signedEvent } = req.body;

    if (!signedEvent) {
      return res.status(400).json({ error: 'Signed event required' });
    }

    // Validate event structure
    // NIP-98 HTTP Auth is kind 27235, and until now nothing checked it.
    //
    // verifyEvent() below folds `kind` into the hash it verifies, so the kind
    // cannot be forged after signing -- but ANY numeric kind passes, because
    // nothing ever compared it to a value. A signature over a kind-1 note, a
    // kind-0 profile or a kind-4 DM carrying the right challenge in its content
    // would have logged that key in.
    //
    // That matters because those events exist to be published. A note is
    // public by design, so an attacker who can get a target to publish chosen
    // content anywhere, or who finds an old event whose content happens to
    // parse as the right challenge JSON, is holding a credential rather than a
    // post. Pinning the kind keeps a login event a thing signed only for
    // logging in.
    //
    // Nothing legitimate is refused: the web client and the fleet bridge both
    // build kind 27235 and only kind 27235.
    if (signedEvent.kind !== AUTH_EVENT_KIND) {
      return res.status(400).json({
        error: `Auth event must be kind ${AUTH_EVENT_KIND} (NIP-98 HTTP Auth)`,
      });
    }

    if (!signedEvent.pubkey || !signedEvent.sig || !signedEvent.content) {
      return res.status(400).json({ error: 'Invalid event structure' });
    }

    // Verify Nostr signature
    const isValidSignature = verifyEvent(signedEvent);
    if (!isValidSignature) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    // Parse challenge from event content
    let challengeData;
    try {
      challengeData = JSON.parse(signedEvent.content);
    } catch (e) {
      return res.status(400).json({ error: 'Invalid challenge format' });
    }

    const { challenge, nonce } = challengeData;

    if (!challenge || !nonce) {
      return res.status(400).json({ error: 'Missing challenge or nonce' });
    }

    // Verify challenge exists and is valid
    const challengeResult = await pool.query(`
      SELECT * FROM auth_challenges
      WHERE challenge = $1 AND nonce = $2 AND used = false AND expires_at > NOW()
    `, [challenge, nonce]);

    if (challengeResult.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid or expired challenge' });
    }

    // Mark challenge as used
    await pool.query(`
      UPDATE auth_challenges
      SET used = true, used_by = $1, used_at = NOW()
      WHERE challenge = $2
    `, [signedEvent.pubkey, challenge]);

    // Create or update user
    const userInfo = {
      pubkey: signedEvent.pubkey,
      id: signedEvent.pubkey
    };

    const synced = await syncUser(userInfo);
    if (!synced) {
      return res.status(500).json({ error: 'Failed to sync user data' });
    }

    // Issue JWT
    const { token, expiresAt, expiresIn } = issueJWT(signedEvent.pubkey);

    console.log('Nostr auth successful for pubkey:', signedEvent.pubkey.substring(0, 8) + '...');

    res.json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: expiresIn,
      expires_at: expiresAt,
      user: {
        id: signedEvent.pubkey,
        pubkey: signedEvent.pubkey,
        npub: formatPubkeyAsNpub(signedEvent.pubkey)
      },
      message: 'Authentication successful'
    });

  } catch (error) {
    console.error('Nostr auth verification error:', error);
    res.status(500).json({
      error: 'Internal server error during verification',
      details: error.message
    });
  }
});

// Token refresh endpoint (re-issue JWT), up to 30 days after signing in
app.post('/api/auth/refresh', authenticateToken, async (req, res) => {
  try {
    // The middleware has already validated this token.
    const { issued, refused } = await refreshJWT(req.headers['authorization'].split(' ')[1]);
    if (refused === 'unknown') {
      // No `action`: the current token is still good, so this is not a sign-out.
      return res.status(503).json({ error: 'Cannot refresh right now. Try again later.' });
    }
    if (refused) {
      return res.status(401).json({
        error: 'This session can no longer be refreshed. Please sign in again.',
        action: 'login_required'
      });
    }
    const { token, expiresAt, expiresIn } = issued;

    res.json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: expiresIn,
      expires_at: expiresAt,
      message: 'Token refreshed successfully'
    });
  } catch (error) {
    console.error('Token refresh error:', error);
    res.status(500).json({
      error: 'Internal server error during token refresh',
      details: error.message
    });
  }
});

// Sign out: ends this session, whichever of its tokens is sent. The user's other
// sessions carry on.
app.post('/api/auth/logout', async (req, res) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access token required' });
  try {
    await endSession(token);
    res.status(204).send();
  } catch (error) {
    if (error.name === 'JsonWebTokenError') return res.status(403).json({ error: 'Invalid token' });
    console.error('Sign-out not recorded:', error.message);
    res.status(503).json({ error: 'Cannot sign out on the server right now. Try again later.' });
  }
});

// Token info endpoint
app.get('/api/auth/token-info', authenticateToken, async (req, res) => {
  try {
    res.json({
      user: {
        ...req.user,
        npub: formatPubkeyAsNpub(req.user.pubkey)
      },
      token_valid: true,
      server_time: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get token info' });
  }
});

// Get current user profile and settings
app.get('/api/user/profile', authenticateToken, async (req, res) => {
  try {
    await syncUser(req.user);

    const result = await pool.query(`
      SELECT u.*, us.* FROM users u
      LEFT JOIN user_settings us ON u.id = us.user_id
      WHERE u.id = $1
    `, [req.user.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// Update user settings
app.put('/api/user/settings', authenticateToken, async (req, res) => {
  try {
    await syncUser(req.user);
    
    const {
      reset_enabled,
      reset_time,
      reset_timezone,
      reset_days,
      custom_reset_days,
      auto_create_tasks,
      theme,
      notification_email,
      notification_browser
    } = req.body;

    const result = await pool.query(`
      UPDATE user_settings SET
        reset_enabled = COALESCE($2, reset_enabled),
        reset_time = COALESCE($3, reset_time),
        reset_timezone = COALESCE($4, reset_timezone),
        reset_days = COALESCE($5, reset_days),
        custom_reset_days = COALESCE($6, custom_reset_days),
        auto_create_tasks = COALESCE($7, auto_create_tasks),
        theme = COALESCE($8, theme),
        notification_email = COALESCE($9, notification_email),
        notification_browser = COALESCE($10, notification_browser),
        updated_at = NOW()
      WHERE user_id = $1
      RETURNING *
    `, [
      req.user.id, reset_enabled, reset_time, reset_timezone, reset_days,
      custom_reset_days, auto_create_tasks, theme, notification_email, notification_browser
    ]);

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating user settings:', error);
    res.status(500).json({ error: 'Failed to update user settings' });
  }
});

// ── Web Push subscriptions ─────────────────────────────────────────────

// No auth: the service worker needs the public key to build a push
// subscription BEFORE the user has logged in (subscribing can happen from
// the settings screen right after a fresh login, but the key itself is
// not secret — it's meant to be public).
app.get('/api/push/vapid-key', (req, res) => {
  if (!pushConfigured) return res.status(404).json({ error: 'Push notifications are not configured' });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Save (or update) a browser's push subscription for the current user.
// Upserts on endpoint: re-subscribing the same browser replaces its keys
// rather than creating a duplicate row.
app.post('/api/push/subscribe', authenticateToken, async (req, res) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
      return res.status(400).json({ error: 'endpoint and keys.p256dh/keys.auth are required' });
    }

    await pool.query(`
      INSERT INTO push_subscriptions (user_pubkey, endpoint, p256dh, auth)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (endpoint) DO UPDATE SET
        user_pubkey = EXCLUDED.user_pubkey,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth
    `, [req.user.id, endpoint, keys.p256dh, keys.auth]);

    res.status(201).json({ success: true });
  } catch (error) {
    console.error('Error saving push subscription:', error);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

// Remove a browser's push subscription. Scoped to the caller's own pubkey
// so one user cannot delete another's subscription even if they somehow
// learned its endpoint.
app.delete('/api/push/subscribe', authenticateToken, async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required' });

    await pool.query(
      'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_pubkey = $2',
      [endpoint, req.user.id],
    );

    res.status(204).send();
  } catch (error) {
    console.error('Error removing push subscription:', error);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

// Get all task lists (owned + shared with this user)
app.get('/api/lists', authenticateToken, async (req, res) => {
  try {
    await syncUser(req.user);

    const result = await pool.query(`
      SELECT l.*,
             COUNT(t.id) as total_tasks,
             COUNT(CASE WHEN t.completed_at IS NOT NULL THEN 1 END) as completed_tasks,
             CASE WHEN l.user_id = $1 THEN 'owner'
                  ELSE tls.permission
             END AS access
      FROM task_lists l
      LEFT JOIN task_list_shares tls ON tls.list_id = l.id AND tls.pubkey = $1
      LEFT JOIN tasks t ON l.id = t.list_id AND DATE(t.reset_date) = CURRENT_DATE
      WHERE (l.user_id = $1 OR tls.pubkey IS NOT NULL) AND l.active = true
      GROUP BY l.id, tls.permission
      ORDER BY l.sort_order, l.name
    `, [req.user.id]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching lists:', error);
    res.status(500).json({ error: 'Failed to fetch lists' });
  }
});

// Get tasks for a specific list (any access level)
app.get('/api/lists/:listId/tasks', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const today = new Date().toISOString().split('T')[0];

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }

    const result = await pool.query(`
      SELECT t.*,
             tt.name          AS template_name,
             tt.description   AS template_description,
             tt.time_slot,
             tt.estimated_minutes,
             tt.priority,
             tt.due_date,
             tt.recurring_deadline,
             tt.parent_template_id,
             tt.reminder_offset_minutes,
             COALESCE(
               (SELECT json_agg(json_build_object('id', l.id, 'name', l.name, 'color', l.color))
                FROM task_template_labels ttl
                JOIN labels l ON l.id = ttl.label_id
                WHERE ttl.template_id = tt.id),
               '[]'::json
             ) AS labels,
             (SELECT COUNT(*) FROM task_templates sub
              WHERE sub.parent_template_id = tt.id AND sub.active = true) AS subtask_count
      FROM tasks t
      JOIN task_templates tt ON t.template_id = tt.id
      WHERE t.list_id = $1 AND DATE(t.reset_date) = $2
        AND tt.parent_template_id IS NULL
      ORDER BY
        CASE tt.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 2 END,
        tt.sort_order,
        tt.name
    `, [listId, today]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching tasks:', error);
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

// Toggle task completion (requires write access)
app.post('/api/tasks/:taskId/toggle', authenticateToken, async (req, res) => {
  try {
    const { taskId } = req.params;

    const { access } = await taskAccess(pool, taskId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (!hasAccess(access, 'write')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const result = await pool.query(`
      UPDATE tasks
      SET completed_at = CASE
        WHEN completed_at IS NULL THEN NOW()
        ELSE NULL
      END,
      updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [taskId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error toggling task:', error);
    res.status(500).json({ error: 'Failed to toggle task' });
  }
});

// emptyToNull and toIntOrNull imported from ./utils.js

// Create new task list (user-specific)
app.post('/api/lists', authenticateToken, async (req, res) => {
  try {
    await syncUser(req.user);

    const {
      name, description, icon, color,
      list_type, reset_enabled, reset_time, reset_days, custom_reset_days,
    } = req.body;

    const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
    if (nameErr) return res.status(400).json(nameErr);

    // First, get the next sort order for this user
    const sortResult = await pool.query(`
      SELECT COALESCE(MAX(sort_order), 0) + 1 as next_sort_order
      FROM task_lists
      WHERE user_id = $1
    `, [req.user.id]);

    const nextSortOrder = sortResult.rows[0].next_sort_order;

    // Then insert the new list, persisting all recurrence configuration.
    const result = await pool.query(`
      INSERT INTO task_lists (
        name, description, icon, color, user_id, sort_order,
        list_type, reset_enabled, reset_time, reset_days, custom_reset_days
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      name,
      description,
      icon || '📋',
      color || '#3b82f6',
      req.user.id,
      nextSortOrder,
      list_type || 'recurring',
      reset_enabled !== false,
      emptyToNull(reset_time) || '06:00',
      reset_days || 'daily',
      Array.isArray(custom_reset_days) ? custom_reset_days : [],
    ]);

    const newList = { ...result.rows[0], access: 'owner' };

    // When creating a board, seed default columns so a write grantee (the
    // fleet bridge) can place cards immediately without needing owner-level
    // column creation.  The owner can rename/reorder/delete these later.
    if ((list_type || 'recurring') === 'board') {
      const defaultColumns = ['To Do', 'In Progress', 'Done'];
      for (let i = 0; i < defaultColumns.length; i++) {
        await pool.query(
          'INSERT INTO board_columns (list_id, name, sort_order, is_done) VALUES ($1, $2, $3, $4)',
          [newList.id, defaultColumns[i], i + 1, isDoneColumnName(defaultColumns[i])],
        );
      }
    }

    res.status(201).json(newList);
  } catch (error) {
    console.error('Error creating list:', error);
    res.status(500).json({ error: 'Failed to create list' });
  }
});

// Update a task list - name, appearance and recurrence settings (owner only).
app.put('/api/lists/:listId', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const {
      name, description, icon, color, sortOrder, visibility,
      list_type, reset_enabled, reset_time, reset_days, custom_reset_days,
    } = req.body;

    if (name !== undefined) {
      const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
      if (nameErr) return res.status(400).json(nameErr);
    }

    if (visibility !== undefined && !['private', 'public'].includes(visibility)) {
      return res.status(400).json({ error: 'visibility must be "private" or "public"' });
    }

    if (visibility === 'public') {
      const typeCheck = await pool.query('SELECT list_type FROM task_lists WHERE id = $1', [listId]);
      if (typeCheck.rows[0]?.list_type !== 'board') {
        return res.status(400).json({ error: 'Only boards can be made public' });
      }
    }

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'admin')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Visibility changes (public/private) are owner-only.
    if (visibility !== undefined && access !== 'owner') {
      return res.status(403).json({ error: 'Only the owner can change board visibility' });
    }

    // COALESCE keeps existing values for fields the caller did not supply.
    // Access was already verified above via listAccess(); the WHERE keys on
    // id alone so admins (who are not user_id) can update the row.
    const result = await pool.query(`
      UPDATE task_lists
      SET name               = COALESCE($1, name),
          description        = COALESCE($2, description),
          icon               = COALESCE($3, icon),
          color              = COALESCE($4, color),
          sort_order         = COALESCE($5, sort_order),
          list_type          = COALESCE($6, list_type),
          reset_enabled      = COALESCE($7, reset_enabled),
          reset_time         = COALESCE($8, reset_time),
          reset_days         = COALESCE($9, reset_days),
          custom_reset_days  = COALESCE($10, custom_reset_days),
          visibility         = COALESCE($12, visibility)
      WHERE id = $11
      RETURNING *
    `, [
      name === undefined || name === '' ? null : String(name).trim(),
      emptyToNull(description),
      emptyToNull(icon),
      emptyToNull(color),
      toIntOrNull(sortOrder),
      emptyToNull(list_type),
      reset_enabled === undefined ? null : Boolean(reset_enabled),
      emptyToNull(reset_time),
      emptyToNull(reset_days),
      Array.isArray(custom_reset_days) ? custom_reset_days : (custom_reset_days === undefined ? null : []),
      listId,
      emptyToNull(visibility),
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'List not found' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating task list:', error);
    res.status(500).json({ error: 'Failed to update task list' });
  }
});

// Delete a task list along with all its templates and task instances (owner only).
app.delete('/api/lists/:listId', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'owner')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Delete in dependency order inside a transaction so a failure cannot
    // leave orphaned rows.  Shares are CASCADE-deleted by the FK.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM tasks WHERE list_id = $1', [listId]);
      await client.query('DELETE FROM task_templates WHERE list_id = $1', [listId]);
      await client.query('DELETE FROM task_lists WHERE id = $1', [listId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.status(204).send();
  } catch (error) {
    console.error('Error deleting task list:', error);
    res.status(500).json({ error: 'Failed to delete task list' });
  }
});

app.post('/api/lists/:listId/templates', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const {
      name, description, timeSlot, estimatedMinutes, priority, dueDate,
      recurringDeadline, parentTemplateId, reminderOffsetMinutes, labelIds,
    } = req.body;

    // Validate before touching the database. Cheaper, and an invalid request
    // should not cost a query.
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Task name is required' });
    }
    const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
    if (nameErr) return res.status(400).json(nameErr);

    if (invalidDeadline(recurringDeadline)) {
      return res.status(400).json({ error: 'recurringDeadline must be a 24-hour time in HH:MM format' });
    }

    // Access check: creating templates requires write access.
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'write')) {
      return res.status(403).json({ error: 'Access denied' });
    }
    // list_type is needed below for completion-list logic.
    const listTypeResult = await pool.query(
      'SELECT list_type FROM task_lists WHERE id = $1',
      [listId]
    );
    const listType = listTypeResult.rows[0]?.list_type || 'recurring';

    // Validate parent template (if provided): it must belong to the same list
    // and must itself be a top-level template (no two-level nesting).
    if (parentTemplateId) {
      const parentCheck = await pool.query(
        'SELECT id, parent_template_id FROM task_templates WHERE id = $1 AND list_id = $2',
        [parentTemplateId, listId]
      );
      if (parentCheck.rows.length === 0) {
        return res.status(400).json({ error: 'Parent task not found in this list' });
      }
      if (parentCheck.rows[0].parent_template_id !== null) {
        return res.status(400).json({ error: 'Cannot nest a sub-task under another sub-task' });
      }
    }

    // Create the template
    const templateResult = await pool.query(`
      INSERT INTO task_templates (
        list_id, name, description, time_slot, estimated_minutes,
        priority, due_date, recurring_deadline, parent_template_id,
        reminder_offset_minutes, sort_order
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (
        SELECT COALESCE(MAX(sort_order), 0) + 1
        FROM task_templates
        WHERE list_id = $1
      ))
      RETURNING *
    `, [
      listId,
      String(name).trim(),
      emptyToNull(description),
      emptyToNull(timeSlot),
      toIntOrNull(estimatedMinutes),
      priority || 'medium',
      emptyToNull(dueDate),
      emptyToNull(recurringDeadline),
      toIntOrNull(parentTemplateId),
      toIntOrNull(reminderOffsetMinutes),
    ]);

    const newTemplate = templateResult.rows[0];

    // For completion lists: only create today's task instance if the template
    // has not already been completed on any previous day.
    // For recurring lists: always create the instance (ON CONFLICT DO NOTHING
    // handles duplicate-day safety).
    const shouldCreate = listType !== 'completion' || !(await pool.query(
      `SELECT 1 FROM tasks WHERE template_id = $1 AND completed_at IS NOT NULL AND DATE(reset_date) < CURRENT_DATE LIMIT 1`,
      [newTemplate.id]
    )).rows.length;

    if (shouldCreate) {
      await pool.query(`
        INSERT INTO tasks (template_id, list_id, reset_date, created_at)
        VALUES ($1, $2, CURRENT_DATE, NOW())
        ON CONFLICT (template_id, reset_date) DO NOTHING
      `, [newTemplate.id, listId]);
    }

    // Attach labels if provided (ignore unknown label IDs silently).
    if (Array.isArray(labelIds) && labelIds.length > 0) {
      const validLabelIds = labelIds.map(toIntOrNull).filter(Boolean);
      if (validLabelIds.length > 0) {
        const labelPlaceholders = validLabelIds.map((_, i) => `($1, $${i + 2})`).join(', ');
        await pool.query(
          `INSERT INTO task_template_labels (template_id, label_id)
           VALUES ${labelPlaceholders}
           ON CONFLICT DO NOTHING`,
          [newTemplate.id, ...validLabelIds]
        );
      }
    }

    console.log(`Created template ${newTemplate.id}, task instance created=${shouldCreate}`);

    res.status(201).json(newTemplate);
  } catch (error) {
    console.error('Error creating task template:', error);
    res.status(500).json({ error: 'Failed to create task template' });
  }
});

// Update task template (requires write access)
app.put('/api/templates/:templateId', authenticateToken, async (req, res) => {
  try {
    const { templateId } = req.params;
    const {
      name, description, timeSlot, estimatedMinutes, priority, dueDate,
      recurringDeadline, sort_order, reminderOffsetMinutes, labelIds,
    } = req.body;

    if (name !== undefined) {
      const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
      if (nameErr) return res.status(400).json(nameErr);
    }

    if (recurringDeadline !== undefined && invalidDeadline(recurringDeadline)) {
      return res.status(400).json({ error: 'recurringDeadline must be a 24-hour time in HH:MM format' });
    }

    const { access } = await templateAccess(pool, templateId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Template not found' });
    }
    if (!hasAccess(access, 'write')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Build dynamic update query based on provided fields
    const updates = [];
    const values = [];
    let paramIndex = 1;

    if (name !== undefined) { updates.push(`name = $${paramIndex++}`); values.push(name); }
    if (description !== undefined) { updates.push(`description = $${paramIndex++}`); values.push(description); }
    // Blank form fields arrive as "": store NULL, as the create route does.
    if (timeSlot !== undefined) { updates.push(`time_slot = $${paramIndex++}`); values.push(emptyToNull(timeSlot)); }
    if (estimatedMinutes !== undefined) {
      updates.push(`estimated_minutes = $${paramIndex++}`);
      values.push(toIntOrNull(estimatedMinutes));
    }
    if (priority !== undefined) { updates.push(`priority = $${paramIndex++}`); values.push(priority); }
    if (dueDate !== undefined) { updates.push(`due_date = $${paramIndex++}`); values.push(dueDate || null); }
    if (recurringDeadline !== undefined) {
      updates.push(`recurring_deadline = $${paramIndex++}`);
      values.push(recurringDeadline || null);
    }
    if (sort_order !== undefined) { updates.push(`sort_order = $${paramIndex++}`); values.push(sort_order); }
    if (reminderOffsetMinutes !== undefined) {
      updates.push(`reminder_offset_minutes = $${paramIndex++}`);
      values.push(toIntOrNull(reminderOffsetMinutes));
    }

    updates.push('updated_at = NOW()');
    values.push(templateId);

    const result = await pool.query(`
      UPDATE task_templates
      SET ${updates.join(', ')}
      WHERE id = $${paramIndex++}
      RETURNING *
    `, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Template not found' });
    }

    // Sync labels if provided: replace the full set atomically.
    if (Array.isArray(labelIds)) {
      await pool.query('DELETE FROM task_template_labels WHERE template_id = $1', [templateId]);
      const validLabelIds = labelIds.map(toIntOrNull).filter(Boolean);
      if (validLabelIds.length > 0) {
        const labelPlaceholders = validLabelIds.map((_, i) => `($1, $${i + 2})`).join(', ');
        await pool.query(
          `INSERT INTO task_template_labels (template_id, label_id)
           VALUES ${labelPlaceholders}
           ON CONFLICT DO NOTHING`,
          [templateId, ...validLabelIds]
        );
      }
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating template:', error);
    res.status(500).json({ error: 'Failed to update template' });
  }
});

// Delete task template (requires write access)
app.delete('/api/templates/:templateId', authenticateToken, async (req, res) => {
  try {
    const { templateId } = req.params;

    const { access } = await templateAccess(pool, templateId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Template not found' });
    }
    if (!hasAccess(access, 'write')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const result = await pool.query(
      'DELETE FROM task_templates WHERE id = $1 RETURNING id',
      [templateId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Template not found' });
    }
    
    res.json({ message: 'Template deleted successfully' });
  } catch (error) {
    console.error('Error deleting template:', error);
    res.status(500).json({ error: 'Failed to delete template' });
  }
});

// Reorder task templates within a list (requires write access).
// Accepts { templateIds: [id1, id2, ...] } in the desired order and assigns
// sort_order = 1..N accordingly. Every id must already belong to this list,
// or the whole request is rejected (no partial reorder).
app.put('/api/lists/:listId/templates/reorder', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const { templateIds } = req.body;

    if (!Array.isArray(templateIds) || templateIds.length === 0) {
      return res.status(400).json({ error: 'templateIds must be a non-empty array' });
    }

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'write')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const ids = templateIds.map(toIntOrNull);
    if (ids.some((id) => id === null) || new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: 'templateIds must be an array of unique, valid template IDs' });
    }

    // Verify every id belongs to this list before mutating anything.
    const existing = await pool.query(
      'SELECT id FROM task_templates WHERE list_id = $1 AND id = ANY($2::int[])',
      [listId, ids]
    );
    const existingIds = new Set(existing.rows.map((r) => r.id));
    if (existingIds.size !== ids.length) {
      return res.status(400).json({ error: 'One or more template IDs do not belong to this list' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < ids.length; i++) {
        await client.query(
          'UPDATE task_templates SET sort_order = $1, updated_at = NOW() WHERE id = $2 AND list_id = $3',
          [i + 1, ids[i], listId]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const result = await pool.query(
      'SELECT * FROM task_templates WHERE list_id = $1 ORDER BY sort_order',
      [listId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error reordering templates:', error);
    res.status(500).json({ error: 'Failed to reorder templates' });
  }
});

// Manual reset for user
app.post('/api/user/reset', authenticateToken, async (req, res) => {
  try {
    await syncUser(req.user);
    
    const result = await pool.query('SELECT create_user_tasks_for_today($1) as tasks_created', [req.user.id]);
    
    res.json({ 
      message: 'Manual reset completed', 
      tasksCreated: result.rows[0].tasks_created,
      date: new Date().toISOString().split('T')[0]
    });
  } catch (error) {
    console.error('Error during manual reset:', error);
    res.status(500).json({ error: 'Failed to complete manual reset' });
  }
});

// Admin-only: Global daily reset
app.post('/api/admin/reset-daily', authenticateToken, async (req, res) => {
  try {
    // Check if user is admin
    if (!req.user.roles.includes('admin') && !req.user.roles.includes('task-manager-admin')) {
      return res.status(403).json({ error: 'Admin privileges required' });
    }

    const result = await pool.query(`
      SELECT user_id, create_user_tasks_for_today(user_id) as tasks_created
      FROM users 
      WHERE id IN (
        SELECT user_id FROM user_settings WHERE reset_enabled = true
      )
    `);
    
    const totalTasks = result.rows.reduce((sum, row) => sum + parseInt(row.tasks_created), 0);
    
    res.json({ 
      message: 'Global daily reset completed', 
      usersProcessed: result.rows.length,
      totalTasksCreated: totalTasks,
      date: new Date().toISOString().split('T')[0]
    });
  } catch (error) {
    console.error('Error during global daily reset:', error);
    res.status(500).json({ error: 'Failed to complete global daily reset' });
  }
});

// Get user analytics (owned lists only — shared lists are excluded).
app.get('/api/user/analytics', authenticateToken, async (req, res) => {
  try {
    const { days = 30 } = req.query;
    const daysInt = parseInt(days, 10);
    if (!Number.isFinite(daysInt) || daysInt < 1) {
      return res.status(400).json({ error: 'days must be a positive integer' });
    }

    const result = await pool.query(`
      SELECT
        DATE(t.reset_date) as date,
        tl.name as list_name,
        tl.icon,
        COUNT(t.id) as total_tasks,
        COUNT(t.completed_at) as completed_tasks,
        ROUND(COUNT(t.completed_at) * 100.0 / COUNT(t.id), 1) as completion_percentage
      FROM tasks t
      JOIN task_lists tl ON t.list_id = tl.id
      WHERE tl.user_id = $1
      AND t.reset_date >= CURRENT_DATE - ($2 * INTERVAL '1 day')
      GROUP BY DATE(t.reset_date), tl.id, tl.name, tl.icon
      ORDER BY date DESC, tl.sort_order
    `, [req.user.id, daysInt]);
    
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching user analytics:', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
});

// Get reset history for user
app.get('/api/user/reset-history', authenticateToken, async (req, res) => {
  try {
    const { limit = 50 } = req.query;
    
    const result = await pool.query(`
      SELECT rh.*, tl.name as list_name, tl.icon
      FROM reset_history rh
      LEFT JOIN task_lists tl ON rh.list_id = tl.id
      WHERE rh.user_id = $1
      ORDER BY rh.reset_time DESC
      LIMIT $2
    `, [req.user.id, parseInt(limit)]);
    
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching reset history:', error);
    res.status(500).json({ error: 'Failed to fetch reset history' });
  }
});

// ── Labels (tags) ─────────────────────────────────────────────────────────────

// List all labels for the current user.
app.get('/api/labels', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM labels WHERE user_id = $1 ORDER BY name',
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching labels:', error);
    res.status(500).json({ error: 'Failed to fetch labels' });
  }
});

// Create a label.
app.post('/api/labels', authenticateToken, async (req, res) => {
  try {
    const { name, color } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Label name is required' });
    }
    const labelNameErr = fieldTooLong(name, 'name', FIELD_LIMITS.label_name);
    if (labelNameErr) return res.status(400).json(labelNameErr);

    const result = await pool.query(
      `INSERT INTO labels (user_id, name, color) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, name) DO UPDATE SET color = EXCLUDED.color
       RETURNING *`,
      [req.user.id, String(name).trim(), color || '#6366f1']
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating label:', error);
    res.status(500).json({ error: 'Failed to create label' });
  }
});

// Update a label (name and/or color).
app.put('/api/labels/:labelId', authenticateToken, async (req, res) => {
  try {
    const { labelId } = req.params;
    const { name, color } = req.body;

    if (name !== undefined) {
      const labelNameErr = fieldTooLong(name, 'name', FIELD_LIMITS.label_name);
      if (labelNameErr) return res.status(400).json(labelNameErr);
    }

    const result = await pool.query(
      `UPDATE labels
       SET name  = COALESCE($1, name),
           color = COALESCE($2, color)
       WHERE id = $3 AND user_id = $4
       RETURNING *`,
      [
        name ? String(name).trim() : null,
        color || null,
        labelId,
        req.user.id,
      ]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Label not found' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating label:', error);
    res.status(500).json({ error: 'Failed to update label' });
  }
});

// Delete a label (cascades junction rows via FK).
app.delete('/api/labels/:labelId', authenticateToken, async (req, res) => {
  try {
    const { labelId } = req.params;
    const result = await pool.query(
      'DELETE FROM labels WHERE id = $1 AND user_id = $2 RETURNING id',
      [labelId, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Label not found' });
    }
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting label:', error);
    res.status(500).json({ error: 'Failed to delete label' });
  }
});

// Get sub-tasks for a given template (any access level).
app.get('/api/templates/:templateId/subtasks', authenticateToken, async (req, res) => {
  try {
    const { templateId } = req.params;
    const today = new Date().toISOString().split('T')[0];

    const { access } = await templateAccess(pool, templateId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Return sub-task templates alongside today's task instance if it exists.
    const result = await pool.query(`
      SELECT tt.*,
             t.id         AS task_id,
             t.completed_at,
             t.reset_date
      FROM task_templates tt
      LEFT JOIN tasks t ON t.template_id = tt.id AND DATE(t.reset_date) = $2
      WHERE tt.parent_template_id = $1
        AND tt.active = true
      ORDER BY tt.sort_order, tt.name
    `, [templateId, today]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching subtasks:', error);
    res.status(500).json({ error: 'Failed to fetch subtasks' });
  }
});


// ── List sharing ─────────────────────────────────────────────────────────────

// List shares for a list (admin or owner).
app.get('/api/lists/:listId/shares', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'admin')) {
      return res.status(403).json({ error: 'Admin access required to view shares' });
    }

    const result = await pool.query(
      'SELECT id, pubkey, permission, created_at FROM task_list_shares WHERE list_id = $1 ORDER BY created_at',
      [listId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching shares:', error);
    res.status(500).json({ error: 'Failed to fetch shares' });
  }
});

// Share a list with a pubkey (admin or owner).
app.post('/api/lists/:listId/shares', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const { pubkey, permission } = req.body;

    if (!/^[0-9a-f]{64}$/.test(pubkey)) {
      return res.status(400).json({ error: 'A valid 64-character hex pubkey is required' });
    }
    if (permission && !['read', 'write', 'admin'].includes(permission)) {
      return res.status(400).json({ error: 'Permission must be "read", "write", or "admin"' });
    }
    if (pubkey === req.user.id) {
      return res.status(400).json({ error: 'Cannot share a list with yourself' });
    }

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'admin')) {
      return res.status(403).json({ error: 'Admin access required to share this list' });
    }

    // Granting 'admin' level is owner-only — prevents the admin set from
    // being self-expanding.
    if (permission === 'admin' && access !== 'owner') {
      return res.status(403).json({ error: 'Only the owner can grant admin access' });
    }

    const result = await pool.query(`
      INSERT INTO task_list_shares (list_id, pubkey, permission)
      VALUES ($1, $2, $3)
      ON CONFLICT (list_id, pubkey) DO UPDATE SET permission = EXCLUDED.permission
      RETURNING *
    `, [listId, pubkey, permission || 'read']);

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error sharing list:', error);
    res.status(500).json({ error: 'Failed to share list' });
  }
});

// Remove a share (admin or owner).
app.delete('/api/lists/:listId/shares/:pubkey', authenticateToken, async (req, res) => {
  try {
    const { listId, pubkey } = req.params;

    if (!/^[0-9a-f]{64}$/.test(pubkey)) {
      return res.status(400).json({ error: 'A valid 64-character hex pubkey is required' });
    }

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'admin')) {
      return res.status(403).json({ error: 'Admin access required to remove shares' });
    }

    // Removing an admin share is owner-only — prevents admins from demoting
    // each other.  Exception: an admin may resign their OWN admin grant.
    const targetShare = await pool.query(
      'SELECT permission FROM task_list_shares WHERE list_id = $1 AND pubkey = $2',
      [listId, pubkey]
    );
    if (targetShare.rows.length > 0 && targetShare.rows[0].permission === 'admin'
        && access !== 'owner' && pubkey !== req.user.id) {
      return res.status(403).json({ error: 'Only the owner can remove admin shares' });
    }

    const result = await pool.query(
      'DELETE FROM task_list_shares WHERE list_id = $1 AND pubkey = $2 RETURNING id',
      [listId, pubkey]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Share not found' });
    }
    res.status(204).send();
  } catch (error) {
    console.error('Error removing share:', error);
    res.status(500).json({ error: 'Failed to remove share' });
  }
});

// Transfer ownership of a list (owner only).
// Moves task_lists.user_id to a pubkey that already holds a share.
// Demotes the previous owner to admin rather than dropping them.
app.post('/api/lists/:listId/transfer', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const { pubkey } = req.body;

    if (!pubkey || !/^[0-9a-f]{64}$/.test(pubkey)) {
      return res.status(400).json({ error: 'A valid 64-character hex pubkey is required' });
    }
    if (pubkey === req.user.id) {
      return res.status(400).json({ error: 'Cannot transfer to yourself' });
    }

    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'List not found' });
    }
    if (!hasAccess(access, 'owner')) {
      return res.status(403).json({ error: 'Only the owner can transfer ownership' });
    }

    // The target must already have a share on this list.
    const shareCheck = await pool.query(
      'SELECT id FROM task_list_shares WHERE list_id = $1 AND pubkey = $2',
      [listId, pubkey]
    );
    if (shareCheck.rows.length === 0) {
      return res.status(400).json({ error: 'Target must already have a share on this list' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Remove the target's share row (they become the owner, so the row is redundant).
      await client.query(
        'DELETE FROM task_list_shares WHERE list_id = $1 AND pubkey = $2',
        [listId, pubkey]
      );

      // Demote the previous owner to admin.
      await client.query(`
        INSERT INTO task_list_shares (list_id, pubkey, permission)
        VALUES ($1, $2, 'admin')
        ON CONFLICT (list_id, pubkey) DO UPDATE SET permission = 'admin'
      `, [listId, req.user.id]);

      // Transfer ownership.
      await client.query(
        'UPDATE task_lists SET user_id = $1 WHERE id = $2',
        [pubkey, listId]
      );

      await client.query('COMMIT');

      // Return the list with the caller's new access level (admin).
      const result = await pool.query(`
        SELECT l.*,
               CASE WHEN l.user_id = $1 THEN 'owner'
                    ELSE tls.permission
               END AS access
        FROM task_lists l
        LEFT JOIN task_list_shares tls ON tls.list_id = l.id AND tls.pubkey = $1
        WHERE l.id = $2
      `, [req.user.id, listId]);
      res.json(result.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error transferring ownership:', error);
    res.status(500).json({ error: 'Failed to transfer ownership' });
  }
});

// ── Data export/import ──────────────────────────────────────────────────

// Export all user data as JSON.
app.get('/api/user/export', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;

    const [lists, templates, labels, templateLabels, tasks, boards] = await Promise.all([
      pool.query(`
        SELECT id, name, description, icon, color, sort_order, list_type,
               reset_enabled, reset_time, reset_days, custom_reset_days, visibility,
               created_at
        FROM task_lists
        WHERE user_id = $1 AND active = true
        ORDER BY sort_order
      `, [userId]),
      pool.query(`
        SELECT tt.id, tt.list_id, tt.name, tt.description, tt.time_slot,
               tt.estimated_minutes, tt.sort_order, tt.priority, tt.due_date,
               tt.recurring_deadline, tt.parent_template_id, tt.reminder_offset_minutes,
               tt.created_at
        FROM task_templates tt
        JOIN task_lists tl ON tl.id = tt.list_id
        WHERE tl.user_id = $1 AND tt.active = true
        ORDER BY tt.list_id, tt.sort_order
      `, [userId]),
      pool.query(
        'SELECT id, name, color FROM labels WHERE user_id = $1 ORDER BY name',
        [userId],
      ),
      pool.query(`
        SELECT ttl.template_id, ttl.label_id
        FROM task_template_labels ttl
        JOIN task_templates tt ON tt.id = ttl.template_id
        JOIN task_lists tl ON tl.id = tt.list_id
        WHERE tl.user_id = $1
      `, [userId]),
      pool.query(`
        SELECT t.template_id, t.reset_date, t.completed_at
        FROM tasks t
        JOIN task_lists tl ON tl.id = t.list_id
        WHERE tl.user_id = $1
        ORDER BY t.reset_date DESC
        LIMIT 10000
      `, [userId]),
      // Board data: columns, cards, tags
      pool.query(`
        SELECT bc.id, bc.list_id, bc.name, bc.color, bc.sort_order, bc.collapsed, bc.is_done
        FROM board_columns bc
        JOIN task_lists tl ON tl.id = bc.list_id
        WHERE tl.user_id = $1
        ORDER BY bc.list_id, bc.sort_order
      `, [userId]),
    ]);

    const [cards, boardTags, cardTags, checklists] = await Promise.all([
      pool.query(`
        SELECT bc.id, bc.column_id, bc.list_id, bc.title, bc.description,
               bc.priority, bc.due_date, bc.assignee_pubkey, bc.sort_order,
               bc.created_at
        FROM board_cards bc
        JOIN task_lists tl ON tl.id = bc.list_id
        WHERE tl.user_id = $1
        ORDER BY bc.list_id, bc.sort_order
      `, [userId]),
      pool.query(`
        SELECT bt.id, bt.list_id, bt.name, bt.color
        FROM board_tags bt
        JOIN task_lists tl ON tl.id = bt.list_id
        WHERE tl.user_id = $1
      `, [userId]),
      pool.query(`
        SELECT bct.card_id, bct.tag_id
        FROM board_card_tags bct
        JOIN board_cards bc ON bc.id = bct.card_id
        JOIN task_lists tl ON tl.id = bc.list_id
        WHERE tl.user_id = $1
      `, [userId]),
      pool.query(`
        SELECT ci.card_id, ci.text, ci.done, ci.sort_order
        FROM card_checklist_items ci
        JOIN board_cards bc ON bc.id = ci.card_id
        JOIN task_lists tl ON tl.id = bc.list_id
        WHERE tl.user_id = $1
        ORDER BY ci.card_id, ci.sort_order
      `, [userId]),
    ]);

    const exportData = {
      version: 1,
      exported_at: new Date().toISOString(),
      lists: lists.rows,
      templates: templates.rows,
      labels: labels.rows,
      template_labels: templateLabels.rows,
      task_history: tasks.rows,
      board_columns: boards.rows,
      board_cards: cards.rows,
      board_tags: boardTags.rows,
      board_card_tags: cardTags.rows,
      board_checklists: checklists.rows,
    };

    res.set('Content-Type', 'application/json');
    res.set('Content-Disposition', `attachment; filename="ritual-forge-export-${new Date().toISOString().split('T')[0]}.json"`);
    res.json(exportData);
  } catch (error) {
    console.error('Error exporting data:', error);
    res.status(500).json({ error: 'Failed to export data' });
  }
});

// Import user data from a JSON export.
// Additive: creates new lists/templates alongside existing ones.
app.post('/api/user/import', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const data = req.body;

    if (!data || data.version !== 1) {
      return res.status(400).json({ error: 'Invalid export format (expected version 1)' });
    }

    const client = await pool.connect();
    const stats = { lists: 0, templates: 0, labels: 0, board_columns: 0, board_cards: 0 };

    try {
      await client.query('BEGIN');

      // Map old IDs to new IDs for FK resolution.
      const listIdMap = {};
      const templateIdMap = {};
      const labelIdMap = {};
      const columnIdMap = {};
      const cardIdMap = {};
      const tagIdMap = {};

      // Import labels first (templates reference them).
      for (const label of (data.labels || [])) {
        const result = await client.query(
          `INSERT INTO labels (user_id, name, color)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, name) DO UPDATE SET color = EXCLUDED.color
           RETURNING id`,
          [userId, label.name, label.color],
        );
        labelIdMap[label.id] = result.rows[0].id;
        stats.labels++;
      }

      // Import lists.
      const maxSort = await client.query(
        'SELECT COALESCE(MAX(sort_order), 0) AS max FROM task_lists WHERE user_id = $1',
        [userId],
      );
      let sortOffset = maxSort.rows[0].max;

      for (const list of (data.lists || [])) {
        sortOffset++;
        const result = await client.query(`
          INSERT INTO task_lists (
            name, description, icon, color, user_id, sort_order, list_type,
            reset_enabled, reset_time, reset_days, custom_reset_days
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          RETURNING id
        `, [
          list.name, list.description, list.icon || '📋', list.color || '#3b82f6',
          userId, sortOffset, list.list_type || 'recurring',
          list.reset_enabled !== false, list.reset_time || '06:00',
          list.reset_days || 'daily',
          Array.isArray(list.custom_reset_days) ? list.custom_reset_days : [],
        ]);
        listIdMap[list.id] = result.rows[0].id;
        stats.lists++;

        // Seed default board columns if the import doesn't include them.
        if ((list.list_type || 'recurring') === 'board') {
          const importedColumns = (data.board_columns || []).filter(c => c.list_id === list.id);
          if (importedColumns.length === 0) {
            const defaults = ['To Do', 'In Progress', 'Done'];
            for (let i = 0; i < defaults.length; i++) {
              const colRes = await client.query(
                'INSERT INTO board_columns (list_id, name, sort_order, is_done) VALUES ($1, $2, $3, $4) RETURNING id',
                [listIdMap[list.id], defaults[i], i + 1, isDoneColumnName(defaults[i])],
              );
              columnIdMap[`default-${list.id}-${i}`] = colRes.rows[0].id;
            }
          }
        }
      }

      // Import board columns.
      for (const col of (data.board_columns || [])) {
        const newListId = listIdMap[col.list_id];
        if (!newListId) continue;
        const result = await client.query(
          'INSERT INTO board_columns (list_id, name, color, sort_order, collapsed, is_done) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
          [newListId, col.name, col.color, col.sort_order, col.collapsed || false,
           typeof col.is_done === 'boolean' ? col.is_done : isDoneColumnName(col.name)],
        );
        columnIdMap[col.id] = result.rows[0].id;
        stats.board_columns++;
      }

      // Import board tags.
      for (const tag of (data.board_tags || [])) {
        const newListId = listIdMap[tag.list_id];
        if (!newListId) continue;
        const result = await client.query(
          `INSERT INTO board_tags (list_id, name, color) VALUES ($1, $2, $3)
           ON CONFLICT (list_id, name) DO UPDATE SET color = EXCLUDED.color
           RETURNING id`,
          [newListId, tag.name, tag.color],
        );
        tagIdMap[tag.id] = result.rows[0].id;
      }

      // Import templates (parent templates first, then children).
      const topLevel = (data.templates || []).filter(t => !t.parent_template_id);
      const children = (data.templates || []).filter(t => t.parent_template_id);

      for (const t of topLevel) {
        const newListId = listIdMap[t.list_id];
        if (!newListId) continue;
        const result = await client.query(`
          INSERT INTO task_templates (
            list_id, name, description, time_slot, estimated_minutes,
            sort_order, priority, due_date, recurring_deadline,
            reminder_offset_minutes
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING id
        `, [
          newListId, t.name, t.description, t.time_slot, t.estimated_minutes,
          t.sort_order, t.priority || 'medium', t.due_date, t.recurring_deadline,
          t.reminder_offset_minutes,
        ]);
        templateIdMap[t.id] = result.rows[0].id;
        stats.templates++;
      }

      for (const t of children) {
        const newListId = listIdMap[t.list_id];
        const newParentId = templateIdMap[t.parent_template_id];
        if (!newListId || !newParentId) continue;
        const result = await client.query(`
          INSERT INTO task_templates (
            list_id, name, description, time_slot, estimated_minutes,
            sort_order, priority, due_date, recurring_deadline,
            parent_template_id, reminder_offset_minutes
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          RETURNING id
        `, [
          newListId, t.name, t.description, t.time_slot, t.estimated_minutes,
          t.sort_order, t.priority || 'medium', t.due_date, t.recurring_deadline,
          newParentId, t.reminder_offset_minutes,
        ]);
        templateIdMap[t.id] = result.rows[0].id;
        stats.templates++;
      }

      // Re-link template → label associations.
      for (const tl of (data.template_labels || [])) {
        const newTemplateId = templateIdMap[tl.template_id];
        const newLabelId = labelIdMap[tl.label_id];
        if (!newTemplateId || !newLabelId) continue;
        await client.query(
          'INSERT INTO task_template_labels (template_id, label_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [newTemplateId, newLabelId],
        );
      }

      // Import board cards.
      for (const card of (data.board_cards || [])) {
        const newListId = listIdMap[card.list_id];
        const newColumnId = columnIdMap[card.column_id];
        if (!newListId || !newColumnId) continue;
        const result = await client.query(`
          INSERT INTO board_cards (
            column_id, list_id, title, description, priority, due_date,
            author_pubkey, assignee_pubkey, sort_order
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING id
        `, [
          newColumnId, newListId, card.title, card.description,
          card.priority || 3, card.due_date,
          userId, card.assignee_pubkey, card.sort_order,
        ]);
        cardIdMap[card.id] = result.rows[0].id;
        stats.board_cards++;
      }

      // Re-link card → tag associations.
      for (const ct of (data.board_card_tags || [])) {
        const newCardId = cardIdMap[ct.card_id];
        const newTagId = tagIdMap[ct.tag_id];
        if (!newCardId || !newTagId) continue;
        await client.query(
          'INSERT INTO board_card_tags (card_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [newCardId, newTagId],
        );
      }

      // Import checklists.
      for (const item of (data.board_checklists || [])) {
        const newCardId = cardIdMap[item.card_id];
        if (!newCardId) continue;
        await client.query(
          'INSERT INTO card_checklist_items (card_id, text, done, sort_order) VALUES ($1, $2, $3, $4)',
          [newCardId, item.text, item.done || false, item.sort_order],
        );
      }

      await client.query('COMMIT');
      res.json({ message: 'Import completed', stats });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error importing data:', error);
    res.status(500).json({ error: 'Failed to import data' });
  }
});

// ── iCal feed ───────────────────────────────────────────────────────────
//
// Calendar apps subscribe via a token-bearing URL that requires no
// interactive auth.  The token is generated/revoked through authenticated
// endpoints; the feed itself is unauthenticated.

// Generate (or regenerate) an iCal feed token.
app.post('/api/user/ical-token', authenticateToken, async (req, res) => {
  try {
    const token = crypto.randomBytes(32).toString('hex');
    const result = await pool.query(
      `UPDATE user_settings SET ical_token = $1 WHERE user_id = $2 RETURNING ical_token`,
      [token, req.user.id],
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User settings not found' });
    }
    res.json({ ical_token: result.rows[0].ical_token });
  } catch (error) {
    console.error('Error generating iCal token:', error);
    res.status(500).json({ error: 'Failed to generate iCal token' });
  }
});

// Get the current iCal token (if any).
app.get('/api/user/ical-token', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT ical_token FROM user_settings WHERE user_id = $1',
      [req.user.id],
    );
    res.json({ ical_token: result.rows[0]?.ical_token || null });
  } catch (error) {
    console.error('Error fetching iCal token:', error);
    res.status(500).json({ error: 'Failed to fetch iCal token' });
  }
});

// Revoke the iCal feed token.
app.delete('/api/user/ical-token', authenticateToken, async (req, res) => {
  try {
    await pool.query(
      'UPDATE user_settings SET ical_token = NULL WHERE user_id = $1',
      [req.user.id],
    );
    res.status(204).send();
  } catch (error) {
    console.error('Error revoking iCal token:', error);
    res.status(500).json({ error: 'Failed to revoke iCal token' });
  }
});

function icalEscape(text) {
  if (!text) return '';
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function icalFold(line) {
  const parts = [];
  while (line.length > 75) {
    parts.push(line.slice(0, 75));
    line = ' ' + line.slice(75);
  }
  parts.push(line);
  return parts.join('\r\n');
}

function icalPriority(p) {
  if (p === 'high' || p === 1 || p === 2) return 1;
  if (p === 'low' || p === 4 || p === 5) return 9;
  return 5;
}

// Serve the .ics feed — unauthenticated, keyed by token.
app.get('/api/ical/:token.ics', async (req, res) => {
  try {
    const { token } = req.params;
    if (!token || !/^[0-9a-f]{64}$/.test(token)) {
      return res.status(400).json({ error: 'Invalid token format' });
    }

    const userResult = await pool.query(
      'SELECT user_id FROM user_settings WHERE ical_token = $1',
      [token],
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'Feed not found' });
    }
    const userId = userResult.rows[0].user_id; // the owner's pubkey
    // Same answer as a revoked link. Not revoked for good: if the key gets an
    // account again, its feed works again.
    if (await accountDeleted(userId)) {
      return res.status(404).json({ error: 'Feed not found' });
    }

    const [templates, cards] = await Promise.all([
      pool.query(`
        SELECT tt.id, tt.name, tt.description, tt.priority, tt.due_date,
               tt.time_slot, tt.estimated_minutes, tt.recurring_deadline,
               tt.updated_at,
               tl.name AS list_name
        FROM task_templates tt
        JOIN task_lists tl ON tl.id = tt.list_id
        WHERE tl.user_id = $1 AND tl.active = true AND tt.active = true
          AND tt.due_date IS NOT NULL
      `, [userId]),
      pool.query(`
        SELECT bc.id, bc.title, bc.description, bc.priority, bc.due_date,
               bc.updated_at,
               tl.name AS board_name
        FROM board_cards bc
        JOIN task_lists tl ON tl.id = bc.list_id
        WHERE tl.user_id = $1 AND tl.active = true
          AND bc.due_date IS NOT NULL
      `, [userId]),
    ]);

    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Cloistr//Ritual Forge//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      icalFold('X-WR-CALNAME:Ritual Forge'),
    ];

    for (const t of templates.rows) {
      const dtstart = t.due_date instanceof Date
        ? t.due_date.toISOString().split('T')[0].replace(/-/g, '')
        : String(t.due_date).split('T')[0].replace(/-/g, '');
      const dtstamp = t.updated_at
        ? new Date(t.updated_at).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
        : now;

      lines.push('BEGIN:VEVENT');
      lines.push(`UID:template-${t.id}@tasks.cloistr.xyz`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART;VALUE=DATE:${dtstart}`);
      lines.push(icalFold(`SUMMARY:${icalEscape(t.name)}`));
      if (t.description) {
        lines.push(icalFold(`DESCRIPTION:${icalEscape(t.description)}`));
      }
      if (t.list_name) {
        lines.push(icalFold(`CATEGORIES:${icalEscape(t.list_name)}`));
      }
      lines.push(`PRIORITY:${icalPriority(t.priority)}`);
      if (t.estimated_minutes) {
        const h = Math.floor(t.estimated_minutes / 60);
        const m = t.estimated_minutes % 60;
        lines.push(`DURATION:PT${h > 0 ? h + 'H' : ''}${m}M`);
      }
      lines.push('END:VEVENT');
    }

    for (const c of cards.rows) {
      const dtstart = c.due_date instanceof Date
        ? c.due_date.toISOString().split('T')[0].replace(/-/g, '')
        : String(c.due_date).split('T')[0].replace(/-/g, '');
      const dtstamp = c.updated_at
        ? new Date(c.updated_at).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
        : now;

      lines.push('BEGIN:VEVENT');
      lines.push(`UID:card-${c.id}@tasks.cloistr.xyz`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART;VALUE=DATE:${dtstart}`);
      lines.push(icalFold(`SUMMARY:${icalEscape(c.title)}`));
      if (c.description) {
        lines.push(icalFold(`DESCRIPTION:${icalEscape(c.description)}`));
      }
      if (c.board_name) {
        lines.push(icalFold(`CATEGORIES:${icalEscape(c.board_name)}`));
      }
      lines.push(`PRIORITY:${icalPriority(c.priority)}`);
      lines.push('END:VEVENT');
    }

    lines.push('END:VCALENDAR');

    const body = lines.join('\r\n') + '\r\n';
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', 'inline; filename="ritual-forge.ics"');
    res.send(body);
  } catch (error) {
    console.error('Error serving iCal feed:', error);
    res.status(500).json({ error: 'Failed to serve iCal feed' });
  }
});

// ── Board endpoints ─────────────────────────────────────────────────────
//
// Boards are task_lists with list_type = 'board'.  They reuse the existing
// access control:  listAccess() for list-level checks, cardAccess() for
// card-level checks.
//
// Permission model:
//   owner  → full control (columns, cards, comments, board settings)
//   write  → create/move cards, post comments, edit/delete own comments
//   read   → view everything

// Get full board (columns + cards, one call)
app.get('/api/boards/:listId', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Board not found' });
    }

    const [colResult, cardResult, tagResult, cardTagResult, checklistRollup] = await Promise.all([
      pool.query(`
        SELECT id, name, color, sort_order, collapsed
        FROM board_columns
        WHERE list_id = $1
        ORDER BY sort_order, id
      `, [listId]),
      pool.query(`
        SELECT id, column_id, title, description, priority, due_date,
               author_pubkey, assignee_pubkey, sort_order,
               external_id, external_source, created_at, updated_at
        FROM board_cards
        WHERE list_id = $1
        ORDER BY sort_order, id
      `, [listId]),
      pool.query(`
        SELECT id, name, color FROM board_tags WHERE list_id = $1 ORDER BY name
      `, [listId]),
      pool.query(`
        SELECT bct.card_id, bt.id AS tag_id, bt.name, bt.color
        FROM board_card_tags bct
        JOIN board_tags bt ON bt.id = bct.tag_id
        WHERE bt.list_id = $1
      `, [listId]),
      pool.query(`
        SELECT card_id,
               COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE done)::int AS done
        FROM card_checklist_items
        WHERE card_id IN (SELECT id FROM board_cards WHERE list_id = $1)
        GROUP BY card_id
      `, [listId]),
    ]);

    const tagsByCard = {};
    for (const row of cardTagResult.rows) {
      if (!tagsByCard[row.card_id]) tagsByCard[row.card_id] = [];
      tagsByCard[row.card_id].push({ id: row.tag_id, name: row.name, color: row.color });
    }

    const checklistByCard = {};
    for (const row of checklistRollup.rows) {
      checklistByCard[row.card_id] = { done: row.done, total: row.total };
    }

    // Group cards under their column for a single-call board reconstruction.
    const cardsByColumn = {};
    for (const card of cardResult.rows) {
      card.tags = tagsByCard[card.id] || [];
      card.checklist = checklistByCard[card.id] || null;
      if (!cardsByColumn[card.column_id]) cardsByColumn[card.column_id] = [];
      cardsByColumn[card.column_id].push(card);
    }

    const columns = colResult.rows.map(col => ({
      ...col,
      cards: cardsByColumn[col.id] || [],
    }));

    res.json({ columns, access, tags: tagResult.rows });
  } catch (error) {
    console.error('Error fetching board:', error);
    res.status(500).json({ error: 'Failed to fetch board' });
  }
});

// The caller's cards across every board they can read (Space's Activity
// widget). Only ?assignee=me exists today. Cards in columns marked is_done are
// left out unless ?include_done=1. This is the ONE endpoint that also accepts
// NIP-98 (Authorization: Nostr ...), so other Cloistr apps can call it with
// the user's signer instead of a tasks JWT. See middleware/nip98.js.
app.get('/api/cards', authenticateTokenOrNip98(() => pool), async (req, res) => {
  try {
    if (req.query.assignee !== 'me') {
      return res.status(400).json({ error: "assignee must be 'me'" });
    }
    const includeDone = req.query.include_done === '1' || req.query.include_done === 'true';

    const result = await pool.query(`
      SELECT bc.id, bc.title, bc.list_id,
             tl.name  AS board_name,
             col.name AS column_name,
             to_char(bc.due_date, 'YYYY-MM-DD') AS due_date
      FROM board_cards bc
      JOIN board_columns col ON col.id = bc.column_id
      JOIN task_lists tl     ON tl.id  = bc.list_id
      LEFT JOIN task_list_shares tls ON tls.list_id = tl.id AND tls.pubkey = $1
      WHERE bc.assignee_pubkey = $1
        AND (tl.user_id = $1 OR tls.permission IS NOT NULL)
        AND tl.active = true
        AND ($2::boolean OR NOT col.is_done)
      ORDER BY bc.due_date NULLS LAST, bc.id
    `, [req.user.id, includeDone]);

    res.json(result.rows.map(r => ({ ...r, url: '/card/' + r.id })));
  } catch (error) {
    console.error('Error listing cards:', error);
    res.status(500).json({ error: 'Failed to list cards' });
  }
});

// Resolve a card id to the board that holds it, for the /card/:id deep link.
//
// A card that does not exist and a card on a board the caller cannot see get
// the SAME 404, so the link cannot be used to probe which card ids exist on
// other people's boards. Inactive (deleted) boards count as not found, since
// /api/lists hides them and the frontend could not open them anyway.
app.get('/api/cards/:cardId', authenticateToken, async (req, res) => {
  try {
    const { cardId } = req.params;
    // board_cards.id is a 32-bit SERIAL; anything else would be a pg error.
    if (!/^\d{1,10}$/.test(cardId) || Number(cardId) > 2147483647) {
      return res.status(404).json({ error: 'Card not found' });
    }

    const { listId, columnId, access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) {
      return res.status(404).json({ error: 'Card not found' });
    }

    const list = await pool.query(
      `SELECT active FROM task_lists WHERE id = $1`, [listId]
    );
    if (!list.rows[0] || list.rows[0].active === false) {
      return res.status(404).json({ error: 'Card not found' });
    }

    res.json({ id: Number(cardId), list_id: listId, column_id: columnId, access });
  } catch (error) {
    console.error('Error resolving card:', error);
    res.status(500).json({ error: 'Failed to resolve card' });
  }
});

// ── Board columns (owner-only CUD) ─────────────────────────────────────

app.post('/api/boards/:listId/columns', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Column creation requires admin access' });

    const { name, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Column name is required' });
    const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
    if (nameErr) return res.status(400).json(nameErr);

    const sortResult = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM board_columns WHERE list_id = $1',
      [listId],
    );

    const result = await pool.query(`
      INSERT INTO board_columns (list_id, name, color, sort_order, is_done)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [listId, name.trim(), emptyToNull(color), sortResult.rows[0].next, isDoneColumnName(name)]);

    res.status(201).json({ ...result.rows[0], access });
  } catch (error) {
    console.error('Error creating column:', error);
    res.status(500).json({ error: 'Failed to create column' });
  }
});

app.put('/api/boards/:listId/columns/:columnId', authenticateToken, async (req, res) => {
  try {
    const { listId, columnId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Column update requires admin access' });

    const { name, color, sortOrder, collapsed } = req.body;

    if (name !== undefined) {
      const nameErr = fieldTooLong(name, 'name', FIELD_LIMITS.name);
      if (nameErr) return res.status(400).json(nameErr);
    }

    const result = await pool.query(`
      UPDATE board_columns
      SET name       = COALESCE($1, name),
          color      = COALESCE($2, color),
          sort_order = COALESCE($3, sort_order),
          collapsed  = COALESCE($4, collapsed)
      WHERE id = $5 AND list_id = $6
      RETURNING *
    `, [
      name === undefined ? null : String(name).trim(),
      emptyToNull(color),
      toIntOrNull(sortOrder),
      collapsed === undefined ? null : Boolean(collapsed),
      columnId,
      listId,
    ]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Column not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating column:', error);
    res.status(500).json({ error: 'Failed to update column' });
  }
});

app.delete('/api/boards/:listId/columns/:columnId', authenticateToken, async (req, res) => {
  try {
    const { listId, columnId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Column deletion requires admin access' });

    const result = await pool.query(
      'DELETE FROM board_columns WHERE id = $1 AND list_id = $2 RETURNING id',
      [columnId, listId],
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Column not found' });
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting column:', error);
    res.status(500).json({ error: 'Failed to delete column' });
  }
});

// ── Board cards (write access for CUD) ──────────────────────────────────

app.post('/api/boards/:listId/cards', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Card creation requires write access' });

    const { columnId, title, description, priority, dueDate,
            assigneePubkey, externalId, externalSource } = req.body;
    if (!columnId) return res.status(400).json({ error: 'columnId is required' });
    if (!title || !title.trim()) return res.status(400).json({ error: 'Card title is required' });
    const titleErr = fieldTooLong(title, 'title', FIELD_LIMITS.title);
    if (titleErr) return res.status(400).json(titleErr);

    // Verify column belongs to this board.
    const colCheck = await pool.query(
      'SELECT id FROM board_columns WHERE id = $1 AND list_id = $2',
      [columnId, listId],
    );
    if (colCheck.rows.length === 0) return res.status(400).json({ error: 'Column not found on this board' });

    const sortResult = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM board_cards WHERE column_id = $1',
      [columnId],
    );

    const result = await pool.query(`
      INSERT INTO board_cards (
        column_id, list_id, title, description, priority, due_date,
        author_pubkey, assignee_pubkey, sort_order, external_id, external_source
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      columnId, listId, title.trim(), emptyToNull(description),
      toIntOrNull(priority) || 3, emptyToNull(dueDate),
      req.user.id, emptyToNull(assigneePubkey),
      sortResult.rows[0].next,
      emptyToNull(externalId), emptyToNull(externalSource),
    ]);

    const card = result.rows[0];
    await logActivity(listId, card.id, req.user.id, 'card_created', `Created card "${card.title}"`);

    // Fire-and-forget: never block the response on push delivery.
    notifyBoardContributors(
      pool, listId, req.user.id, 'New card',
      `"${card.title}" was added to the board`,
    ).catch((err) => console.error('Push notification failed (card_created):', err));

    res.status(201).json({ ...card, access });
  } catch (error) {
    // Handle unique constraint on (list_id, external_source, external_id) for
    // idempotency.
    //
    // THE LOOKUP IS SCOPED TO THIS BOARD, and that is not belt-and-braces on
    // top of the index: it is the half that stops the leak. The previous
    // version matched on (external_source, external_id) alone and returned
    // whatever row it found, which for a client whose key is not globally
    // unique meant handing another board's card -- title, description,
    // assignee -- to a caller with no access to it. Same defect as the one
    // fixed for card_comments in 65770090, reached through a different door.
    //
    // With the index scoped per board (migration 022) a 23505 here can only
    // mean "this board already has a card with this key", so the scoped lookup
    // always finds it. The guard below exists anyway, because the alternative
    // to it is reading a property off undefined and answering 500.
    if (error.code === '23505' && error.constraint === 'idx_board_cards_external') {
      const existing = await pool.query(
        `SELECT * FROM board_cards
          WHERE list_id = $1 AND external_source = $2 AND external_id = $3`,
        [req.params.listId, req.body.externalSource, req.body.externalId],
      );
      const dup = existing.rows[0];
      if (!dup) {
        // The index fired but this board has no such card, which means the
        // index and this query disagree. Say so rather than crashing on
        // undefined; a 500 with no explanation is how the last one hid.
        console.error('card dedup: index fired but no row on this board', {
          listId: req.params.listId, externalSource: req.body.externalSource,
        });
        return res.status(409).json({ error: 'Card with this external id already exists' });
      }
      // Access is re-resolved rather than reused: the `access` from the try
      // block is scoped to it and is NOT visible here. Using it throws a
      // ReferenceError inside an async catch that has not answered yet, which
      // does not surface as a 500 -- the request simply never gets a response
      // and the caller waits until it gives up. Measured: two tests that
      // should have failed in milliseconds timed out at thirty seconds.
      const dupAccess = await listAccess(pool, dup.list_id, req.user.id);
      return res.status(200).json({ ...dup, access: dupAccess });
    }
    console.error('Error creating card:', error);
    res.status(500).json({ error: 'Failed to create card' });
  }
});

app.put('/api/boards/:listId/cards/:cardId', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Card update requires write access' });

    const { title, description, priority, dueDate, assigneePubkey, sortOrder } = req.body;

    if (title !== undefined) {
      const titleErr = fieldTooLong(title, 'title', FIELD_LIMITS.title);
      if (titleErr) return res.status(400).json(titleErr);
    }

    const result = await pool.query(`
      UPDATE board_cards
      SET title           = COALESCE($1, title),
          description     = COALESCE($2, description),
          priority        = COALESCE($3, priority),
          due_date        = COALESCE($4, due_date),
          assignee_pubkey = COALESCE($5, assignee_pubkey),
          sort_order      = COALESCE($6, sort_order)
      WHERE id = $7 AND list_id = $8
      RETURNING *
    `, [
      title === undefined ? null : String(title).trim(),
      description === undefined ? null : emptyToNull(description),
      toIntOrNull(priority),
      dueDate === undefined ? null : emptyToNull(dueDate),
      assigneePubkey === undefined ? null : emptyToNull(assigneePubkey),
      toIntOrNull(sortOrder),
      cardId, listId,
    ]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Card not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating card:', error);
    res.status(500).json({ error: 'Failed to update card' });
  }
});

// Move a card to a different column (write access)
app.post('/api/boards/:listId/cards/:cardId/move', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Card move requires write access' });

    const { columnId, sortOrder } = req.body;
    if (!columnId) return res.status(400).json({ error: 'columnId is required' });

    // Verify target column belongs to this board.
    const colCheck = await pool.query(
      'SELECT id, name FROM board_columns WHERE id = $1 AND list_id = $2',
      [columnId, listId],
    );
    if (colCheck.rows.length === 0) return res.status(400).json({ error: 'Target column not found on this board' });

    const newSort = toIntOrNull(sortOrder);
    const sortVal = newSort !== null ? newSort : (
      await pool.query(
        'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM board_cards WHERE column_id = $1',
        [columnId],
      )
    ).rows[0].next;

    const result = await pool.query(`
      UPDATE board_cards
      SET column_id  = $1,
          sort_order = $2
      WHERE id = $3 AND list_id = $4
      RETURNING *
    `, [columnId, sortVal, cardId, listId]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Card not found' });

    const card = result.rows[0];
    await logActivity(
      listId, card.id, req.user.id, 'card_moved',
      `Moved card "${card.title}" to "${colCheck.rows[0].name}"`,
    );

    notifyBoardContributors(
      pool, listId, req.user.id, 'Card moved',
      `"${card.title}" was moved to "${colCheck.rows[0].name}"`,
    ).catch((err) => console.error('Push notification failed (card_moved):', err));

    res.json(card);
  } catch (error) {
    console.error('Error moving card:', error);
    res.status(500).json({ error: 'Failed to move card' });
  }
});

app.delete('/api/boards/:listId/cards/:cardId', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Card deletion requires admin access' });

    const result = await pool.query(
      'DELETE FROM board_cards WHERE id = $1 AND list_id = $2 RETURNING id, title',
      [cardId, listId],
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Card not found' });

    // card_id must be NULL here: the row we'd reference no longer exists,
    // and board_activity.card_id has a FK to board_cards. The title goes
    // in the detail text instead.
    const deleted = result.rows[0];
    await logActivity(listId, null, req.user.id, 'card_deleted', `Deleted card "${deleted.title}"`);

    res.status(204).send();
  } catch (error) {
    console.error('Error deleting card:', error);
    res.status(500).json({ error: 'Failed to delete card' });
  }
});

// ── Card comments ───────────────────────────────────────────────────────

app.get('/api/boards/:listId/cards/:cardId/comments', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });

    const result = await pool.query(`
      SELECT id, card_id, list_id, author_pubkey, author_label, body,
             parent_comment_id, deleted_at, external_source, external_id,
             created_at, updated_at
      FROM card_comments
      WHERE card_id = $1
      ORDER BY created_at ASC
    `, [cardId]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching comments:', error);
    res.status(500).json({ error: 'Failed to fetch comments' });
  }
});

app.post('/api/boards/:listId/cards/:cardId/comments', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Commenting requires write access' });

    const { body, authorLabel, externalSource, externalId } = req.body;
    if (!body || !body.trim()) return res.status(400).json({ error: 'Comment body is required' });

    const parentCommentId = toIntOrNull(req.body.parentCommentId);

    // Scope the parent to the same card so threads cannot span boards.
    if (parentCommentId != null) {
      const parentRow = await pool.query(
        'SELECT id FROM card_comments WHERE id = $1 AND card_id = $2',
        [parentCommentId, cardId],
      );
      if (parentRow.rows.length === 0) {
        return res.status(400).json({ error: 'Parent comment not found on this card' });
      }
    }

    const result = await pool.query(`
      INSERT INTO card_comments (card_id, list_id, author_pubkey, author_label, body,
                                  parent_comment_id, external_source, external_id)
      VALUES ($1, (SELECT list_id FROM board_cards WHERE id = $1), $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [
      cardId, req.user.id, emptyToNull(authorLabel),
      body.trim(), parentCommentId, emptyToNull(externalSource), emptyToNull(externalId),
    ]);

    const comment = result.rows[0];
    await logActivity(
      listId, cardId, req.user.id, 'comment_created',
      comment.body.length > 140 ? comment.body.slice(0, 140) + '…' : comment.body,
    );

    notifyBoardContributors(
      pool, listId, req.user.id, 'New comment',
      comment.body.length > 140 ? comment.body.slice(0, 140) + '…' : comment.body,
    ).catch((err) => console.error('Push notification failed (comment_created):', err));

    res.status(201).json({ ...comment, access });
  } catch (error) {
    // Idempotent: duplicate external comment returns existing, but only
    // if it belongs to this card.  Otherwise 409 (prevents leaking a
    // comment from another board via the global external_source index).
    if (error.code === '23505' && error.constraint === 'idx_card_comments_external') {
      const existing = await pool.query(
        'SELECT * FROM card_comments WHERE external_source = $1 AND external_id = $2 AND card_id = $3',
        [req.body.externalSource, req.body.externalId, req.params.cardId],
      );
      if (existing.rows.length === 0) {
        return res.status(409).json({ error: 'External identifier already in use on another board' });
      }
      return res.status(200).json(existing.rows[0]);
    }
    console.error('Error creating comment:', error);
    res.status(500).json({ error: 'Failed to create comment' });
  }
});

app.put('/api/boards/:listId/comments/:commentId', authenticateToken, async (req, res) => {
  try {
    const { commentId } = req.params;
    const { body } = req.body;
    if (!body || !body.trim()) return res.status(400).json({ error: 'Comment body is required' });

    // Only the comment author can edit.
    const result = await pool.query(`
      UPDATE card_comments
      SET body = $1
      WHERE id = $2 AND author_pubkey = $3
      RETURNING *
    `, [body.trim(), commentId, req.user.id]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Comment not found or not yours' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating comment:', error);
    res.status(500).json({ error: 'Failed to update comment' });
  }
});

app.delete('/api/boards/:listId/comments/:commentId', authenticateToken, async (req, res) => {
  try {
    const { commentId } = req.params;

    // Only the comment author can delete.  If the comment has replies,
    // tombstone it (blank body + deleted_at) so the thread structure
    // stays intact.  Leaf comments with no children are hard-deleted.
    const childCheck = await pool.query(
      'SELECT COUNT(*) AS count FROM card_comments WHERE parent_comment_id = $1',
      [commentId],
    );

    if (parseInt(childCheck.rows[0].count, 10) > 0) {
      const result = await pool.query(`
        UPDATE card_comments
        SET body = '', deleted_at = NOW()
        WHERE id = $1 AND author_pubkey = $2 AND deleted_at IS NULL
        RETURNING id
      `, [commentId, req.user.id]);

      if (result.rows.length === 0) return res.status(404).json({ error: 'Comment not found or not yours' });
      return res.status(204).send();
    }

    const result = await pool.query(
      'DELETE FROM card_comments WHERE id = $1 AND author_pubkey = $2 RETURNING id',
      [commentId, req.user.id],
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Comment not found or not yours' });
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting comment:', error);
    res.status(500).json({ error: 'Failed to delete comment' });
  }
});

// ── Board-level comments (not attached to any card) ─────────────────────

app.get('/api/boards/:listId/comments', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });

    const result = await pool.query(`
      SELECT id, list_id, author_pubkey, author_label, body,
             parent_comment_id, deleted_at, external_source, external_id,
             created_at, updated_at
      FROM card_comments
      WHERE list_id = $1 AND card_id IS NULL
      ORDER BY created_at ASC
    `, [listId]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching board comments:', error);
    res.status(500).json({ error: 'Failed to fetch board comments' });
  }
});

app.post('/api/boards/:listId/comments', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Commenting requires write access' });

    const { body, authorLabel, parentCommentId, externalSource, externalId } = req.body;
    if (!body || !body.trim()) return res.status(400).json({ error: 'Comment body is required' });

    const parsedParent = toIntOrNull(parentCommentId);

    // Scope the parent to the same board and to board-level comments only
    // (card_id IS NULL) so threads cannot span boards or mix card/board comments.
    if (parsedParent != null) {
      const parentRow = await pool.query(
        'SELECT id FROM card_comments WHERE id = $1 AND list_id = $2 AND card_id IS NULL',
        [parsedParent, listId],
      );
      if (parentRow.rows.length === 0) {
        return res.status(400).json({ error: 'Parent comment not found on this board' });
      }
    }

    const result = await pool.query(`
      INSERT INTO card_comments (list_id, card_id, author_pubkey, author_label, body,
                                  parent_comment_id, external_source, external_id)
      VALUES ($1, NULL, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [
      listId, req.user.id, emptyToNull(authorLabel),
      body.trim(), parsedParent,
      emptyToNull(externalSource), emptyToNull(externalId),
    ]);

    const comment = result.rows[0];
    await logActivity(
      listId, null, req.user.id, 'comment_created',
      comment.body.length > 140 ? comment.body.slice(0, 140) + '…' : comment.body,
    );

    notifyBoardContributors(
      pool, listId, req.user.id, 'New comment',
      comment.body.length > 140 ? comment.body.slice(0, 140) + '…' : comment.body,
    ).catch((err) => console.error('Push notification failed (comment_created):', err));

    res.status(201).json({ ...comment, access });
  } catch (error) {
    // Idempotent dedup, scoped to this board.  409 if the external id
    // collides with a comment on a different board (prevents leaking).
    if (error.code === '23505' && error.constraint === 'idx_card_comments_external') {
      const existing = await pool.query(
        'SELECT * FROM card_comments WHERE external_source = $1 AND external_id = $2 AND list_id = $3',
        [req.body.externalSource, req.body.externalId, listId],
      );
      if (existing.rows.length === 0) {
        return res.status(409).json({ error: 'External identifier already in use on another board' });
      }
      return res.status(200).json(existing.rows[0]);
    }
    console.error('Error creating board comment:', error);
    res.status(500).json({ error: 'Failed to create board comment' });
  }
});

// ── Public board endpoints (unauthenticated read for public boards) ─────
// Comments are NOT exposed publicly: toggling a board public should not
// retroactively publish every comment written while it was private.

app.get('/api/public/boards/:listId', optionalAuth, async (req, res) => {
  try {
    const { listId } = req.params;

    // If the caller is authenticated and has access, use the normal flow
    // but read the real visibility from the row (never hardcode it).
    if (req.user) {
      const access = await listAccess(pool, listId, req.user.id);
      if (access) {
        const boardRow = await pool.query(
          'SELECT visibility, list_type FROM task_lists WHERE id = $1',
          [listId],
        );
        if (boardRow.rows.length === 0 || boardRow.rows[0].list_type !== 'board') {
          return res.status(404).json({ error: 'Board not found' });
        }

        const [colResult, cardResult, tagResult, cardTagResult, checklistRollup] = await Promise.all([
          pool.query(`
            SELECT id, name, color, sort_order, collapsed
            FROM board_columns WHERE list_id = $1 ORDER BY sort_order, id
          `, [listId]),
          pool.query(`
            SELECT id, column_id, title, description, priority, due_date,
                   author_pubkey, assignee_pubkey, sort_order,
                   external_id, external_source, created_at, updated_at
            FROM board_cards WHERE list_id = $1 ORDER BY sort_order, id
          `, [listId]),
          pool.query(`
            SELECT id, name, color FROM board_tags WHERE list_id = $1 ORDER BY name
          `, [listId]),
          pool.query(`
            SELECT bct.card_id, bt.id AS tag_id, bt.name, bt.color
            FROM board_card_tags bct
            JOIN board_tags bt ON bt.id = bct.tag_id
            WHERE bt.list_id = $1
          `, [listId]),
          pool.query(`
            SELECT card_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE done)::int AS done
            FROM card_checklist_items
            WHERE card_id IN (SELECT id FROM board_cards WHERE list_id = $1)
            GROUP BY card_id
          `, [listId]),
        ]);

        const tagsByCard = {};
        for (const row of cardTagResult.rows) {
          if (!tagsByCard[row.card_id]) tagsByCard[row.card_id] = [];
          tagsByCard[row.card_id].push({ id: row.tag_id, name: row.name, color: row.color });
        }

        const checklistByCard = {};
        for (const row of checklistRollup.rows) {
          checklistByCard[row.card_id] = { done: row.done, total: row.total };
        }

        const cardsByColumn = {};
        for (const card of cardResult.rows) {
          card.tags = tagsByCard[card.id] || [];
          card.checklist = checklistByCard[card.id] || null;
          if (!cardsByColumn[card.column_id]) cardsByColumn[card.column_id] = [];
          cardsByColumn[card.column_id].push(card);
        }
        const columns = colResult.rows.map(col => ({ ...col, cards: cardsByColumn[col.id] || [] }));
        return res.json({ columns, access, visibility: boardRow.rows[0].visibility, tags: tagResult.rows });
      }
    }

    // Unauthenticated (or no access): only serve if the board is public.
    // The response carries only what the signed-out board page shows. No
    // pubkeys, timestamps or sort keys: a public board publishes its content,
    // not who works on it or when.
    const boardCheck = await pool.query(
      "SELECT id, name FROM task_lists WHERE id = $1 AND list_type = 'board' AND visibility = 'public'",
      [listId],
    );
    if (boardCheck.rows.length === 0) return res.status(404).json({ error: 'Board not found' });

    const [colResult, cardResult, cardTagResult, checklistRollup] = await Promise.all([
      pool.query(`
        SELECT id, name, color
        FROM board_columns WHERE list_id = $1 ORDER BY sort_order, id
      `, [listId]),
      // Omit external_source cards from public view: they may contain
      // data the board owner imported under terms that do not extend to
      // anonymous readers.
      pool.query(`
        SELECT id, column_id, title, description, priority, due_date
        FROM board_cards
        WHERE list_id = $1 AND external_source IS NULL
        ORDER BY sort_order, id
      `, [listId]),
      pool.query(`
        SELECT bct.card_id, bt.name, bt.color
        FROM board_card_tags bct
        JOIN board_tags bt ON bt.id = bct.tag_id
        WHERE bt.list_id = $1
        ORDER BY bt.name
      `, [listId]),
      pool.query(`
        SELECT card_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE done)::int AS done
        FROM card_checklist_items
        WHERE card_id IN (SELECT id FROM board_cards WHERE list_id = $1)
        GROUP BY card_id
      `, [listId]),
    ]);

    const tagsByCard = {};
    for (const row of cardTagResult.rows) {
      if (!tagsByCard[row.card_id]) tagsByCard[row.card_id] = [];
      tagsByCard[row.card_id].push({ name: row.name, color: row.color });
    }

    const checklistByCard = {};
    for (const row of checklistRollup.rows) {
      checklistByCard[row.card_id] = { done: row.done, total: row.total };
    }

    const cardsByColumn = {};
    for (const { column_id, ...card } of cardResult.rows) {
      card.tags = tagsByCard[card.id] || [];
      card.checklist = checklistByCard[card.id] || null;
      if (!cardsByColumn[column_id]) cardsByColumn[column_id] = [];
      cardsByColumn[column_id].push(card);
    }
    const columns = colResult.rows.map(col => ({ ...col, cards: cardsByColumn[col.id] || [] }));

    res.json({ board: boardCheck.rows[0], columns });
  } catch (error) {
    console.error('Error fetching public board:', error);
    res.status(500).json({ error: 'Failed to fetch public board' });
  }
});

// ── Board tags (admin creates/edits/deletes; write attaches/detaches) ────

app.get('/api/boards/:listId/tags', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });

    const result = await pool.query(
      'SELECT id, name, color, created_at FROM board_tags WHERE list_id = $1 ORDER BY name',
      [listId],
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching board tags:', error);
    res.status(500).json({ error: 'Failed to fetch board tags' });
  }
});

app.post('/api/boards/:listId/tags', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Admin access required' });

    const { name, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Tag name is required' });

    const result = await pool.query(
      'INSERT INTO board_tags (list_id, name, color) VALUES ($1, $2, $3) RETURNING *',
      [listId, name.trim(), color || '#6b7280'],
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A tag with that name already exists on this board' });
    }
    console.error('Error creating board tag:', error);
    res.status(500).json({ error: 'Failed to create board tag' });
  }
});

app.put('/api/boards/:listId/tags/:tagId', authenticateToken, async (req, res) => {
  try {
    const { listId, tagId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Admin access required' });

    const { name, color } = req.body;
    const result = await pool.query(
      `UPDATE board_tags
       SET name = COALESCE($1, name), color = COALESCE($2, color)
       WHERE id = $3 AND list_id = $4
       RETURNING *`,
      [name ? name.trim() : null, color || null, tagId, listId],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Tag not found' });
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A tag with that name already exists on this board' });
    }
    console.error('Error updating board tag:', error);
    res.status(500).json({ error: 'Failed to update board tag' });
  }
});

app.delete('/api/boards/:listId/tags/:tagId', authenticateToken, async (req, res) => {
  try {
    const { listId, tagId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'admin')) return res.status(403).json({ error: 'Admin access required' });

    const result = await pool.query(
      'DELETE FROM board_tags WHERE id = $1 AND list_id = $2 RETURNING id',
      [tagId, listId],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Tag not found' });
    res.json({ deleted: true });
  } catch (error) {
    console.error('Error deleting board tag:', error);
    res.status(500).json({ error: 'Failed to delete board tag' });
  }
});

app.post('/api/boards/:listId/cards/:cardId/tags', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    const { tagId } = req.body;
    if (!tagId) return res.status(400).json({ error: 'tagId is required' });

    // Verify tag belongs to this board
    const tagCheck = await pool.query(
      'SELECT id FROM board_tags WHERE id = $1 AND list_id = $2',
      [tagId, listId],
    );
    if (tagCheck.rows.length === 0) return res.status(404).json({ error: 'Tag not found on this board' });

    await pool.query(
      'INSERT INTO board_card_tags (card_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [cardId, tagId],
    );
    res.status(201).json({ cardId: Number(cardId), tagId: Number(tagId) });
  } catch (error) {
    console.error('Error attaching tag to card:', error);
    res.status(500).json({ error: 'Failed to attach tag' });
  }
});

app.delete('/api/boards/:listId/cards/:cardId/tags/:tagId', authenticateToken, async (req, res) => {
  try {
    const { listId, cardId, tagId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    await pool.query(
      'DELETE FROM board_card_tags WHERE card_id = $1 AND tag_id = $2',
      [cardId, tagId],
    );
    res.json({ deleted: true });
  } catch (error) {
    console.error('Error detaching tag from card:', error);
    res.status(500).json({ error: 'Failed to detach tag' });
  }
});

// ── Checklist item routes ──────────────────────────────────────────────

app.get('/api/boards/:listId/cards/:cardId/checklist', authenticateToken, async (req, res) => {
  try {
    const { cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'read')) return res.status(403).json({ error: 'Read access required' });

    const result = await pool.query(
      'SELECT id, text, done, sort_order FROM card_checklist_items WHERE card_id = $1 ORDER BY sort_order, id',
      [cardId],
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching checklist:', error);
    res.status(500).json({ error: 'Failed to fetch checklist' });
  }
});

app.post('/api/boards/:listId/cards/:cardId/checklist', authenticateToken, async (req, res) => {
  try {
    const { cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'Text is required' });

    const maxOrder = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) AS max FROM card_checklist_items WHERE card_id = $1',
      [cardId],
    );
    const result = await pool.query(
      'INSERT INTO card_checklist_items (card_id, text, sort_order) VALUES ($1, $2, $3) RETURNING id, text, done, sort_order',
      [cardId, text.trim(), maxOrder.rows[0].max + 1],
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating checklist item:', error);
    res.status(500).json({ error: 'Failed to create checklist item' });
  }
});

app.put('/api/boards/:listId/cards/:cardId/checklist/:itemId', authenticateToken, async (req, res) => {
  try {
    const { cardId, itemId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    const { text, done, sortOrder } = req.body;
    const result = await pool.query(
      `UPDATE card_checklist_items
       SET text = COALESCE($1, text),
           done = COALESCE($2, done),
           sort_order = COALESCE($3, sort_order)
       WHERE id = $4 AND card_id = $5
       RETURNING id, text, done, sort_order`,
      [text !== undefined ? text.trim() : null, done !== undefined ? done : null, sortOrder !== undefined ? sortOrder : null, itemId, cardId],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Checklist item not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating checklist item:', error);
    res.status(500).json({ error: 'Failed to update checklist item' });
  }
});

app.delete('/api/boards/:listId/cards/:cardId/checklist/:itemId', authenticateToken, async (req, res) => {
  try {
    const { cardId, itemId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    const result = await pool.query(
      'DELETE FROM card_checklist_items WHERE id = $1 AND card_id = $2 RETURNING id',
      [itemId, cardId],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Checklist item not found' });
    res.json({ deleted: true });
  } catch (error) {
    console.error('Error deleting checklist item:', error);
    res.status(500).json({ error: 'Failed to delete checklist item' });
  }
});

app.put('/api/boards/:listId/cards/:cardId/checklist-reorder', authenticateToken, async (req, res) => {
  try {
    const { cardId } = req.params;
    const { access } = await cardAccess(pool, cardId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Card not found' });
    if (!hasAccess(access, 'write')) return res.status(403).json({ error: 'Write access required' });

    const { order } = req.body;
    if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be an array of item ids' });

    const updates = order.map((itemId, idx) =>
      pool.query(
        'UPDATE card_checklist_items SET sort_order = $1 WHERE id = $2 AND card_id = $3',
        [idx + 1, itemId, cardId],
      )
    );
    await Promise.all(updates);
    res.json({ reordered: true });
  } catch (error) {
    console.error('Error reordering checklist:', error);
    res.status(500).json({ error: 'Failed to reorder checklist' });
  }
});

// ── Board activity feed ─────────────────────────────────────────────────

app.get('/api/boards/:listId/activity', authenticateToken, async (req, res) => {
  try {
    const { listId } = req.params;
    const access = await listAccess(pool, listId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Board not found' });
    if (!hasAccess(access, 'read')) return res.status(403).json({ error: 'Read access required' });

    const result = await pool.query(`
      SELECT id, list_id, card_id, actor_pubkey, action, detail, created_at
      FROM board_activity
      WHERE list_id = $1
      ORDER BY created_at DESC
      LIMIT 50
    `, [listId]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching board activity:', error);
    res.status(500).json({ error: 'Failed to fetch board activity' });
  }
});

// Error handling middleware
app.use((error, req, res, next) => {
  // SQLSTATE 22001: string_data_right_truncation.  Belt-and-braces behind
  // the per-field checks for any bounded column the migration did not widen.
  if (error.code === '22001') {
    return res.status(400).json({ error: 'A value was too long for its column' });
  }
  console.error('Unhandled error:', error);
  res.status(500).json({ error: 'Internal server error' });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully');
  if (pool) {
    await pool.end();
  }
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully');
  if (pool) {
    await pool.end();
  }
  process.exit(0);
});

// Allow tests to inject a pool without calling startServer().
function setPool(p) { pool = p; }

export { app, startServer, setPool };

// Start the server when this file is executed directly (not imported by tests).
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  startServer();
} else {
  // Module imported as dependency (e.g. by tests) — do not auto-start.
}