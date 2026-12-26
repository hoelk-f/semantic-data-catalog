import { UserManager } from 'oidc-client-ts';
import { getWebidFromTokenPayload } from '@inrupt/solid-client-authn-core';
import { createTabSolidSession } from './tabSolidSession';
import { TMDT_ISSUER } from './podRegistration';

jest.mock('@inrupt/solid-client-authn-core', () => ({ getWebidFromTokenPayload: jest.fn() }));
jest.mock('oidc-client-ts', () => ({ ...jest.requireActual('oidc-client-ts'), UserManager: jest.fn() }));

const webId = TMDT_ISSUER + '/test/profile/card#me';
const issuer = TMDT_ISSUER + '/';
const metadata = { issuer, jwks_uri: issuer + '.oidc/jwks', registration_endpoint: issuer + '.oidc/reg' };
const browser = {
  location: window.location, history: window.history, sessionStorage: window.sessionStorage,
  indexedDB: {}, crypto: { randomUUID: () => 'nonce' }
};
const originalFetch = global.fetch;
const freshSession = () => createTabSolidSession(native, browser);
let native, manager, grant;

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/catalog?catalog=personal&lang=en#details');
  native = { info: { sessionId: 'native', isLoggedIn: false }, login: jest.fn(), fetch: jest.fn(),
    logout: jest.fn(), handleIncomingRedirect: jest.fn() };
  grant = { access_token: 'access', refresh_token: 'refresh', id_token: 'id', token_type: 'DPoP', expires_in: 600 };
  manager = {
    metadataService: { getMetadata: async () => metadata }, getUser: jest.fn(async () => grant),
    signinSilent: jest.fn(async () => grant), signinRedirect: jest.fn(), signinRedirectCallback: jest.fn(),
    removeUser: jest.fn()
  };
  UserManager.mockImplementation(settings => Object.assign(manager, { settings }));
  getWebidFromTokenPayload.mockResolvedValue({ webId });
  global.fetch = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => metadata })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ client_id: 'catalog' }) });
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.clearAllMocks();
});

function existingGrant() {
  window.sessionStorage.setItem('semantic-data-catalog:oidc:client', 'catalog');
  return freshSession();
}

test('keeps the catalog and selected dataset on the original route across the login callback', async () => {
  const target = new URL(window.location.href);
  target.searchParams.set('dataset', 'https://pods.example/catalog#dataset');
  await freshSession().login({ oidcIssuer: issuer, redirectUrl: target.href });
  expect(manager.settings.redirect_uri).toEqual(target.origin + '/catalog');
  expect(manager.settings.scope).toContain('offline_access');
  const { state } = manager.signinRedirect.mock.calls[0][0];
  expect(state.returnTo).toEqual(target.href);
  await manager.settings.stateStore.set('known', 'pending');
  manager.signinRedirectCallback.mockResolvedValue({ ...grant, state });
  window.history.replaceState({}, '', '/catalog?code=example&state=known&iss=issuer');
  const session = freshSession();
  await session.handleIncomingRedirect({});
  expect(session.info.webId).toBe(webId);
  expect(window.location.href).toBe(target.href);
  expect(manager.signinSilent).not.toHaveBeenCalled();
});

test.each(['https://other.example/catalog?catalog=personal', '/web/admin', '//other.example'])(
  'never follows a return path outside the catalog (%s)', async redirectUrl => {
    await freshSession().login({ oidcIssuer: issuer, redirectUrl });
    expect(manager.signinRedirect.mock.calls[0][0].state.returnTo).toBe(window.location.origin + '/catalog');
  }
);

test('two reloads verify the renewed WebID without any additional authorization redirect', async () => {
  const target = window.location.href;
  for (const session of [existingGrant(), freshSession()]) {
    expect(session.info.isLoggedIn).toBe(false);
    await session.handleIncomingRedirect({ restorePreviousSession: true });
    expect(session.info).toMatchObject({ isLoggedIn: true, webId });
    expect(window.location.href).toBe(target);
  }
  expect(manager.signinSilent).toHaveBeenCalledTimes(2);
  expect(getWebidFromTokenPayload).toHaveBeenCalledWith('id', metadata.jwks_uri, issuer, 'catalog');
  expect(manager.signinRedirect).not.toHaveBeenCalled();
  expect(native.handleIncomingRedirect).not.toHaveBeenCalled();
});

test('rejects invalid proof or signature and never treats stored profile data as authenticated', async () => {
  const session = existingGrant();
  manager.signinSilent.mockResolvedValueOnce({ ...grant, token_type: 'Bearer' });
  await expect(session.handleIncomingRedirect({})).rejects.toThrow('proof-bound');
  expect(session.info.isLoggedIn).toBe(false);
  getWebidFromTokenPayload.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(session.handleIncomingRedirect({})).rejects.toThrow('Invalid signature');
  expect(session.info.isLoggedIn).toBe(false);
});

test('unrecognized state is removed and never exchanged for tokens', async () => {
  window.history.replaceState({}, '', '/catalog?catalog=personal&code=example&state=unrelated');
  const session = existingGrant();
  manager.getUser.mockResolvedValue(null);
  await session.handleIncomingRedirect({});
  expect(manager.signinRedirectCallback).not.toHaveBeenCalled();
  expect(session.info.isLoggedIn).toBe(false);
  expect(window.location.search).toBe('?catalog=personal');
});

test('a refused refresh removes the expired grant without a new login', async () => {
  const session = existingGrant();
  manager.signinSilent.mockRejectedValueOnce(Object.assign(new Error('Expired'), { error: 'invalid_grant' }));
  await session.handleIncomingRedirect({});
  expect(session.info.isLoggedIn).toBe(false);
  expect(manager.removeUser).toHaveBeenCalledTimes(1);
  expect(manager.signinRedirect).not.toHaveBeenCalled();
});

test('a temporary network failure allows the next reload to recover', async () => {
  const session = existingGrant();
  manager.signinSilent.mockRejectedValueOnce(new TypeError('Offline'));
  await expect(session.handleIncomingRedirect({})).rejects.toThrow('Offline');
  expect(session.info.isLoggedIn).toBe(false);
  expect(manager.removeUser).not.toHaveBeenCalled();
  const next = freshSession();
  await next.handleIncomingRedirect({});
  expect(next.info.webId).toBe(webId);
});

test('logout prevents a later reload from silently signing in', async () => {
  const session = existingGrant();
  await session.handleIncomingRedirect({});
  await session.logout({ logoutType: 'app' });
  const next = freshSession();
  await next.handleIncomingRedirect({ restorePreviousSession: true });
  expect(next.info.isLoggedIn).toBe(false);
  expect(manager.removeUser).toHaveBeenCalledTimes(1);
  expect(manager.signinSilent).toHaveBeenCalledTimes(1);
  expect(native.handleIncomingRedirect).not.toHaveBeenCalled();
});

test('legacy callbacks and other providers still use the SDK', async () => {
  const session = freshSession();
  const options = { restorePreviousSession: true };
  await session.handleIncomingRedirect(options);
  expect(native.handleIncomingRedirect).toHaveBeenCalledWith(options);
  const login = { oidcIssuer: 'https://solidcommunity.net', redirectUrl: window.location.href };
  await session.login(login);
  expect(native.login).toHaveBeenCalledWith(login);
  expect(global.fetch).not.toHaveBeenCalled();
});

test('never retries a private operation as an anonymous request after expiry', async () => {
  const session = existingGrant();
  manager.signinSilent.mockRejectedValueOnce(Object.assign(new Error('Expired'), { error: 'invalid_grant' }));
  await session.handleIncomingRedirect({});
  await expect(session.fetch('https://pods.example/private', { method: 'PUT' })).rejects.toThrow('sign-in required');
  expect(native.fetch).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('logout during an in-flight renewal discards the rotated grant', async () => {
  const session = existingGrant();
  let resolve;
  manager.signinSilent.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const restoring = session.handleIncomingRedirect({});
  await Promise.resolve();
  const logout = session.logout({ logoutType: 'app' });
  resolve(grant);
  await expect(restoring).rejects.toThrow('Solid session changed');
  await logout;
  expect(manager.removeUser).toHaveBeenCalledTimes(1);
  expect(session.info.isLoggedIn).toBe(false);
  await freshSession().handleIncomingRedirect({});
  expect(manager.signinSilent).toHaveBeenCalledTimes(1);
});

test('declining consent returns to the personal view without starting another login', async () => {
  const target = window.location.href;
  await freshSession().login({ oidcIssuer: issuer, redirectUrl: target });
  const { state } = manager.signinRedirect.mock.calls[0][0];
  await manager.settings.stateStore.set('known', 'pending');
  manager.signinRedirectCallback.mockRejectedValueOnce({ error: 'access_denied', state });
  window.history.replaceState({}, '', '/catalog?error=access_denied&state=known');
  const session = freshSession();
  await session.handleIncomingRedirect({});
  expect(session.info.isLoggedIn).toBe(false);
  expect(window.location.href).toBe(target);
  await freshSession().handleIncomingRedirect({});
  expect(manager.signinRedirect).toHaveBeenCalledTimes(1);
  expect(manager.signinSilent).not.toHaveBeenCalled();
});
