/** @jest-environment node */
global.crypto = require("node:crypto").webcrypto;
const mockDocuments = new Map();
let mockReceiptAcl;
jest.mock("@inrupt/solid-client", () => ({
  ...jest.requireActual("@inrupt/solid-client"),
  getSolidDataset: async url => mockDocuments.get(url),
  saveSolidDatasetAt: async (url, doc) => mockDocuments.set(url, doc),
  getResourceInfoWithAcl: async () => ({}), hasResourceAcl: () => true, getResourceAcl: () => mockReceiptAcl,
}));
const { sendAccessRequest } = require("./accessRequestState");
const { createSolidDataset, setThing, createThing, setUrl } = require("@inrupt/solid-client");
const { Parser } = require("n3");

test("a regular catalog request serializes as read-only for a single distribution without its model", async () => {
  const owner = "https://pod.example/owner/", reader = "https://pod.example/user/";
  const webId = reader + "profile/card#me", receipts = reader + "catalog-requests/";
  const ACL = "http://www.w3.org/ns/auth/acl#";
  let rule = createThing({ url: receipts + ".acl#owner" });
  for (const [k,v] of Object.entries({accessTo: receipts, mode: ACL + "Read", agent: webId})) rule = setUrl(rule, ACL + k, v);
  mockReceiptAcl = setThing(createSolidDataset(), rule);
  for (const root of [owner, reader]) {
    const doc = root + "profile/card";
    mockDocuments.set(doc, setThing(createSolidDataset(), setUrl(createThing({url: doc + "#me"}),
      "http://www.w3.org/ns/ldp#inbox", root + "inbox/")));
  }
  const fetch = jest.fn(async url => new Response(null, {status: 201, headers: {Location: url + "request"}}));
  const dataset = {identifier: "example", webid: owner + "profile/card#me", datasetUrl: owner + "catalog/ds/example.ttl#it",
    access_url_dataset: owner + "data.csv", access_url_semantic_model: owner + "schema.ttl", is_public: false};
  await sendAccessRequest({session: {info: {webId, isLoggedIn:true}, fetch}, dataset, message: "Research"});
  const [, request] = fetch.mock.calls.find(([url]) => url === owner + "inbox/");
  const triples = new Parser().parse(request.body);
  expect(triples.map(q => q.object.value)).toEqual(expect.arrayContaining([
    "https://w3id.org/solid-dataspace-manager#DatasetReadRequest", ACL + "Read", dataset.access_url_dataset,
  ]));
  expect(triples.map(q => q.object.value)).not.toContain(dataset.access_url_semantic_model);
});
