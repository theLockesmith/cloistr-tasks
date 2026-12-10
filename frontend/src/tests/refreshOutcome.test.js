/**
 * A refresh that fails for a reason other than the session itself must not
 * sign the user out. The rule is tested directly; the wiring is checked at
 * source level, as elsewhere in this suite.
 */
import fs from 'fs';
import path from 'path';
import { refreshEndsSession } from '../lib/refreshOutcome';

test.each([401, 403])('%i ends the session', (status) => {
  expect(refreshEndsSession(status)).toBe(true);
});

test.each([200, 429, 500, 502, 503, 504])('%i does not', (status) => {
  expect(refreshEndsSession(status)).toBe(false);
});

test('AuthContext signs out only on a refusal, and otherwise tries again', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../components/AuthContext.js'), 'utf8');
  const refresh = src.slice(src.indexOf('const refreshToken = '), src.indexOf('const validateToken = '));
  const refusal = refresh.indexOf('if (refreshEndsSession(response.status))');
  const failure = refresh.slice(refresh.indexOf('} catch (error)'));
  expect(refusal).toBeGreaterThan(-1);
  expect(failure).not.toContain('clearAuth()');
  expect(failure).toContain('scheduleTokenRefresh(currentExpiry)');
});
