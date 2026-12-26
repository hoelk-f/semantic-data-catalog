import { IndexedDbDPoPStore, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { getWebidFromTokenPayload } from '@inrupt/solid-client-authn-core';
import { TMDT_ISSUER } from './podRegistration';

// As in the Dataspace Manager, use the grant issued after explicit TMDT consent.
// Keep it local to this tab and independent of the Manager and other Solid apps.
const PREFIX = 'semantic-data-catalog:oidc:';
const CLIENT = PREFIX + 'client';
const SIGNED_OUT = PREFIX + 'signed-out';
const expiredGrant = error => ['invalid_grant', 'invalid_client', 'login_required'].includes(error?.error);

function isTmdt(value) {
  try { return new URL(value).href === TMDT_ISSUER + '/'; } catch { return false; }
}

async function register(redirectUri) {
  const discovery = await fetch(TMDT_ISSUER + '/.well-known/openid-configuration');
  if (!discovery.ok) throw new Error('Solid provider discovery failed');
  const metadata = await discovery.json();
  if (!isTmdt(metadata.issuer) || new URL(metadata.registration_endpoint).origin !== TMDT_ISSUER) {
    throw new Error('Unexpected Solid provider metadata');
  }
  const response = await fetch(metadata.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Semantic Data Catalog', application_type: 'web',
      redirect_uris: [redirectUri], response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none'
    })
  });
  if (!response.ok) throw new Error('Solid client registration failed');
  const { client_id: id } = await response.json();
  if (typeof id !== 'string' || !id) throw new Error('Missing Solid client identifier');
  return id;
}

function tabClient(id, storage, redirectUri) {
  return new UserManager({
    authority: TMDT_ISSUER, client_id: id, redirect_uri: redirectUri, response_type: 'code',
    scope: 'openid webid offline_access',
    userStore: new WebStorageStateStore({ prefix: PREFIX + 'grant:', store: storage }),
    stateStore: new WebStorageStateStore({ prefix: PREFIX + 'state:', store: storage }),
    dpop: { store: new IndexedDbDPoPStore() }, automaticSilentRenew: false,
    monitorSession: false, loadUserInfo: false, requestTimeoutInSeconds: 12
  });
}

// Keep the current catalog route. Only restore its view, filters and deep link.
function returnTarget(redirectUri, value) {
  const target = new URL(redirectUri);
  const requested = new URL(value || redirectUri, redirectUri);
  if (requested.origin === target.origin && requested.pathname === target.pathname) {
    target.search = requested.search;
    target.hash = requested.hash;
  }
  for (const key of ['code', 'state', 'error', 'error_description', 'error_uri', 'iss', 'session_state']) {
    target.searchParams.delete(key);
  }
  return target.href;
}

export function createTabSolidSession(native, browser) {
  let storage;
  try {
    storage = browser.sessionStorage;
    if (!storage || !browser.indexedDB || !browser.crypto?.randomUUID) return native;
  } catch { return native; }
  const redirectUri = browser.location.origin + browser.location.pathname;
  let client, user, info, renewal;

  async function clear() {
    const old = client;
    client = user = info = undefined;
    storage.removeItem(CLIENT);
    storage.setItem(SIGNED_OUT, '1');
    // A concurrent renewal may have rotated the grant. Remove it last.
    try { await renewal; } catch { /* Local logout still completes. */ }
    if (old) await old.removeUser();
  }

  async function accept(manager, next) {
    if (!next?.id_token || !next.access_token || next.token_type?.toLowerCase() !== 'dpop') {
      throw new Error('Missing proof-bound Solid authorization');
    }
    const metadata = await manager.metadataService.getMetadata();
    if (!isTmdt(metadata.issuer)) throw new Error('Unexpected Solid issuer');
    const { webId } = await getWebidFromTokenPayload(
      next.id_token, metadata.jwks_uri, metadata.issuer, manager.settings.client_id
    );
    if (client !== manager || (info && info.webId !== webId)) throw new Error('Solid session changed');
    user = next;
    info = { isLoggedIn: true, sessionId: native.info.sessionId, webId, clientAppId: manager.settings.client_id };
  }

  function renew(manager, previous) {
    if (renewal) return renewal;
    renewal = (async () => {
      try {
        if (!previous.refresh_token) throw Object.assign(new Error('Solid session expired'), { error: 'login_required' });
        await accept(manager, await manager.signinSilent());
      } catch (error) {
        if (client === manager && expiredGrant(error)) {
          user = info = undefined;
          await manager.removeUser();
        }
        throw error;
      }
    })().finally(() => { renewal = undefined; });
    return renewal;
  }

  return {
    get info() { return client ? info || { isLoggedIn: false, sessionId: native.info.sessionId } : native.info; },
    async login(options) {
      await clear();
      storage.removeItem(SIGNED_OUT);
      if (!isTmdt(options.oidcIssuer)) return native.login(options);
      const id = await register(redirectUri);
      client = tabClient(id, storage, redirectUri);
      storage.setItem(CLIENT, id);
      await client.signinRedirect({
        prompt: 'consent', nonce: browser.crypto.randomUUID(),
        state: { returnTo: returnTarget(redirectUri, options.redirectUrl || browser.location.href) }
      });
    },
    async handleIncomingRedirect(options) {
      const id = storage.getItem(CLIENT);
      if (!id) {
        if (!storage.getItem(SIGNED_OUT)) return native.handleIncomingRedirect(options);
        return;
      }
      client = tabClient(id, storage, redirectUri);
      const url = new URL(browser.location.href);
      const state = url.searchParams.get('state');
      if (state && (url.searchParams.has('code') || url.searchParams.has('error'))) {
        let target = returnTarget(redirectUri, url.href);
        try {
          if (await client.settings.stateStore.get(state)) {
            const next = await client.signinRedirectCallback(url.href);
            target = returnTarget(redirectUri, next.state?.returnTo);
            await accept(client, next);
            return;
          }
        } catch (error) {
          if (error?.state?.returnTo) target = returnTarget(redirectUri, error.state.returnTo);
          await clear();
          if (!error?.error) throw error;
          return;
        } finally {
          browser.history.replaceState(browser.history.state, '', target);
        }
      }
      const saved = await client.getUser();
      if (!saved) return;
      try {
        if (saved.refresh_token || saved.expired) await renew(client, saved);
        else await accept(client, saved);
      } catch (error) {
        if (!expiredGrant(error)) throw error;
      }
    },
    async fetch(input, init) {
      if (!client) return native.fetch(input, init);
      if (!user || !info?.isLoggedIn) throw new Error('Solid sign-in required');
      const manager = client;
      if (user.expired || (user.refresh_token && user.expires_in < 30)) await renew(manager, user);
      const current = user;
      const request = new Request(input, init);
      async function send(target) {
        const url = new URL(target);
        url.search = ''; url.hash = '';
        const proof = await manager.dpopProof(url.href, current, request.method);
        if (!proof || manager !== client || current !== user) throw new Error('Solid proof unavailable');
        const headers = new Headers(request.headers);
        headers.set('Authorization', 'DPoP ' + current.access_token);
        headers.set('DPoP', proof);
        return target === request.url ? fetch(request, { headers }) :
          fetch(target, { method: request.method, headers, signal: request.signal, credentials: request.credentials });
      }
      const response = await send(request.url);
      // A canonicalized Pod container needs a new proof. Only repeat same-origin reads.
      if (response.redirected && [401, 403].includes(response.status) && ['GET', 'HEAD'].includes(request.method) &&
          new URL(response.url).origin === new URL(request.url).origin) return send(response.url);
      return response;
    },
    async logout(options) {
      const useNative = !client;
      await clear();
      if (useNative) await native.logout(options);
    }
  };
}
