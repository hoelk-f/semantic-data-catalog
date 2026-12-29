import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../i18n";
import { session } from "../solidSession";
import { createDataset, createDatasetSeries, updateDataset, updateDatasetSeries } from "../solidCatalog";
import DatasetAddModal from "./DatasetAddModal";
import DatasetEditModal from "./DatasetEditModal";
import PodResourcePicker from "./PodResourcePicker";

jest.mock("../solidSession", () => ({
  session: { info: { isLoggedIn: true, webId: "https://pod.example/profile/card#me" }, fetch: jest.fn() },
}));
jest.mock("@inrupt/solid-client", () => ({
  getSolidDataset: async () => ({}), getThing: () => ({}), getStringNoLocale: () => "Profile name",
  getUrlAll: () => [], getUrl: () => null, getContainedResourceUrlAll: jest.fn(),
}));
jest.mock("../solidCatalog", () => ({
  loadAggregatedDatasets: async () => ({ datasets: [] }),
  writableCatalogContext: async () => ({ podRoot: "https://pod.example/" }),
  assertRestrictedUploadFolder: jest.fn(),
  currentDataVisibility: async (_, url) => url.startsWith("https://pod.example/") ? "Restricted" : "External",
  ensureCatalogStructure: jest.fn(), createDataset: jest.fn(), createDatasetSeries: jest.fn(),
  updateDataset: jest.fn(), updateDatasetSeries: jest.fn(),
}));
jest.mock("./PodContainerPicker", () => () => null);
jest.mock("./PodResourcePicker", () => ({
  __esModule: true, default: jest.fn(() => null), isTtlResource: value => value.endsWith(".ttl"),
}));

const metadata = { title: "Climate", description: "Daily readings", theme: "Weather" };
const dataset = {
  ...metadata, publisher: "City office", is_public: true, file_format: "text/csv",
  access_url_dataset: "https://pod.example/data.csv", access_url_semantic_model: "https://pod.example/model.ttl",
};
let container, root;
beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
  jest.spyOn(window, "confirm").mockReturnValue(true);
  session.fetch.mockResolvedValue({ ok: true });
  createDataset.mockImplementation(async (_, entry) => ({ datasetUrl: entry.access_url_dataset + ".ttl" }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  window.confirm.mockRestore();
  act(() => root.unmount());
  container.remove();
  delete window.__APP_CONFIG__;
  delete window._env_;
  session.info.isLoggedIn = true;
});

const renderForm = async (entry, language = "en") => {
  const Modal = entry ? DatasetEditModal : DatasetAddModal;
  await act(async () => root.render(<I18nProvider language={language}>
    <Modal dataset={entry} onClose={jest.fn()} fetchDatasets={jest.fn()} />
  </I18nProvider>));
};
const find = selector => container.querySelector(selector);
const field = name => find(`[name="${name}"]`);
const change = (input, value) => act(() => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const selectFiles = (selector, ...names) => act(() => {
  const input = find(selector);
  Object.defineProperty(input, "files", { value: names.map(name => new File(["sample"], name)) });
  input.dispatchEvent(new Event("change", { bubbles: true }));
});
const save = async () => act(async () => { find(".modal-footer button").click(); });
const expectMediaType = (input, value, manual = false) => {
  expect(input.value).toBe(value);
  expect(input.readOnly || input.disabled).toBe(!manual);
  expect(input.required).toBe(manual);
  expect(Boolean(input.labels[0].querySelector(".catalog-required-mark"))).toBe(manual);
};

test("marks the required fields and checks both files before uploading anything", async () => {
  await renderForm(null, "de");
  expect(find(".catalog-required-hint").textContent).toMatch(/Pflicht|erforderlich/i);
  expect(container.querySelectorAll(".catalog-required-mark").length).toBeGreaterThanOrEqual(5);
  for (const [name, value] of Object.entries(metadata)) {
    expect(field(name).matches('[required], [aria-required="true"]')).toBe(true);
    change(field(name), value);
  }
  expect(field("publisher")).toBeNull();
  expect(find(".pod-name").textContent).toBe("Profile name");
  await save();
  expect(find('[role="alert"]')).not.toBeNull();
  selectFiles("#dataset-upload-input", "data.csv");
  await save();
  expect(session.fetch).not.toHaveBeenCalled();
  expect(createDataset).not.toHaveBeenCalled();
  selectFiles("#model-upload-input", "model.ttl");
  await save();
  expect(createDataset).toHaveBeenCalledWith(session, expect.objectContaining({
    ...metadata, file_format: "text/csv", publisher: "Profile name",
  }));
});

test.each(Object.keys(metadata))("editing rejects whitespace-only %s and preserves the existing publisher", async name => {
  await renderForm(dataset);
  change(field(name), "   ");
  await save();
  expect(find('[role="alert"]')).not.toBeNull();
  expect(updateDataset).not.toHaveBeenCalled();
  change(field(name), metadata[name]);
  await save();
  expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({ ...metadata, publisher: dataset.publisher }));
});

test.each(["access_url_dataset", "access_url_semantic_model"])("editing checks a missing %s independently", async name => {
  await renderForm({ ...dataset, [name]: "" });
  await save();
  expect(find('[role="alert"]')).not.toBeNull();
  expect(updateDataset).not.toHaveBeenCalled();
});

test("automatic series validate the description before uploading any member", async () => {
  await renderForm();
  selectFiles("#dataset-upload-input", "jan.csv", "feb.csv");
  selectFiles("#model-upload-input", "model.ttl");
  change(field("title"), metadata.title);
  change(field("theme"), metadata.theme);
  await save();
  expect(find('[role="alert"]')).not.toBeNull();
  expect(session.fetch).not.toHaveBeenCalled();
  expect(createDatasetSeries).not.toHaveBeenCalled();
  change(field("description"), metadata.description);
  await save();
  expect(createDataset).toHaveBeenCalledTimes(2);
  expect(field("is_public").value).toBe("restricted");
  expect(createDataset.mock.calls.every(([, entry]) => !entry.is_public)).toBe(true);
  expect(window.confirm.mock.calls[0][0]).toMatch(/jan.csv.*Restricted[\s\S]*feb.csv.*Restricted/);
  expect(createDatasetSeries).toHaveBeenCalledWith(session, expect.objectContaining({...metadata, publisher: "Profile name"}));
});

test("editing a series accepts a pending theme without requiring a separate data file or model", async () => {
  const profile = { id: "tags", enabled: true, multipleThemes: true, fields: [] };
  window.__APP_CONFIG__ = { catalog: { metadataProfile: profile.id, metadataProfiles: [profile] } };
  const seriesMembers = ["https://pod.example/catalog/jan.ttl"];
  await renderForm({ ...metadata, theme: "", datasetType: "series", seriesMembers });
  await save();
  expect(find('[role="alert"]')).not.toBeNull();
  expect(updateDatasetSeries).not.toHaveBeenCalled();
  change(find(".catalog-theme-tags input"), metadata.theme);
  await save();
  expect(updateDatasetSeries).toHaveBeenCalledWith(session, expect.objectContaining({
    themeTags: [metadata.theme], seriesMembers,
  }));
});

test("links are checked before file uploads and media type is inferred from the URL path", async () => {
  await renderForm();
  for (const [name, value] of Object.entries(metadata)) change(field(name), value);
  act(() => find(".source-toggle button:last-child").click());
  const link = find(".external-link-row input");
  change(link, "no-url");
  selectFiles("#model-upload-input", "model.ttl");
  await save();
  expect(document.activeElement.dataset.required).toBe("source");
  expect(session.fetch).not.toHaveBeenCalled();
  change(link, "https://example.org/climate.csv?year=2025");
  expectMediaType(field("file_format"), "text/csv");
  expect(field("file_format").readOnly).toBe(true);
  await save();
  expect(createDataset).toHaveBeenCalledWith(session, expect.objectContaining({file_format: "text/csv"}));
});

test("only unknown sources require a manual media type, scoped to the current URL", async () => {
  await renderForm();
  expectMediaType(field("file_format"), "");
  for (const [name, value] of Object.entries(metadata)) change(field(name), value);
  act(() => find(".source-toggle button:last-child").click());
  const link = find(".external-link-row input");
  selectFiles("#model-upload-input", "model.ttl");
  change(link, "https://example.org/export");
  expectMediaType(field("file_format"), "", true);
  change(field("file_format"), "text/plain");
  change(link, "https://example.org/other.abcxyz");
  expectMediaType(field("file_format"), "", true);
  for (const invalid of ["   ", "not a media type"]) {
    change(field("file_format"), invalid);
    await save();
    expect(document.activeElement).toBe(field("file_format"));
    expect(find('[role="alert"]')).not.toBeNull();
    expect(session.fetch).not.toHaveBeenCalled();
    expect(createDataset).not.toHaveBeenCalled();
  }
  change(field("file_format"), "application/json");
  await save();
  expect(createDataset).toHaveBeenCalledWith(session, expect.objectContaining({file_format: "application/json"}));
});

test("editing an unknown source preserves the saved type until a different Pod file is selected", async () => {
  await renderForm({...dataset, access_url_dataset: "https://pod.example/export"});
  expectMediaType(field("file_format"), "text/csv", true);
  const [picker] = PodResourcePicker.mock.calls.find(([props]) => props.resourceType === "dataset");
  act(() => picker.onSelect("https://pod.example/map.geojson"));
  expectMediaType(field("file_format"), "application/geo+json");
  await save();
  expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({file_format: "application/geo+json"}));
});

test.each(["application/octet-stream", "CSV"])("unknown source with legacy type %s needs a media type", async type => {
  await renderForm({...dataset, access_url_dataset: "https://pod.example/export", file_format: type});
  expectMediaType(field("file_format"), "", true);
  await save();
  expect(document.activeElement).toBe(field("file_format"));
  expect(updateDataset).not.toHaveBeenCalled();
  change(field("file_format"), "application/json");
  await save();
  expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({file_format: "application/json"}));
});

test.each(["application/geo+json", "https://www.iana.org/assignments/media-types/application/geo+json"])(
  "an unchanged .json resource retains its more specific catalog type %s", async type => {
    await renderForm({...dataset, access_url_dataset: "https://pod.example/map.json", file_format: type});
    expectMediaType(field("file_format"), type);
    change(field("title"), "New title");
    await save();
    expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({file_format: type}));
  }
);

test("the Pod picker offers extensionless datasets but keeps control files and non-Turtle model files out", async () => {
  const Picker = jest.requireActual("./PodResourcePicker").default;
  const {getContainedResourceUrlAll} = require("@inrupt/solid-client");
  const urls = ["export", "data.unknown", "schema.ttl", "data.acl", ".meta", "catalog/entry.ttl"];
  getContainedResourceUrlAll.mockReturnValue(urls.map(name => "https://pod.example/" + name));
  const select = jest.fn();
  const render = async resourceType => act(async () => root.render(<Picker resourceType={resourceType} onSelect={select}/>));
  const rows = () => [...container.querySelectorAll(".pod-picker-file")];
  await render("dataset");
  expect(rows()).toHaveLength(3);
  act(() => rows().find(row => row.textContent.includes("export")).click());
  expect(select).toHaveBeenCalledWith("https://pod.example/export");
  await render("semanticModel");
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("schema.ttl");
});

test("mixed series resolve each member independently before uploading any file", async () => {
  await renderForm();
  selectFiles("#dataset-upload-input", "jan.csv", "feb.abcxyz", "mar");
  selectFiles("#model-upload-input", "model.ttl");
  for (const [name, value] of Object.entries(metadata)) change(field(name), value);
  const [jan, feb, mar] = container.querySelectorAll(".catalog-media-type input");
  expectMediaType(jan, "text/csv");
  expectMediaType(feb, "", true);
  expectMediaType(mar, "", true);
  change(feb, "application/json");
  await save();
  expect(document.activeElement).toBe(mar);
  expect(session.fetch).not.toHaveBeenCalled();
  expect(createDataset).not.toHaveBeenCalled();
  change(mar, "text/plain");
  await save();
  expect(createDataset.mock.calls.map(([, item]) => item.file_format)).toEqual(["text/csv", "application/json", "text/plain"]);
  expect(createDatasetSeries).toHaveBeenCalledTimes(1);
});

test("series members are required and visible as such", async () => {
  await renderForm({...metadata, datasetType: "series", seriesMembers: []});
  expect(find('[data-required="members"] .catalog-required-mark')).not.toBeNull();
  await save();
  expect(document.activeElement.dataset.required).toBe("members");
  expect(updateDatasetSeries).not.toHaveBeenCalled();
});

test("editing preserves an existing publisher and its WebID without a free-text publisher field", async () => {
  const publisherUrl = "https://pod.example/publisher#org";
  await renderForm({...dataset, publisher_url: publisherUrl});
  expect(field("publisher")).toBeNull();
  await save();
  expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({
    publisher: dataset.publisher, publisher_url: publisherUrl,
  }));
});

test.each([
  ["en", ["Title", "Description", "Theme"], ["Series Title", "Series Description", "Series Theme (IRI)"]],
  ["de", ["Titel", "Beschreibung", "Thema"], ["Titel der Reihe", "Beschreibung der Reihe", "Reihenthema (IRI)"]],
])("shows translated placeholders alongside required labels in %s", async (language, single, series) => {
  await renderForm(null, language);
  const checkFields = expected => {
    Object.keys(metadata).forEach((name, i) => {
      const input = field(name);
      expect(input.placeholder).toBe(expected[i]);
      expect(input.value).toBe("");
      expect(input.required).toBe(true);
      expect(input.labels[0].querySelector(".catalog-required-mark")).not.toBeNull();
    });
    expect(field("publisher")).toBeNull();
  };
  checkFields(single);
  selectFiles("#dataset-upload-input", "jan.csv", "feb.csv");
  checkFields(series);
});

const demo = {
  ...metadata, issued: "2026-12-16", webId: session.info.webId,
  dataFolder: "public/demo/data/", modelFolder: "public/demo/model/",
};

test("a configured presenter gets an editable draft with both Pod pickers ready and nothing selected", async () => {
  window._env_ = {CATALOG_DATASET_DEMO: demo};
  await renderForm();
  for (const key of ["title", "description", "theme", "issued"]) {
    expect(field(key).value).toBe(demo[key]);
    expect(field(key).readOnly).toBe(false);
  }
  const props = PodResourcePicker.mock.calls.map(([item]) => item);
  expect(props).toEqual(expect.arrayContaining([
    expect.objectContaining({resourceType: "dataset", initialFolder: demo.dataFolder, selectedUrls: []}),
    expect.objectContaining({resourceType: "semanticModel", initialFolder: demo.modelFolder, selectedUrl: ""}),
  ]));
  change(field("title"), "Edited by presenter");
  expect(field("title").value).toBe("Edited by presenter");
  expect(createDataset).not.toHaveBeenCalled();
  expect(session.fetch).not.toHaveBeenCalled();
});

test.each([true, false])("demo presets require both login and an exact WebID match (login %s)", async loggedIn => {
  session.info.isLoggedIn = loggedIn;
  window._env_ = {CATALOG_DATASET_DEMO: {...demo, webId: loggedIn ? demo.webId + "-other" : demo.webId}};
  await renderForm();
  for (const key of ["title", "description", "theme", "issued"]) expect(field(key).value).toBe("");
  expect(find("#dataset-upload-input")).not.toBeNull();
  expect(find("#model-upload-input")).not.toBeNull();
});

test("demo defaults never overwrite an existing dataset", async () => {
  window._env_ = {CATALOG_DATASET_DEMO: demo};
  await renderForm({...dataset, title: "Existing data", theme: "Nature"});
  expect(field("title").value).toBe("Existing data");
  expect(field("theme").value).toBe("Nature");
});

test.each([
  ["public/demo/data/", "public/demo/data/"],
  ["../other/", ""],
  ["https://other.example/", ""],
])("a picker opens only an initial folder inside the Pod (%s)", async (initialFolder, expected) => {
  const Picker = jest.requireActual("./PodResourcePicker").default;
  const {getContainedResourceUrlAll} = require("@inrupt/solid-client");
  getContainedResourceUrlAll.mockReturnValue([]);
  await act(async () => root.render(<Picker initialFolder={initialFolder}/>));
  const crumbs = [...container.querySelectorAll("button")].map(b => b.textContent.trim());
  expect(crumbs.includes("demo")).toBe(Boolean(expected));
});

test("switching to an external schema preserves a restricted file and its field model", async () => {
  const fieldModelUrl = "https://pod.example/public/semantic/v1/climate.ttl";
  await renderForm({...dataset, datasetUrl: "https://pod.example/catalog/ds/climate.ttl#it",
    is_public: false, datasetSemanticModels: [fieldModelUrl]});
  expect(field("fieldModelUrl").value).toBe(fieldModelUrl);
  act(() => container.querySelectorAll(".source-toggle")[1].querySelector("button:last-child").click());
  change(field("access_url_semantic_model"), "https://schema.example/climate.ttl");
  expect(field("is_public").value).toBe("restricted");
  await save();
  expect(updateDataset).toHaveBeenCalledWith(session, expect.objectContaining({is_public: false, fieldModelUrl}));
});

test("cancelling the public series summary leaves all files untouched", async () => {
  await renderForm();
  selectFiles("#dataset-upload-input", "jan.csv", "feb.csv");
  selectFiles("#model-upload-input", "model.ttl");
  for (const [name, value] of Object.entries(metadata)) change(field(name), value);
  act(() => {
    const access = field("is_public");
    access.value = "public";
    access.dispatchEvent(new Event("change", { bubbles: true }));
  });
  window.confirm.mockReturnValueOnce(false);
  await save();
  expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/jan.csv.*Public[\s\S]*feb.csv.*Public/));
  expect(createDataset).not.toHaveBeenCalled();
  expect(session.fetch).not.toHaveBeenCalled();
});
