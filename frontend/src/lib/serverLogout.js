/**
 * Tell the server this session is over, so its token stops working.
 *
 * Does not return a promise: signing out of the page never waits for it.
 * keepalive lets the request finish if the page is closed or left.
 */
export function endServerSession(apiBase, token) {
  if (!token) return;
  fetch(`${apiBase}/auth/logout`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` },
    keepalive: true,
  }).then((response) => {
    if (!response.ok) throw new Error('HTTP ' + response.status);
  }).catch((error) => {
    console.warn('Could not end the session on the server:', error);
  });
}
