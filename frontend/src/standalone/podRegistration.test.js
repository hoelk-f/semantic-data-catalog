import { TMDT_ISSUER, openPodAccount } from "./podRegistration";

const base = TMDT_ISSUER + "/.account/";
const controls = { account: { create: base + "create", pod: base + "pods" }, password: { login: base + "login", create: base + "password" } };
const ok = body => ({ ok: true, json: async () => body });
const originalFetch = global.fetch;
const originalTimeout = AbortSignal.timeout;
beforeAll(() => { if (!originalTimeout) AbortSignal.timeout = () => new AbortController().signal; });
afterAll(() => { global.fetch = originalFetch; AbortSignal.timeout = originalTimeout; });

test("uses an existing Pod without creating another account or Pod", async () => {
  global.fetch = jest.fn(async (url, options) => {
    expect(options.credentials).toBe("omit");
    if (url === base) return ok({controls});
    if (url === controls.password.login) return ok({authorization: "example-token"});
    expect(url).toBe(controls.account.pod);
    expect(options.method).toBe("GET");
    expect(options.headers.Authorization).toBe("CSS-Account-Token example-token");
    return ok({pods: {"https://pod.example/": "record"}});
  });
  const account = await openPodAccount("test@example.invalid", "example", true);
  expect(account.pods).toEqual(["https://pod.example/"]);
  await account.createPod("unused");
});

test("reconciles a lost create-Pod response and does not create it twice", async () => {
  let saves = 0;
  global.fetch = jest.fn(async (url, options) => {
    if (url === base) return ok({controls});
    if (url === controls.account.create) return ok({authorization: "test"});
    if (url === controls.password.create) return ok({});
    if (options.method === "GET") return ok({pods: saves ? {"https://pod.example/": "record"} : {}});
    saves++;
    throw new TypeError("Connection closed");
  });
  const account = await openPodAccount("test@example.invalid", "example");
  await account.createPod("my-pod");
  await account.createPod("my-pod");
  expect(saves).toBe(1);
});

test("keeps account credentials on the TMDT account API", async () => {
  global.fetch = jest.fn(async () => ok({controls: {password: {login: "https://another-provider.example/login"}}}));
  await expect(openPodAccount("test@example.invalid", "example", true)).rejects.toThrow();
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

