/**
 * POST /api/auth/refresh must not keep a session alive forever.
 *
 * The token carries the original sign-in time (auth_time). Every refresh
 * passes it on unchanged, and a refresh more than 30 days after it is refused.
 * Tokens issued before auth_time existed count from their issue time, so the
 * deploy that adds it signs nobody out.
 */

import supertest from 'supertest';
import jwt from 'jsonwebtoken';

import './setup.js';

import { initializeDatabase, createPool } from '../../database/init.js';
import { app, setPool } from '../../server.js';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const SK = generateSecretKey();
const ME = getPublicKey(SK);
const HOUR = 3600;
const DAY = 24 * HOUR;
const now = () => Math.floor(Date.now() / 1000);

let pool, request;

// A currently valid token with the given claims, signed like the server's own.
const token = (claims) => jwt.sign({ pubkey: ME, iat: now() - HOUR, exp: now() + HOUR, ...claims }, process.env.JWT_SECRET);
const refresh = (t) => request.post('/api/auth/refresh').set('Authorization', `Bearer ${t}`);

beforeAll(async () => {
  await initializeDatabase();
  pool = createPool(process.env.DB_NAME);
  setPool(pool);
  request = supertest(app);
}, 60_000);

afterAll(async () => { if (pool) await pool.end(); });

test('signing in records the sign-in time, and refreshing keeps it', async () => {
  const before = now();
  const { body: { challenge, nonce } } = await request.get('/api/auth/challenge');
  const signedEvent = finalizeEvent({
    kind: 27235, created_at: now(), tags: [], content: JSON.stringify({ challenge, nonce }),
  }, SK);
  const signIn = await request.post('/api/auth/verify').send({ signedEvent });
  expect(signIn.status).toBe(200);
  const { auth_time } = jwt.decode(signIn.body.access_token);
  expect(auth_time).toBeGreaterThanOrEqual(before);
  expect(auth_time).toBeLessThanOrEqual(now());

  const refreshed = await refresh(signIn.body.access_token);
  expect(refreshed.status).toBe(200);
  expect(jwt.decode(refreshed.body.access_token).auth_time).toBe(auth_time);
});

test('the sign-in time survives repeated refreshes while the expiry moves on', async () => {
  const signedInAt = now() - 10 * DAY;
  let current = token({ auth_time: signedInAt });
  const firstExpiry = jwt.decode(current).exp;
  for (let i = 0; i < 3; i++) {
    const res = await refresh(current);
    expect(res.status).toBe(200);
    current = res.body.access_token;
    expect(jwt.decode(current)).toMatchObject({ pubkey: ME, auth_time: signedInAt });
  }
  expect(jwt.decode(current).exp).toBeGreaterThan(firstExpiry);
});

test('a refresh just inside 30 days is allowed', async () => {
  const res = await refresh(token({ auth_time: now() - 30 * DAY + 60 }));
  expect(res.status).toBe(200);
});

test('a refresh after 30 days is refused and asks for a new sign-in', async () => {
  const old = token({ auth_time: now() - 30 * DAY - 60 });
  const res = await refresh(old);
  expect(res.status).toBe(401);
  expect(res.body.action).toBe('login_required');
  expect(res.body.access_token).toBeUndefined();

  // Only renewal is refused: the token still works until it expires.
  const info = await request.get('/api/auth/token-info').set('Authorization', `Bearer ${old}`);
  expect(info.status).toBe(200);
});

test('a token from before auth_time existed refreshes, counting from its issue time', async () => {
  const issuedAt = now() - 20 * HOUR;
  const res = await refresh(token({ iat: issuedAt }));
  expect(res.status).toBe(200);
  expect(jwt.decode(res.body.access_token).auth_time).toBe(issuedAt);
});

test('a token with no auth_time, issued over 30 days ago, is refused', async () => {
  const res = await refresh(token({ iat: now() - 31 * DAY }));
  expect(res.status).toBe(401);
});

test('an unusable sign-in time is refused, not treated as unlimited', async () => {
  for (const auth_time of ['soon', null, now() + 365 * DAY]) {
    const res = await refresh(token({ auth_time }));
    expect(res.status).toBe(401);
  }
});

test('an expired token still cannot be refreshed', async () => {
  const res = await refresh(token({ auth_time: now() - DAY, exp: now() - 60 }));
  expect(res.status).toBe(403);
});
