/**
 * Signing out tells the server, without making the page wait. The request is
 * tested directly; the wiring is checked at source level, as elsewhere in this
 * suite. The server side is backend/tests/integration/logout.test.js.
 */
import fs from 'fs';
import path from 'path';
import { endServerSession } from '../lib/serverLogout';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test('posts the token, and the request outlives the page', () => {
  const fetch = vi.fn(() => Promise.resolve({ ok: true }));
  vi.stubGlobal('fetch', fetch);
  expect(endServerSession('/api', 'tok')).toBeUndefined();
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/auth/logout', {
    method: 'POST', headers: { Authorization: 'Bearer tok' }, keepalive: true,
  });
});

test('asks nothing when there is no token', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  endServerSession('/api', null);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['unreachable', () => Promise.reject(new TypeError('offline'))],
  ['a 503', () => Promise.resolve({ ok: false, status: 503 })],
])('%s is logged and goes no further', async (_, reply) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', reply);
  endServerSession('/api', 'tok');
  await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
});

describe('AuthContext', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../components/AuthContext.js'), 'utf8');
  const between = (a, b) => src.slice(src.indexOf(a), src.indexOf(b));

  test('logout reads the token and tells the server before clearing it', () => {
    const logout = between('const logout = ', 'const isAuthenticated = ');
    const tell = logout.indexOf("endServerSession(API_BASE, localStorage.getItem('access_token'))");
    expect(tell).toBeGreaterThan(-1);
    expect(logout.indexOf('clearAuth()')).toBeGreaterThan(tell);
    expect(logout).not.toContain('await');
  });

  test('on load, only a refusal signs the user out', () => {
    const validate = between('const validateToken = ', '// Initialize auth state');
    expect(validate).toContain('if (refreshEndsSession(response.status))');
    expect(validate.slice(validate.indexOf('} catch (error)'))).not.toContain('clearAuth()');
  });
});
