// @vitest-environment jsdom
/**
 * The dashboard behind an open board must follow changes made in that board's
 * settings, without a page reload.
 *
 * Renders the real AuthenticatedApp, BoardView and EditListModal against a
 * stub API that behaves like the backend: PUT returns the bare row (no
 * `access`), DELETE returns 204.
 */

import React from 'react';
import { render, screen, within, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { vi } from 'vitest';

const server = vi.hoisted(() => ({ rows: [], puts: [], deleteStatus: 204, putStatus: 200 }));

const auth = vi.hoisted(() => {
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const apiCall = async (url, options = {}) => {
    const method = options.method || 'GET';
    const id = Number((url.match(/^\/(?:lists|boards)\/(\d+)/) || [])[1]);
    if (url === '/lists') return reply(200, server.rows.map(r => ({ ...r, access: 'owner' })));
    if (/^\/lists\/\d+$/.test(url) && method === 'PUT') {
      if (server.putStatus !== 200) return reply(server.putStatus, {});
      const sent = JSON.parse(options.body);
      server.puts.push(sent);
      const row = server.rows.find(r => r.id === id);
      Object.assign(row, sent);
      return reply(200, { ...row });
    }
    if (/^\/lists\/\d+$/.test(url) && method === 'DELETE') {
      if (server.deleteStatus === 204) server.rows = server.rows.filter(r => r.id !== id);
      return reply(server.deleteStatus, null);
    }
    if (/^\/boards\/\d+$/.test(url)) return reply(200, { columns: [], access: 'owner', tags: [] });
    if (url === '/user/profile') return reply(200, {});
    return reply(200, []);
  };
  return { user: { id: 'u', pubkey: 'a'.repeat(64) }, logout: () => {}, formatPubkey: (p) => p, apiCall };
});

vi.mock('../components/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@cloistr/ui/components', () => ({ Header: () => null, Footer: () => null }));
vi.mock('../lib/serviceConfig', () => ({ serviceConfig: { signerUrl: 'https://signer.test' } }));
vi.mock('../lib/push', () => ({ registerServiceWorkerIfGranted: async () => {} }));
vi.mock('../components/ContributorsPanel', () => ({ default: () => null }));

import AuthenticatedApp from '../components/AuthenticatedApp';

const board = (id, name) => ({
  id, name, description: '', icon: '', color: '#7c3aed', list_type: 'board', visibility: 'private',
});

const tile = (name) => screen.queryAllByRole('heading', { level: 3 })
  .map(h => h.closest('.list-card'))
  .find(card => card && within(card).queryByText(name)) || null;

const openSettings = async (name) => {
  await waitFor(() => expect(tile(name)).not.toBeNull());
  fireEvent.click(tile(name));
  fireEvent.click(await screen.findByTitle('Board settings'));
  return (await screen.findByRole('button', { name: 'Delete List' })).closest('form');
};

beforeEach(() => {
  Object.assign(server, { rows: [board(1, 'Alpha'), board(2, 'Beta')], puts: [], deleteStatus: 204, putStatus: 200 });
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
  window.confirm = () => true;
  window.alert = vi.fn();
});
afterEach(cleanup);

describe('dashboard follows changes made in board settings', () => {
  test('a deleted board disappears, and only that one', async () => {
    render(<AuthenticatedApp />);
    const form = await openSettings('Alpha');
    fireEvent.click(within(form).getByRole('button', { name: 'Delete List' }));

    await waitFor(() => expect(screen.queryByTitle('Board settings')).toBeNull());
    await waitFor(() => expect(tile('Alpha')).toBeNull());
    expect(tile('Beta')).not.toBeNull();
  });

  test('a board the server refused to delete stays', async () => {
    server.deleteStatus = 500;
    render(<AuthenticatedApp />);
    const form = await openSettings('Alpha');
    fireEvent.click(within(form).getByRole('button', { name: 'Delete List' }));

    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Failed to delete list'));
    expect(tile('Alpha')).not.toBeNull();
  });

  test('a renamed board shows its new name', async () => {
    render(<AuthenticatedApp />);
    const form = await openSettings('Alpha');
    fireEvent.change(within(form).getByDisplayValue('Alpha'), { target: { value: 'Gamma' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(tile('Gamma')).not.toBeNull());
    expect(tile('Alpha')).toBeNull();
    expect(tile('Beta')).not.toBeNull();
    // The board itself is still open, with owner controls intact.
    expect(screen.queryByTitle('Board settings')).not.toBeNull();
  });

  test('saving settings twice does not undo the first save', async () => {
    render(<AuthenticatedApp />);
    let form = await openSettings('Alpha');
    fireEvent.change(within(form).getByDisplayValue(/private/i), { target: { value: 'public' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete List' })).toBeNull());

    fireEvent.click(screen.getByTitle('Board settings'));
    form = (await screen.findByRole('button', { name: 'Delete List' })).closest('form');
    fireEvent.click(within(form).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.puts).toHaveLength(2));
    expect(server.puts.map(p => p.visibility)).toEqual(['public', 'public']);
  });
});
