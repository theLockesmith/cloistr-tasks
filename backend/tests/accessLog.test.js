/**
 * No address may reach the logs: the private calendar feed's token is in its
 * path. Uses a made-up token and a stub pool, so it needs no database.
 */

import { jest } from '@jest/globals';
import supertest from 'supertest';

import './integration/setup.js';

import { app, setPool } from '../server.js';

const TOKEN = 'ab12'.repeat(16);

/** Sends a request and returns everything the server printed for it. */
async function printedFor(path, headers = {}) {
  const printed = [];
  const keep = (...args) => {
    printed.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '));
    return true;
  };
  const spies = [
    jest.spyOn(process.stdout, 'write').mockImplementation(keep),
    ...['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(keep)),
  ];
  try {
    const res = await supertest(app).get(path).set(headers);
    // The access line is written when the response finishes, which can be just
    // after the client has it.
    for (let i = 0; i < 100 && !printed.some((l) => l.includes('"GET ')); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { status: res.status, text: printed.join('\n') };
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
}

beforeAll(() => setPool({ query: async () => ({ rows: [] }) }));

describe('access log', () => {
  test.each([
    ['the calendar feed', `/api/ical/${TOKEN}.ics`, 404, '/api/ical/:token.ics'],
    ['a query string', `/api/ical/${TOKEN}.ics?again=${TOKEN}`, 404, '/api/ical/:token.ics'],
    ['a mistyped feed address', `/api/ical/${TOKEN}`, 404, '(no route)'],
    ['a malformed feed address', `/api/ical/${TOKEN}%zz.ics`, 400, null],
  ])('%s: the token is in no line', async (_, path, status, route) => {
    const got = await printedFor(path, { Referer: `https://tasks.example.test/?feed=${TOKEN}` });
    expect(got.text).toContain('"GET ');
    expect(got.text).not.toContain(TOKEN);
    if (route) expect(got.text).toContain(`"GET ${route} HTTP/1.1" ${status}`);
    expect(got.status).toBe(status);
  });

  test('the metrics page does not show it either', async () => {
    await printedFor(`/api/ical/${TOKEN}`);
    const res = await supertest(app).get('/metrics');
    expect(res.text).toContain('http_requests_total{');
    expect(res.text).not.toContain(TOKEN);
  });
});
