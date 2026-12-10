/**
 * A Tasks session ends when the signer says sessions from its time have ended
 * (account deleted, or signed out everywhere). Real routes, real Postgres, and
 * a fake signer that follows the contract in lib/sessionsEnded.js.
 */

import http from 'node:http';
import supertest from 'supertest';
import jwt from 'jsonwebtoken';

import './setup.js';

import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);

let signer, pool, request;
let down = false;
const endedBefore = new Map(); // pubkey -> seconds; absent means null

beforeAll(async () => {
  signer = http.createServer((req, res) => {
    if (down) return req.socket.destroy();
    const pubkey = new URL(req.url, 'http://x').searchParams.get('pubkey');
    const ok = req.headers.authorization === 'Bearer fake-internal-secret';
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { pubkey, ended_before: endedBefore.get(pubkey) ?? null } : {}));
  });
  await new Promise((r) => signer.listen(0, '127.0.0.1', r));

  // Read when the auth module loads, so set before importing the server.
  process.env.SIGNER_INTERNAL_URL = `http://127.0.0.1:${signer.address().port}/`;
  process.env.SIGNER_INTERNAL_API_SECRET = 'fake-internal-secret';
  const { initializeDatabase, createPool } = await import('../../database/init.js');
  const { app, setPool } = await import('../../server.js');
  await initializeDatabase();
  pool = createPool(process.env.DB_NAME);
  setPool(pool);
  request = supertest(app);
}, 60_000);

afterAll(async () => {
  delete process.env.SIGNER_INTERNAL_URL;
  delete process.env.SIGNER_INTERNAL_API_SECRET;
  signer.closeAllConnections();
  signer.close();
  if (pool) await pool.end();
});

beforeEach(() => { down = false; });

// Each test uses its own key, so no test sees another's cached answer.
const newUser = () => { const sk = generateSecretKey(); return { sk, pubkey: getPublicKey(sk) }; };
const token = (pubkey, claims = {}) => jwt.sign(
  { pubkey, auth_time: now() - 10 * HOUR, iat: now() - HOUR, exp: now() + HOUR, ...claims }, process.env.JWT_SECRET);
const lists = (t) => request.get('/api/lists').set('Authorization', `Bearer ${t}`);
const refresh = (t) => request.post('/api/auth/refresh').set('Authorization', `Bearer ${t}`);

async function signIn({ sk }) {
  const { body: { challenge, nonce } } = await request.get('/api/auth/challenge');
  const signedEvent = finalizeEvent({
    kind: 27235, created_at: now(), tags: [], content: JSON.stringify({ challenge, nonce }),
  }, sk);
  return request.post('/api/auth/verify').send({ signedEvent });
}

test('a session from before the end is refused everywhere and told to sign in', async () => {
  const { pubkey } = newUser();
  endedBefore.set(pubkey, now() - 5 * HOUR);
  for (const res of [await lists(token(pubkey)), await refresh(token(pubkey))]) {
    expect(res.status).toBe(401);
    expect(res.body.action).toBe('login_required');
    expect(res.body.access_token).toBeUndefined();
  }
});

test('the original sign-in time decides, not when the token was last refreshed', async () => {
  const { pubkey } = newUser();
  const refreshed = await refresh(token(pubkey));
  expect(refreshed.status).toBe(200);
  // Ended after the sign-in (10h ago) but long before the refresh (just now).
  endedBefore.set(pubkey, now() - 5 * HOUR);
  expect((await refresh(refreshed.body.access_token)).status).toBe(401);
  expect((await lists(refreshed.body.access_token)).status).toBe(401);
});

test('a session that began after the end carries on', async () => {
  const { pubkey } = newUser();
  endedBefore.set(pubkey, now() - 20 * HOUR);
  expect((await lists(token(pubkey))).status).toBe(200);
  expect((await refresh(token(pubkey))).status).toBe(200);
});

test('signing in again after the end works', async () => {
  const user = newUser();
  endedBefore.set(user.pubkey, now() - 60);
  expect((await lists(token(user.pubkey))).status).toBe(401);
  const again = await signIn(user);
  expect(again.status).toBe(200);
  expect((await lists(again.body.access_token)).status).toBe(200);
});

test('a key the signer does not know is unaffected', async () => {
  const { pubkey } = newUser();
  expect((await lists(token(pubkey))).status).toBe(200);
  expect((await refresh(token(pubkey))).status).toBe(200);
});

test('a token with no auth_time counts from its issue time', async () => {
  const { pubkey } = newUser();
  endedBefore.set(pubkey, now() - 5 * HOUR);
  expect((await lists(token(pubkey, { auth_time: undefined, iat: now() - 6 * HOUR }))).status).toBe(401);
  expect((await lists(token(pubkey, { auth_time: undefined, iat: now() - 4 * HOUR }))).status).toBe(200);
});

test('signer unreachable: requests and sign-in work, a refresh gets 503 and the session stays valid', async () => {
  down = true;
  const user = newUser();
  const t = token(user.pubkey);
  expect((await lists(t)).status).toBe(200);
  const res = await refresh(t);
  expect(res.status).toBe(503);
  expect(res.body.action).toBeUndefined();
  expect(res.body.access_token).toBeUndefined();
  expect((await lists(t)).status).toBe(200);
  expect((await signIn(user)).status).toBe(200);
});

test('signer unreachable after it said the session ended: still refused', async () => {
  const { pubkey } = newUser();
  endedBefore.set(pubkey, now() - 5 * HOUR);
  expect((await lists(token(pubkey))).status).toBe(401);
  down = true;
  expect((await lists(token(pubkey))).status).toBe(401);
});

test('on a public board an ended session is treated as signed out', async () => {
  const owner = newUser();
  const signedIn = (await signIn(owner)).body.access_token;
  const board = await request.post('/api/lists').set('Authorization', `Bearer ${signedIn}`)
    .send({ name: 'Private board', list_type: 'board' });
  const view = (t) => request.get(`/api/public/boards/${board.body.id}`).set('Authorization', `Bearer ${t}`);
  expect((await view(signedIn)).status).toBe(200);
  endedBefore.set(owner.pubkey, now() + 60);
  expect((await refresh(signedIn)).status).toBe(401); // also makes the new answer known
  expect((await view(signedIn)).status).toBe(404);
});
