/**
 * lib/sessionsEnded.js against a fake signer that follows the contract, with
 * a controllable clock. The routes are covered by
 * integration/sessions-ended.test.js.
 */

import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSessionsEnded, sessionsEndedFromEnv } from '../lib/sessionsEnded.js';

const PK = 'ab'.repeat(32);
const SECRET = 'fake-internal-secret';
const SIGNED_IN = 1_000_000;
const MINUTE = 60_000;

let server, url, reply, requests, clock, logs, check;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    reply(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

const json = (status, body, headers = {}) => (req, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const answer = (ended_before) => json(200, { pubkey: PK, ended_before });
const drop = (req) => req.socket.destroy();

beforeEach(() => {
  requests = [];
  clock = 5_000_000_000;
  logs = { warn: [], error: [] };
  check = createSessionsEnded({
    url, secret: SECRET, now: () => clock,
    log: { warn: (m) => logs.warn.push(m), error: (m) => logs.error.push(m) },
  });
});
afterEach(() => {
  expect(JSON.stringify(logs)).not.toContain(SECRET);
});

test('asks the documented question', async () => {
  reply = answer(null);
  await check.ended(PK, SIGNED_IN);
  expect(requests).toEqual([{
    method: 'GET', url: `/internal/v1/sessions-ended?pubkey=${PK}`, authorization: `Bearer ${SECRET}`,
  }]);
});

test.each([
  ['ended after the sign-in', SIGNED_IN + 1, SIGNED_IN, true],
  ['ended in the same second as the sign-in', SIGNED_IN, SIGNED_IN, false],
  ['ended before the sign-in', SIGNED_IN - 1, SIGNED_IN, false],
  ['nothing ended', null, SIGNED_IN, false],
  ['no sign-in time, something ended', SIGNED_IN, undefined, true],
  ['no sign-in time, nothing ended', null, undefined, false],
])('%s', async (_, endedBefore, signedInAt, expected) => {
  reply = answer(endedBefore);
  expect(await check.ended(PK, signedInAt)).toBe(expected);
  expect(await check.endedForRefresh(PK, signedInAt)).toBe(expected);
});

test('an answer is reused for under two minutes, then asked again', async () => {
  reply = answer(null);
  await check.ended(PK, SIGNED_IN);
  clock += 2 * MINUTE - 1;
  reply = answer(SIGNED_IN + 1);
  expect(await check.ended(PK, SIGNED_IN)).toBe(false);
  expect(requests).toHaveLength(1);
  clock += 1;
  expect(await check.ended(PK, SIGNED_IN)).toBe(true);
  expect(requests).toHaveLength(2);
});

test('simultaneous requests share one lookup', async () => {
  reply = answer(null);
  await Promise.all([1, 2, 3, 4].map(() => check.ended(PK, SIGNED_IN)));
  expect(requests).toHaveLength(1);
});

test('a refresh always asks, and ordinary requests then use its answer', async () => {
  reply = answer(null);
  await check.ended(PK, SIGNED_IN);
  reply = answer(SIGNED_IN + 1);
  expect(await check.endedForRefresh(PK, SIGNED_IN)).toBe(true);
  expect(await check.ended(PK, SIGNED_IN)).toBe(true);
  expect(requests).toHaveLength(2);
});

test('a slow early answer does not replace a later one', async () => {
  let release;
  reply = (req, res) => { release = () => answer(null)(req, res); };
  const slow = check.ended(PK, SIGNED_IN);
  while (!release) await new Promise((r) => setTimeout(r, 5));
  clock += 1000;
  reply = answer(SIGNED_IN + 1);
  expect(await check.endedForRefresh(PK, SIGNED_IN)).toBe(true);
  release();
  expect(await slow).toBe(true);
});

const failures = [
  ['unreachable', drop, 'warn'],
  ['503', json(503, {}), 'warn'],
  ['405', json(405, {}), 'warn'],
  ['400', json(400, {}), 'error'],
  ['401', json(401, {}), 'error'],
  ['a redirect', json(302, {}, { Location: '/elsewhere' }), 'warn'],
  ['200 without ended_before', json(200, { pubkey: PK }), 'error'],
  ['200 for another pubkey', json(200, { pubkey: 'cd'.repeat(32), ended_before: null }), 'error'],
  ['200 that is not JSON', (req, res) => res.end('<html>'), 'warn'],
];

describe.each(failures)('%s', (_, failing, level) => {
  test('with no earlier answer: allowed, logged, and a refresh cannot tell', async () => {
    reply = failing;
    expect(await check.ended(PK, SIGNED_IN)).toBe(false);
    expect(logs[level].length).toBeGreaterThan(0);
    expect(logs.warn.some((m) => m.includes('allowing the request'))).toBe(true);
    expect(await check.endedForRefresh(PK, SIGNED_IN)).toBeNull();
  });

  test('with an earlier answer: that answer stands, however old', async () => {
    reply = answer(SIGNED_IN + 1);
    expect(await check.ended(PK, SIGNED_IN)).toBe(true);
    clock += 30 * 24 * 60 * MINUTE;
    reply = failing;
    expect(await check.ended(PK, SIGNED_IN)).toBe(true);
    expect(await check.ended(PK, SIGNED_IN + 2)).toBe(false);
    expect(await check.endedForRefresh(PK, SIGNED_IN + 2)).toBeNull();
  });
});

test('a signer that hangs is given up on after two seconds', async () => {
  reply = () => {};
  const started = Date.now();
  expect(await check.endedForRefresh(PK, SIGNED_IN)).toBeNull();
  expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  expect(Date.now() - started).toBeLessThan(3000);
});

test('during an outage ordinary requests do not each wait, and recover soon after', async () => {
  reply = drop;
  await check.ended(PK, SIGNED_IN);
  await check.ended(PK, SIGNED_IN);
  expect(requests).toHaveLength(1);
  reply = answer(SIGNED_IN + 1);
  clock += 15_000;
  expect(await check.ended(PK, SIGNED_IN)).toBe(true);
});

describe('account deleted', () => {
  const deleted = (account_deleted, ended_before = SIGNED_IN) => json(200, { pubkey: PK, ended_before, account_deleted });

  test.each([
    ['true', true, true],
    ['false, though sessions ended', false, false],
    ['missing', undefined, false],
    ['not a boolean', 'true', false],
  ])('%s', async (_, field, expected) => {
    reply = deleted(field);
    expect(await check.accountDeleted(PK)).toBe(expected);
    // Whatever the field holds, ended_before still counts.
    expect(await check.ended(PK, SIGNED_IN - 1)).toBe(true);
    expect(requests).toHaveLength(1);
  });

  test.each([...failures, ['200 without account_deleted', answer(SIGNED_IN)]])(
    '%s: not deleted, unless the last known answer was', async (_, failing) => {
      reply = failing;
      expect(await check.accountDeleted(PK)).toBe(false);
      clock += 2 * MINUTE;
      reply = deleted(true);
      expect(await check.accountDeleted(PK)).toBe(true);
      clock += 30 * 24 * 60 * MINUTE;
      reply = failing;
      expect(await check.accountDeleted(PK)).toBe(true);
    });

  test('a new account on the same key brings it back', async () => {
    reply = deleted(true);
    expect(await check.accountDeleted(PK)).toBe(true);
    clock += 2 * MINUTE;
    reply = deleted(false);
    expect(await check.accountDeleted(PK)).toBe(false);
  });
});

describe('settings', () => {
  test('both unset: off, and nothing is asked', async () => {
    for (const env of [{}, { SIGNER_INTERNAL_URL: '', SIGNER_INTERNAL_API_SECRET: '' }]) {
      const off = sessionsEndedFromEnv(env);
      expect(await off.ended(PK, undefined)).toBe(false);
      expect(await off.endedForRefresh(PK, undefined)).toBe(false);
      expect(await off.accountDeleted(PK)).toBe(false);
    }
    expect(requests).toHaveLength(0);
  });

  const boot = (extra) => new Promise((resolve) => {
    const env = { PATH: process.env.PATH, JWT_SECRET: 'a-real-secret-that-is-not-a-placeholder', ...extra };
    const auth = new URL('../middleware/auth.js', import.meta.url).href;
    execFile(process.execPath, ['-e', `import(${JSON.stringify(auth)})`], { env, cwd: '/tmp', timeout: 10000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }));
  });

  test('only one set, or a bad URL: refuses to start, naming it and not the secret', async () => {
    const noUrl = await boot({ SIGNER_INTERNAL_API_SECRET: SECRET });
    expect(noUrl.code).toBe(1);
    expect(noUrl.output).toContain('SIGNER_INTERNAL_URL is not');
    const noSecret = await boot({ SIGNER_INTERNAL_URL: url });
    expect(noSecret.code).toBe(1);
    expect(noSecret.output).toContain('SIGNER_INTERNAL_API_SECRET is not');
    const badUrl = await boot({ SIGNER_INTERNAL_URL: 'signer:7777', SIGNER_INTERNAL_API_SECRET: SECRET });
    expect(badUrl.code).toBe(1);
    expect(noUrl.output + badUrl.output).not.toContain(SECRET);
  });

  test('both or neither set: starts', async () => {
    expect((await boot({})).code).toBe(0);
    expect((await boot({ SIGNER_INTERNAL_URL: url, SIGNER_INTERNAL_API_SECRET: SECRET })).code).toBe(0);
  });
});
