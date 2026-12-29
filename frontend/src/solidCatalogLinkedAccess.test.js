/** @jest-environment node */
const mockGetResourceInfoWithAcl = jest.fn();
const mockSaveAclFor = jest.fn();
const mockSaveProfileDocument = jest.fn();

jest.mock("@inrupt/solid-client", () => ({
  ...jest.requireActual("@inrupt/solid-client"),
  getResourceInfoWithAcl: (...args) => mockGetResourceInfoWithAcl(...args),
  hasResourceAcl: () => true,
  getResourceAcl: resource => ({ url: resource.url, access: resource.access }),
  setPublicResourceAccess: (acl, access) => ({ ...acl, access }),
  getPublicResourceAccess: acl => acl.access,
  getPublicDefaultAccess: acl => acl.access,
  saveAclFor: (...args) => mockSaveAclFor(...args),
}));
jest.mock("./profileRdf", () => ({
  ...jest.requireActual("./profileRdf"),
  saveProfileDocument: (...args) => mockSaveProfileDocument(...args),
}));

const { updateDataset } = require("./solidCatalog");
const { getThing, getUrlAll } = require("@inrupt/solid-client");
const root = "https://pod.example/alice/";
const datasetDoc = root + "catalog/ds/activity.ttl";
const catalogDoc = root + "catalog/cat.ttl";
const dataUrl = root + "solid-tours/runs/activity.geojson";
const schema = "https://geojson.org/schema/FeatureCollection.json";
const privateAccess = { read: false, append: false, write: false, control: false };
let session;
let storedRecord;
const originalFetch = global.fetch;

afterEach(() => { global.fetch = originalFetch; });

beforeEach(() => {
  global.fetch = jest.fn(async url => ({ url, status: 200 }));
  jest.clearAllMocks();
  const accessByUrl = new Map();
  mockGetResourceInfoWithAcl.mockImplementation(async url => ({
    url, access: accessByUrl.get(url) || privateAccess,
  }));
  mockSaveAclFor.mockImplementation(async (resource, acl) => {
    accessByUrl.set(resource.url, acl.access);
  });
  storedRecord = '<#it> a <http://www.w3.org/ns/dcat#Dataset>.';
  mockSaveProfileDocument.mockImplementation(async (_url, _previous, document) => {
    storedRecord = await require("@inrupt/solid-client").solidDatasetAsTurtle(document);
  });
  session = {
    info: { webId: root + "profile/card#me" },
    fetch: jest.fn(async (url, options = {}) => {
      const method = options.method || "GET";
      let response;
      if (url === datasetDoc && method === "GET") {
        response = new Response(storedRecord, {
          headers: { "Content-Type": "text/turtle" },
        });
      } else if (url === catalogDoc && method === "GET") {
        response = new Response('<#it> a <http://www.w3.org/ns/dcat#Catalog>.', {
          headers: { "Content-Type": "text/turtle", ETag: '"v1"' },
        });
      } else if (url === catalogDoc && method === "PATCH") {
        response = new Response(null, { status: 204, headers: { ETag: '"v2"' } });
      } else {
        throw new Error(`Unexpected request: ${method} ${url}`);
      }
      Object.defineProperty(response, "url", { value: url });
      return response;
    }),
  };
});

const input = overrides => ({
  podRoot: root,
  datasetUrl: datasetDoc + "#it",
  identifier: "activity",
  title: "Completed tours",
  access_url_dataset: dataUrl,
  access_url_semantic_model: schema,
  file_format: "application/geo+json",
  is_public: false,
  strict_restricted_acl: true,
  ...overrides,
});

test.each([schema, "urn:example:activity-schema"])(
  "restricted dataset updates retain external schema %s without changing its ACL",
  async model => {
    await expect(updateDataset(session, input({ access_url_semantic_model: model }))).resolves.toBeUndefined();
    const document = mockSaveProfileDocument.mock.calls[0][2];
    expect(getUrlAll(getThing(document, datasetDoc + "#dist"), "http://purl.org/dc/terms/conformsTo")).toEqual([model]);
    expect(mockSaveAclFor).toHaveBeenCalledWith(
      expect.objectContaining({ url: dataUrl }),
      expect.objectContaining({ access: privateAccess }),
      { fetch: session.fetch }
    );
    expect(mockGetResourceInfoWithAcl.mock.calls.map(([url]) => url)).toEqual([
      dataUrl, dataUrl, datasetDoc, catalogDoc,
    ]);
    expect(session.fetch.mock.calls.every(([url]) => url.startsWith(root))).toBe(true);
  }
);

test("a shared local schema keeps its own visibility across both access transitions", async () => {
  const model = root + "models/activity.ttl";
  for (const is_public of [false, true]) {
    await updateDataset(session, input({ access_url_semantic_model: model, is_public }));
  }
  expect(mockGetResourceInfoWithAcl.mock.calls.map(([url]) => url)).not.toContain(model);
});

test.each(["403", "timeout"])("the form never records restricted access on ACL error %s", async message => {
  mockSaveAclFor.mockRejectedValueOnce(new Error(message));
  const form = input({ strict_restricted_acl: false });
  await expect(updateDataset(session, form)).rejects.toThrow(dataUrl);
  expect(mockSaveProfileDocument).not.toHaveBeenCalled();
  await expect(updateDataset(session, form)).resolves.toBeUndefined();
});

test("a public update conflict never opens the file", async () => {
  mockSaveProfileDocument.mockRejectedValueOnce(new Error("412"));
  await expect(updateDataset(session, input({ is_public: true }))).rejects.toThrow("412");
  expect(mockSaveAclFor).not.toHaveBeenCalled();
});

test("external data remains rejected even if the same URL is used as the schema", async () => {
  await expect(updateDataset(session, input({ access_url_dataset: schema }))).rejects.toThrow("outside the owner's Pod");
  expect(mockGetResourceInfoWithAcl.mock.calls.every(([url]) => url.startsWith(root))).toBe(true);
  expect(session.fetch).not.toHaveBeenCalledWith(catalogDoc, expect.anything());
});


test("reports failed metadata publication instead of linking an invisible dataset", async () => {
  mockSaveAclFor.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("ACL update denied"));
  await expect(updateDataset(session, input())).rejects.toThrow("ACL update denied");
  expect(mockSaveProfileDocument).toHaveBeenCalledTimes(1);
  expect(mockGetResourceInfoWithAcl.mock.calls.map(([url]) => url)).toEqual([dataUrl, dataUrl, datasetDoc]);
  expect(session.fetch.mock.calls.some(([url]) => url === catalogDoc)).toBe(false);
});

test("a private record is never opened automatically while editing", async () => {
  global.fetch.mockResolvedValueOnce({ url: datasetDoc, status: 401 });
  await expect(updateDataset(session, input())).rejects.toThrow("not publicly readable (401)");
  expect(mockSaveProfileDocument).not.toHaveBeenCalled();
  expect(mockSaveAclFor).not.toHaveBeenCalled();
  expect(session.fetch.mock.calls.some(([url]) => url === catalogDoc)).toBe(false);
});

test("an owner-readable record that fails the public check is never linked", async () => {
  global.fetch.mockResolvedValueOnce({ url: datasetDoc, status: 200 })
    .mockResolvedValueOnce({ url: datasetDoc, status: 403 });
  await expect(updateDataset(session, input())).rejects.toThrow("not publicly readable (403)");
  expect(mockSaveProfileDocument).toHaveBeenCalledTimes(1);
  expect(global.fetch).toHaveBeenCalledWith(datasetDoc, {
    method: "HEAD", headers: { Accept: "text/turtle" }, credentials: "omit",
    cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
  expect(global.fetch.mock.calls.every(([url]) => url === datasetDoc)).toBe(true);
  expect(session.fetch.mock.calls.some(([url]) => url === catalogDoc)).toBe(false);
});

test("editing a dataset retains its field model across two saves and keeps the file schema separate", async () => {
  const predicate = "http://purl.org/dc/terms/conformsTo";
  const model = root + "public/semantic/v1/activity.ttl";
  storedRecord = `<#it> a <http://www.w3.org/ns/dcat#Dataset> ; <${predicate}> <${model}> .`;
  for (const title of ["New title", "Second update"]) {
    await updateDataset(session, input({ title }));
    const doc = await require("@inrupt/solid-client").getSolidDataset(datasetDoc, { fetch: session.fetch });
    expect(getUrlAll(getThing(doc, datasetDoc + "#it"), predicate)).toEqual([model]);
    expect(getUrlAll(getThing(doc, datasetDoc + "#dist"), predicate)).toEqual([schema]);
  }
  expect(mockGetResourceInfoWithAcl.mock.calls.flat()).not.toContain(model);
});

test("the browser writer adds and replaces the selected field model without touching profiles or schemas", async () => {
  const predicate = "http://purl.org/dc/terms/conformsTo";
  const alias = "https://example.org/profile";
  const first = root + "public/semantic/v1/first.ttl";
  const next = root + "public/semantic/v1/activity.ttl";
  storedRecord = `<#it> a <http://www.w3.org/ns/dcat#Dataset> ; <${predicate}> <${alias}> .`;
  await updateDataset(session, input({ fieldModelUrl: first }));
  await updateDataset(session, input({ fieldModelUrl: next, replacesFieldModelUrl: first }));
  const document = mockSaveProfileDocument.mock.calls[1][2];
  expect(getUrlAll(getThing(document, datasetDoc + "#it"), predicate).sort()).toEqual([alias, next].sort());
  expect(getUrlAll(getThing(document, datasetDoc + "#dist"), predicate)).toEqual([schema]);
  await expect(updateDataset(session, input({ fieldModelUrl: "https://elsewhere.org/public/semantic/v1/activity.ttl" }))).rejects.toThrow("field model");
  expect(mockSaveProfileDocument).toHaveBeenCalledTimes(2);
});

test("restricted uploads cannot enter a folder with public defaults", async () => {
  const folder = root + "public/";
  mockGetResourceInfoWithAcl.mockResolvedValueOnce({url: folder, access: {...privateAccess, read: true}});
  await expect(require("./solidCatalog").assertRestrictedUploadFolder(session, folder)).rejects.toThrow("inherited public");
  expect(mockSaveAclFor).not.toHaveBeenCalled();
});

test("public API refuses to expand access for an unrelated record before any ACL write", async () => {
  await expect(updateDataset(session, input({is_public: true, strict_public_acl: true}))).rejects.toThrow("does not match");
  expect(mockSaveAclFor).not.toHaveBeenCalled();
  expect(mockSaveProfileDocument).not.toHaveBeenCalled();
});
