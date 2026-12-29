import { uploadNewFile, publicationError } from "./datasetPublication";

test("data files and models are create-only and a partial upload lists the saved files", async () => {
  const base = "https://pod.example/alice/";
  const fetch = jest.fn().mockResolvedValueOnce({ok: true}).mockResolvedValue({status: 412});
  const uploaded = [];
  await uploadNewFile(fetch, base, {name: "data.csv"}, "text/csv", uploaded);
  let failure;
  try { await uploadNewFile(fetch, base, {name: "schema.ttl"}, null, uploaded); }
  catch (error) { failure = error; }
  expect(failure.message).toContain("already exists");
  expect(publicationError(failure, uploaded)).toMatch(/schema.ttl[\s\S]*data.csv/);
  expect(fetch.mock.calls.map(([, options]) => options.headers["If-None-Match"])).toEqual(["*", "*"]);
  expect(uploaded).toEqual([base + "data.csv"]);
});

test("an uploaded field model is shared after saving and a failure is reported, not thrown", async () => {
  const { shareUploadedModel, unsharedModelMessage } = require("./datasetPublication");
  const session = { info: { webId: "https://pod.example/a/profile/card#me" } };
  const ensure = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("403"));
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  await expect(shareUploadedModel(ensure, session, "https://pod.example/a/model.ttl", "https://pod.example/a/")).resolves.toBe(true);
  expect(ensure).toHaveBeenCalledWith(session, "https://pod.example/a/model.ttl", { podRoot: "https://pod.example/a/" });
  await expect(shareUploadedModel(ensure, session, "https://pod.example/a/model.ttl", "")).resolves.toBe(false);
  await expect(shareUploadedModel(ensure, session, "", "")).resolves.toBe(true);
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(unsharedModelMessage(text => text, "https://pod.example/a/model.ttl")).toMatch(/not public[\s\S]*model\.ttl$/);
  warn.mockRestore();
});
