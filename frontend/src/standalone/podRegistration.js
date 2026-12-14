// The app keeps this short-lived account token in memory until the Pod is ready.
// Solid OIDC authenticates the application separately when the user continues.
export const TMDT_ISSUER = "https://solid-community-server.tmdt.info";
const indexUrl = TMDT_ISSUER + "/.account/";

async function request(endpoint, { token, method = "GET", body } = {}) {
  if (!endpoint) throw new Error("service");
  const url = new URL(endpoint, indexUrl);
  if (url.origin !== TMDT_ISSUER || url.username || url.password || !url.pathname.startsWith("/.account/")) {
    throw new Error("service");
  }
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "CSS-Account-Token " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(url.href, {
    method, headers, credentials: "omit", redirect: "error", cache: "no-store",
    signal: AbortSignal.timeout(30000),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = new Error("service");
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function openPodAccount(email, password, existing = false) {
  const { controls } = await request(indexUrl);
  const credentials = { email: email.trim(), password };
  const account = existing
    ? await request(controls.password?.login, { method: "POST", body: credentials })
    : await request(controls.account?.create, { method: "POST" });
  const token = account.authorization;
  if (!token) throw new Error("service");
  const authorizedControls = async () => (await request(indexUrl, { token })).controls;
  if (!existing) {
    const setup = await authorizedControls();
    await request(setup.password?.create, { method: "POST", token, body: credentials });
  }
  const podEndpoint = (await authorizedControls()).account?.pod;
  const ownedPods = async () => {
    const listing = await request(podEndpoint, { token });
    if (!listing.pods || typeof listing.pods !== "object") throw new Error("service");
    return Object.keys(listing.pods);
  };
  return {
    pods: await ownedPods(),
    async createPod(name) {
      // Reconcile a lost response, a retry, or completion in another tab.
      if ((await ownedPods()).length) return;
      try {
        await request(podEndpoint, { token, method: "POST", body: { name: name.trim() } });
      } catch (error) {
        if (!(await ownedPods()).length) throw error;
      }
    },
  };
}

