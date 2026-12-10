/**
 * Signing out ends the session on the server: its token, and any token
 * refreshed from it, stop working. Other sessions carry on. Real routes and
 * real Postgres.
 */

import supertest from 'supertest';
import jwt from 'jsonwebtoken';

import './setup.js';

import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { initializeDatabase, createPool } from '../../database/init.js';
import { app, setPool } from '../../server.js';

const DAY = 24 * 3600;
const now = () => Math.floor(Date.now() / 1000);
let pool, request;

beforeAll(async () => {
  await initializeDatabase();
  pool = createPool(process.env.DB_NAME);
  setPool(pool);
  request = supertest(app);
}, 60_000);
afterEach(() => setPool(pool));
afterAll(async () => { if (pool) await pool.end(); });

const newUser = () => { const sk = generateSecretKey(); return { sk, pubkey: getPublicKey(sk) }; };
const as = (req, t) => req.set('Authorization', `Bearer ${t}`);
const lists = (t) => as(request.get('/api/lists'), t);
const cards = (t) => as(request.get('/api/cards'), t);
const refresh = (t) => as(request.post('/api/auth/refresh'), t);
const logout = (t) => as(request.post('/api/auth/logout'), t);

async function signIn({ sk }) {
  const { body: { challenge, nonce } } = await request.get('/api/auth/challenge');
  const signedEvent = finalizeEvent({
    kind: 27235, created_at: now(), tags: [], content: JSON.stringify({ challenge, nonce }),
  }, sk);
  const res = await request.post('/api/auth/verify').send({ signedEvent });
  expect(res.status).toBe(200);
  return res.body.access_token;
}
async function refreshed(t) {
  const res = await refresh(t);
  expect(res.status).toBe(200);
  return res.body.access_token;
}
async function expectEnded(t) {
  for (const res of [await lists(t), await cards(t), await refresh(t)]) {
    expect(res.status).toBe(401);
    expect(res.body.action).toBe('login_required');
    expect(res.body.access_token).toBeUndefined();
  }
}

test('after signing out the token is refused, and cannot be refreshed', async () => {
  const t = await signIn(newUser());
  expect((await lists(t)).status).toBe(200);
  expect((await logout(t)).status).toBe(204);
  await expectEnded(t);
});

test('signing out ends every token of the session, whichever one is used', async () => {
  const first = await signIn(newUser());
  const second = await refreshed(first);
  const third = await refreshed(second);
  const branch = await refreshed(first);
  expect((await logout(second)).status).toBe(204);
  for (const t of [first, second, third, branch]) await expectEnded(t);
});

test("the user's other sessions, even from the same second, and other users stay signed in", async () => {
  const user = newUser();
  const [here, there, other] = [await signIn(user), await signIn(user), await signIn(newUser())];
  expect((await logout(here)).status).toBe(204);
  await expectEnded(here);
  for (const t of [there, other]) {
    expect((await lists(t)).status).toBe(200);
    expect((await refresh(t)).status).toBe(200);
  }
});

test('signing in again works', async () => {
  const user = newUser();
  await logout(await signIn(user));
  expect((await lists(await signIn(user))).status).toBe(200);
});

describe('tokens from before sessions had an id', () => {
  const old = (pubkey, claims) => jwt.sign({ pubkey, exp: now() + 3600, ...claims }, process.env.JWT_SECRET);

  test.each([
    ['with a sign-in time', { auth_time: now() - 5 * DAY, iat: now() - 60 }],
    ['with only an issue time', { iat: now() - 60 }],
  ])('%s: still work, and signing out ends them and what they were refreshed into', async (_, claims) => {
    const { pubkey } = newUser();
    const t = old(pubkey, claims);
    const elsewhere = old(pubkey, { auth_time: now() - 6 * DAY, iat: now() - 60 });
    const next = await refreshed(t);
    expect((await lists(t)).status).toBe(200);
    expect((await logout(t)).status).toBe(204);
    await expectEnded(t);
    await expectEnded(next);
    expect((await lists(elsewhere)).status).toBe(200);
  });
});

test('an expired token still signs its session out', async () => {
  const t = await signIn(newUser());
  const claims = jwt.decode(t);
  const expired = jwt.sign({ ...claims, iat: now() - 2 * DAY, exp: now() - DAY }, process.env.JWT_SECRET);
  expect((await lists(expired)).status).toBe(403);
  expect((await logout(expired)).status).toBe(204);
  await expectEnded(t);
});

test('signing out twice is fine; without a valid token it is refused', async () => {
  const t = await signIn(newUser());
  expect((await logout(t)).status).toBe(204);
  expect((await logout(t)).status).toBe(204);
  expect((await request.post('/api/auth/logout')).status).toBe(401);
  const forged = jwt.sign(jwt.decode(await signIn(newUser())), 'another-secret');
  expect((await logout(forged)).status).toBe(403);
});

test('the record outlasts every token the session could have, then is swept', async () => {
  const t = await signIn(newUser());
  await logout(t);
  const { sid, auth_time } = jwt.decode(t);
  const { rows } = await pool.query('SELECT expires_at FROM ended_sessions WHERE session_id = $1', [sid]);
  // Last refresh 30 days after signing in, and that token lasts another 24h.
  expect(rows[0].expires_at.getTime() / 1000).toBeGreaterThanOrEqual(auth_time + 31 * DAY);

  await pool.query(`UPDATE ended_sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE session_id = $1`, [sid]);
  await logout(await signIn(newUser()));
  expect((await pool.query('SELECT 1 FROM ended_sessions WHERE session_id = $1', [sid])).rowCount).toBe(0);
});

test('when the record cannot be looked up or written: 503, and not told to sign in', async () => {
  const t = await signIn(newUser());
  // Only this table fails, so a 503 can only come from the session check.
  setPool({
    query: (sql, ...rest) => (/ended_sessions/.test(sql) ? Promise.reject(new Error('down')) : pool.query(sql, ...rest)),
    connect: () => pool.connect(),
  });
  for (const res of [await lists(t), await cards(t), await refresh(t), await logout(t),
    await as(request.get('/api/public/boards/1'), t)]) {
    expect(res.status).toBe(503);
    expect(res.body.action).toBeUndefined();
    expect(res.body.access_token).toBeUndefined();
  }
  setPool(pool);
  expect((await lists(t)).status).toBe(200);
});

test('on a board page that needs no sign-in, a signed-out token counts as signed out', async () => {
  const t = await signIn(newUser());
  const board = await as(request.post('/api/lists'), t).send({ name: 'Private board', list_type: 'board' });
  const view = () => as(request.get(`/api/public/boards/${board.body.id}`), t);
  expect((await view()).status).toBe(200);
  await logout(t);
  expect((await view()).status).toBe(404);
});
