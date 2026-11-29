/** @jest-environment node */
import { saveRegistryConfig } from "./solidCatalog";

test("a registry change patches the redirected document of a slash WebID", async () => {
  const webId = "https://identity.example/people/alex";
  const document = "https://profiles.example/alex.ttl";
  const root = "https://storage.example/alex/";
  const fetch = jest.fn(async (url, init = {}) => {
    const reading = (init.method || "GET") === "GET";
    const response = new Response(reading ? `<${webId}> <http://xmlns.com/foaf/0.1/name> "Alex".` : null, {
      status: reading ? 200 : 204,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: reading ? document : url });
    return response;
  });
  await saveRegistryConfig(webId, fetch, {mode:"research", registries:["https://registry.example/city"]}, {podRoot:root});
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method || "GET"])).toEqual([[webId, "GET"], [document, "PATCH"]]);
});
