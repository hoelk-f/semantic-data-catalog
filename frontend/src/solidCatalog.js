import { assertFieldModelUrl } from "./datasetPublication";
import { assertApiCatalogWritesEnabled } from "./catalogFeatures";
import { applyDatasetThemes, isMetadataTheme, normalizeThemeIri } from "./catalogMetadata";
import { DATA_SERVICE, SERVICE_LINK, SERVICE_PROFILE, SERVICE_AUTH, normalizeServiceInput } from "./apiService";
import { catalogOrigin, datasetCatalogOrigins } from "./catalogOrigin";
import { assertProfileRecord, assertProfileCatalogAddition } from "./profileValidation";
import {
  addUrl,
  createContainerAt,
  createSolidDataset,
  createThing,
  getDatetime,
  getSolidDataset,
  getSourceUrl,
  getResourceInfoWithAcl,
  getContainedResourceUrlAll,
  getPublicResourceAccess,
  getPublicDefaultAccess,
  getStringNoLocale,
  getStringWithLocaleAll,
  getThing,
  getThingAll,
  getUrl,
  getUrlAll,
  hasAccessibleAcl,
  hasResourceAcl,
  removeAll,
  removeThing,
  removeUrl,
  saveAclFor,
  saveSolidDatasetAt,
  solidDatasetAsTurtle,
  setDatetime,
  setPublicResourceAccess,
  setStringNoLocale,
  setThing,
  setUrl,
  createAclFromFallbackAcl,
  getResourceAcl,
  deleteFile,
} from "@inrupt/solid-client";
import { DCAT, DCTERMS, FOAF, LDP, RDF, VCARD } from "@inrupt/vocab-common-rdf";
import Parser from "n3/lib/N3Parser";
import Writer from "n3/lib/N3Writer";
import { saveProfileDocument, writeMetadataTurtle, profileDistributions, assertProfileDistributions } from "./profileRdf";
import { deleteCatalogDatasetDocuments } from "./catalogDeletion";
import { loadPublicCatalogCache, cachedCatalogFetch } from "./publicCatalogCache";

const CATALOG_CONTAINER = "catalog/";
const DATASET_CONTAINER = "catalog/ds/";
const SERIES_CONTAINER = "catalog/series/";
const RECORDS_CONTAINER = "catalog/records/";
const CATALOG_DOC = "catalog/cat.ttl";
const CATALOG_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const CACHE_KEY = "sdm.catalog.cache.v1";
const CACHE_TTL_MS = 0;
const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const DROP_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const safeNow = () => new Date().toISOString();
const SDP_NS = "http://purl.org/sdp/terms#";
export const LEGACY_SDP_CATALOG = "https://w3id.org/solid-dcat-profile#catalog";
export const SDP_CATALOG = `${SDP_NS}catalog`;
const SDM_NS = "https://w3id.org/solid-dataspace-manager#";
const SDM_REGISTRY_MODE = `${SDM_NS}registryMode`;
const SDM_REGISTRY = `${SDM_NS}registry`;
const SDM_PRIVATE_REGISTRY = `${SDM_NS}privateRegistry`;
const DEFAULT_REGISTRY_PRESETS = [
  {
    id: "stadt-wuppertal",
    label: "Gesundes Tal",
    url: "https://solid-community-server.tmdt.info/semanticdatacatalog/public/stadt-wuppertal",
  },
  {
    id: "dace",
    label: "DACE",
    url: "https://solid-community-server.tmdt.info/semanticdatacatalog/public/dace",
  },
  {
    id: "timberconnect",
    label: "TimberConnect",
    url: "https://solid-community-server.tmdt.info/semanticdatacatalog/public/timberconnect",
  },
  {
    id: "test",
    label: "Test",
    url: "https://solid-community-server.tmdt.info/semanticdatacatalog/public/test",
    icon: "flask",
  },
];
export const REGISTRY_PRESETS = (typeof window !== 'undefined' &&
  (window.__APP_CONFIG__?.registries || window._env_?.CATALOG_REGISTRIES)) || DEFAULT_REGISTRY_PRESETS;

const SDM_CHANGELOG = `${SDM_NS}changeLog`;
const SDM_CHANGE_EVENT = `${SDM_NS}ChangeEvent`;
const LEGACY_DCAT_CONFORMS_TO = "http://www.w3.org/ns/dcat#conformsTo";
const VCARD_HAS_URL = VCARD.hasURL || "http://www.w3.org/2006/vcard/ns#hasURL";
const VCARD_URL = VCARD.url || "http://www.w3.org/2006/vcard/ns#url";

const resolveUrl = (value, base) => {
  if (!value) return "";
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
};

const isNotFound = (err) =>
  err?.statusCode === 404 ||
  err?.status === 404 ||
  err?.response?.status === 404 ||
  err?.response?.statusCode === 404;

const stripMailto = (value) => {
  if (!value) return "";
  return value.startsWith("mailto:") ? value.replace(/^mailto:/, "") : value;
};

const getThingByTypes = (datasetDoc, types) => {
  const typeSet = new Set(types);
  return (
    getThingAll(datasetDoc).find((thing) => {
      const thingTypes = getUrlAll(thing, RDF.type);
      return thingTypes.some((type) => typeSet.has(type));
    }) || null
  );
};

const resolveDatasetThing = (datasetDoc, datasetUrl) => {
  if (!datasetDoc) return null;
  const docUrl = getDocumentUrl(datasetUrl);
  const candidates = [datasetUrl, `${docUrl}#it`];
  for (const candidate of candidates) {
    const thing = getThing(datasetDoc, candidate);
    if (thing && !getUrlAll(thing, RDF.type).includes(DCAT.CatalogRecord)) return thing;
    if (thing) {
      const topic = getUrl(thing, FOAF.primaryTopic);
      const topicThing = topic && getThing(datasetDoc, topic);
      if (topicThing) return topicThing;
    }
  }
  return (
    getThingByTypes(datasetDoc, [DCAT.Dataset, DCAT.DatasetSeries, DATA_SERVICE]) ||
    getThingAll(datasetDoc)[0] ||
    null
  );
};

const toCatalogDatasetRef = (catalogDocUrl, datasetUrl) => {
  if (!catalogDocUrl || !datasetUrl) return datasetUrl;
  try {
    const catalog = new URL(catalogDocUrl);
    const dataset = new URL(datasetUrl, catalogDocUrl);
    if (catalog.origin !== dataset.origin) return datasetUrl;
    const catalogDir = catalog.pathname.replace(/[^/]+$/, "");
    if (!dataset.pathname.startsWith(catalogDir)) return datasetUrl;
    const relPath = dataset.pathname.slice(catalogDir.length);
    return `${relPath}${dataset.search}${dataset.hash}`;
  } catch {
    return datasetUrl;
  }
};

const buildCatalogTurtle = ({
  title,
  description,
  modified,
  datasetRefs,
  recordRefs,
  contactPoint,
}) => {
  const lines = [
    "@prefix dcat: <http://www.w3.org/ns/dcat#>.",
    "@prefix dcterms: <http://purl.org/dc/terms/>.",
    "@prefix xsd: <http://www.w3.org/2001/XMLSchema#>.",
    "",
    "<#it> a dcat:Catalog ;",
    `  dcterms:title "${(title || "Solid Dataspace Catalog").replace(/\"/g, '\\"')}" ;`,
  ];

  if (description) {
    lines.push(
      `  dcterms:description "${description.replace(/\"/g, '\\"')}" ;`
    );
  }

  const modifiedValue = modified || safeNow();
  lines.push(`  dcterms:modified "${modifiedValue}"^^xsd:dateTime ;`);

  if (contactPoint) {
    lines.push(`  dcat:contactPoint <${contactPoint}> ;`);
  }

  if (datasetRefs && datasetRefs.length) {
    lines.push("  dcat:dataset");
    lines.push(`    ${datasetRefs.map((ref) => `<${ref}>`).join(" ,\n    ")} .`);
  } else if (recordRefs && recordRefs.length) {
    lines.push("  .");
  } else {
    lines.push("  .");
  }

  if (recordRefs && recordRefs.length) {
    lines.push("");
    lines.push("<#it> dcat:record");
    lines.push(`    ${recordRefs.map((ref) => `<${ref}>`).join(" ,\n    ")} .`);
  }

  return lines.join("\n");
};

const CATALOG_CAS_MAX_ATTEMPTS = 4;
const CATALOG_CONFLICT_STATUSES = new Set([409, 412]);

const responseHeader = (response, name) =>
  response?.headers && typeof response.headers.get === "function"
    ? response.headers.get(name)
    : null;

const isStrongEtag = (value) =>
  typeof value === "string" &&
  /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value.trim());

const assertExactCatalogResponse = (response, catalogDocUrl, operation) => {
  const actualUrl = response?.url;
  let expected;
  let actual;
  try {
    expected = new URL(catalogDocUrl).href;
    actual = actualUrl ? new URL(actualUrl).href : "";
  } catch {
    throw new Error(`Catalog ${operation} did not use a valid exact resource URL.`);
  }
  if (response?.redirected || actual !== expected) {
    throw new Error(`Catalog ${operation} did not use the exact resource URL.`);
  }
};

// Only the record must be discoverable. Never use the owner's session or
// follow a redirect to a sign-in page when checking the public view.
const assertPublicMetadata = async (url) => {
  const response = await globalThis.fetch(url, {
    method: "HEAD",
    headers: { Accept: "text/turtle" },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  assertExactCatalogResponse(response, url, "metadata check");
  if (response.status !== 200) {
    throw new Error(`Catalog metadata is not publicly readable (${response.status}): ${url}`);
  }
};

const parseCatalogSnapshot = (turtle, catalogDocUrl) => {
  let quads;
  try {
    quads = new Parser({ baseIRI: catalogDocUrl }).parse(turtle);
  } catch (error) {
    throw new Error("Catalog document contains invalid Turtle.", { cause: error });
  }

  const catalogResourceUrl = `${catalogDocUrl}#it`;
  const values = (predicate) =>
    quads
      .filter(
        (quad) =>
          quad.subject.value === catalogResourceUrl &&
          quad.predicate.value === predicate
      )
      .map((quad) => quad.object.value);
  const types = values(RDF.type);
  if (!types.includes(DCAT.Catalog)) {
    throw new Error("Catalog document does not contain the expected dcat:Catalog resource.");
  }

  return {
    turtle,
    title: values(DCTERMS.title)[0] || "Solid Dataspace Catalog",
    description: values(DCTERMS.description)[0] || "",
    contactPoint: values(DCAT.contactPoint)[0] || "",
    datasetRefs: Array.from(
      new Set(
        values(DCAT.dataset).map((url) =>
          toCatalogDatasetRef(catalogDocUrl, url)
        )
      )
    ),
    serviceRefs: values(SERVICE_LINK).map(url => toCatalogDatasetRef(catalogDocUrl, url)),
    recordRefs: Array.from(
      new Set(
        values(DCAT.record).map((url) =>
          toCatalogDatasetRef(catalogDocUrl, url)
        )
      )
    ),
  };
};

const readCatalogSnapshot = async (fetch, catalogDocUrl) => {
  const response = await fetch(catalogDocUrl, {
    method: "GET",
    headers: {
      Accept: "text/turtle",
      "Cache-Control": "no-store",
    },
    cache: "no-store",
    redirect: "error",
  });
  assertExactCatalogResponse(response, catalogDocUrl, "read");

  if (response.status === 404) {
    return {
      exists: false,
      etag: "",
      title: "Solid Dataspace Catalog",
      description: "",
      contactPoint: "",
      datasetRefs: [],
      recordRefs: [],
    };
  }
  if (!response.ok) {
    throw new Error(`Failed to read catalog document (${response.status}).`);
  }

  const etag = (responseHeader(response, "ETag") || "").trim();
  if (!isStrongEtag(etag)) {
    throw new Error("Catalog document is missing a strong ETag.");
  }
  const turtle = await response.text();
  return {
    exists: true,
    etag,
    ...parseCatalogSnapshot(turtle, catalogDocUrl),
  };
};

const mutateCatalogDocument = async (
  session,
  catalogDocUrl,
  mutateDatasetRefs,
  metadata = {}
) => {
  if (!session || typeof session.fetch !== "function") {
    throw new Error("An authenticated Solid session is required.");
  }

  for (let attempt = 0; attempt < CATALOG_CAS_MAX_ATTEMPTS; attempt += 1) {
    const snapshot = await readCatalogSnapshot(session.fetch, catalogDocUrl);
    const currentRefs = new Set(snapshot.datasetRefs);
    const updatedRefs = mutateDatasetRefs
      ? mutateDatasetRefs(currentRefs, snapshot)
      : currentRefs;
    const datasetRefs = Array.from(updatedRefs || currentRefs);
    let turtle = buildCatalogTurtle({
      title:
        metadata.title !== undefined
          ? metadata.title || "Solid Dataspace Catalog"
          : snapshot.title,
      description:
        metadata.description !== undefined
          ? metadata.description || ""
          : snapshot.description,
      modified: safeNow(),
      datasetRefs,
      recordRefs: snapshot.recordRefs,
      contactPoint:
        metadata.contactPoint !== undefined
          ? metadata.contactPoint || ""
          : snapshot.contactPoint,
    });

    if (snapshot.serviceRefs?.length) {
      turtle += "\n<#it> <" + SERVICE_LINK + "> " + snapshot.serviceRefs.map(ref => "<" + ref + ">").join(", ") + " .\n";
    }
    if (snapshot.exists) {
      const managed = new Set([DCTERMS.title, DCTERMS.description, DCTERMS.modified, DCAT.contactPoint, DCAT.dataset, DCAT.record, SERVICE_LINK]);
      const extras = new Parser({ baseIRI: catalogDocUrl, blankNodePrefix: "" }).parse(snapshot.turtle).filter((quad) =>
        quad.subject.value !== `${catalogDocUrl}#it` ||
        (!managed.has(quad.predicate.value) && !(quad.predicate.value === RDF.type && quad.object.value === DCAT.Catalog)));
      turtle += "\n" + new Writer({ format: "N-Triples" }).quadsToString(extras);
    }
    let response;
    try {
      response = await writeMetadataTurtle(catalogDocUrl,
        snapshot.exists ? snapshot.turtle : null, turtle, session.fetch, { etag: snapshot.etag });
    } catch (error) {
      if (CATALOG_CONFLICT_STATUSES.has(error.status)) continue;
      throw error;
    }
    if (snapshot.exists) assertExactCatalogResponse(response, catalogDocUrl, "write");
    if (response.ok) {
      return { datasetRefs, created: !snapshot.exists };
    }
    if (!CATALOG_CONFLICT_STATUSES.has(response.status)) {
      throw new Error(`Failed to write catalog document (${response.status}).`);
    }
  }

  const conflict = new Error(
    `Catalog document changed during all ${CATALOG_CAS_MAX_ATTEMPTS} write attempts.`
  );
  conflict.status = 412;
  throw conflict;
};

export const ensureCatalogDocument = async (
  session,
  catalogDocUrl,
  { title, description, contactPoint } = {}
) =>
  mutateCatalogDocument(session, catalogDocUrl, (datasetRefs) => datasetRefs, {
    title: title || "Solid Dataspace Catalog",
    description: description || "",
    contactPoint: contactPoint || "",
  });

const writeCatalogDoc = async (session, catalogDocUrl, datasetRefs) => {
  await mutateCatalogDocument(
    session,
    catalogDocUrl,
    () => new Set(datasetRefs || [])
  );
  await makePublicReadable(catalogDocUrl, session.fetch);
};

export const getPodRoot = (webId) => {
  if (!webId) return "";
  const url = new URL(webId);
  const segments = url.pathname.split("/").filter(Boolean);
  const profileIndex = segments.indexOf("profile");
  const baseSegments = profileIndex > -1 ? segments.slice(0, profileIndex) : segments;
  const basePath = baseSegments.length ? `/${baseSegments.join("/")}/` : "/";
  return `${url.origin}${basePath}`;
};

export const buildDefaultPrivateRegistry = (webId, podRoot = "") => {
  if (!webId && !podRoot) return "";
  return `${podRoot || getPodRoot(webId)}registry/`;
};

const normalizeContainerUrl = (value) => {
  if (!value) return "";
  try {
    const url = new URL(value);
    return url.href.endsWith("/") ? url.href : `${url.href}/`;
  } catch {
    return value.endsWith("/") ? value : `${value}/`;
  }
};

const getDocumentUrl = (resourceUrl) => resourceUrl.split("#")[0];

const normalizeLocaleValues = (values) => {
  if (!values) return [];
  if (Array.isArray(values)) {
    return values
      .map((value) => {
        if (typeof value === "string") return value;
        if (value && typeof value === "object") {
          return value.value || value.literal || value.literalValue || "";
        }
        return "";
      })
      .filter(Boolean);
  }
  if (typeof values === "object") {
    return Object.values(values)
      .flatMap((value) => normalizeLocaleValues(value))
      .filter(Boolean);
  }
  return [];
};

const getAnyString = (thing, predicate) => {
  if (!thing) return "";
  const noLocale = getStringNoLocale(thing, predicate);
  if (noLocale) return noLocale;
  try {
    const values = normalizeLocaleValues(getStringWithLocaleAll(thing, predicate));
    if (!values || values.length === 0) return "";
    return values[0] || "";
  } catch {
    return "";
  }
};

const safeGetUrlAll = (thing, predicate) => {
  if (!thing) return [];
  try {
    return (getUrlAll(thing, predicate) || []).filter(Boolean);
  } catch (err) {
    console.warn("Invalid URL value for predicate", predicate, err);
    return [];
  }
};

const setLocaleString = (thing, predicate, value) => {
  if (!value) return thing;
  return setStringNoLocale(thing, predicate, value);
};

const getCatalogDocUrl = (webId, podRoot = "") =>
  `${podRoot || getPodRoot(webId)}${CATALOG_DOC}`;
const getCatalogResourceUrl = (webId, podRoot = "") =>
  `${getCatalogDocUrl(webId, podRoot)}#it`;
const getSeriesDocUrl = (podRoot, identifier) =>
  `${podRoot}${SERIES_CONTAINER}${identifier}.ttl`;
const getSeriesResourceUrl = (seriesDocUrl) => `${seriesDocUrl}#it`;

export const assertCatalogDatasetDeletionTarget = (
  podRoot,
  datasetUrl,
  identifier = "",
  container = DATASET_CONTAINER
) => {
  const fail = () => {
    throw new Error(
      `Dataset URL must identify a direct ${container}{identifier}.ttl#it resource in the selected Pod.`
    );
  };

  if (
    typeof podRoot !== "string" ||
    !podRoot ||
    podRoot.trim() !== podRoot ||
    typeof datasetUrl !== "string" ||
    !datasetUrl ||
    datasetUrl.trim() !== datasetUrl
  ) {
    return fail();
  }

  let root;
  let candidate;
  try {
    root = new URL(podRoot);
    candidate = new URL(datasetUrl);
  } catch {
    return fail();
  }
  if (
    (root.protocol !== "https:" && root.protocol !== "http:") ||
    root.username ||
    root.password ||
    root.search ||
    root.hash ||
    (candidate.protocol !== "https:" && candidate.protocol !== "http:") ||
    candidate.username ||
    candidate.password ||
    candidate.search ||
    candidate.hash !== "#it"
  ) {
    return fail();
  }

  if (!root.pathname.endsWith("/")) root.pathname = `${root.pathname}/`;
  const datasetContainer = new URL(container, root);
  if (
    candidate.origin !== datasetContainer.origin ||
    !candidate.pathname.startsWith(datasetContainer.pathname)
  ) {
    return fail();
  }
  const fileName = candidate.pathname.slice(datasetContainer.pathname.length);
  if (
    !fileName ||
    fileName.includes("/") ||
    !fileName.endsWith(".ttl") ||
    !CATALOG_IDENTIFIER_PATTERN.test(fileName.slice(0, -4))
  ) {
    return fail();
  }

  const normalizedIdentifier = String(identifier || "").trim();
  if (normalizedIdentifier) {
    if (!CATALOG_IDENTIFIER_PATTERN.test(normalizedIdentifier)) return fail();
    const expected = new URL(`${normalizedIdentifier}.ttl#it`, datasetContainer).href;
    if (candidate.href !== expected) return fail();
  }
  return candidate.href;
};

const validateDatasetInput = (input) => {
  const distributions = profileDistributions(input);
  assertProfileDistributions(distributions);
  if (distributions.some(distribution => new URL(distribution.downloadURL).pathname.endsWith("/"))) {
    throw new Error("Solid containers must be cataloged as a Dataset Series.");
  }
};

const loadCache = () => ({ updatedAt: 0, catalogs: {} });
const saveCache = () => {};
const clearCache = () => {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(CACHE_KEY);
};

const ensureContainer = async (containerUrl, fetch) => {
  try {
    const res = await fetch(containerUrl, {
      method: "GET",
      headers: { Accept: "text/turtle" },
    });
    if (res.ok) return;
    if (res.status !== 404) return;
  } catch {
    // Continue and attempt creation.
  }

  try {
    await createContainerAt(containerUrl, { fetch });
  } catch (err) {
    const status = err?.statusCode || err?.response?.status;
    if (status === 409 || status === 412) {
      return;
    }
    throw err;
  }
};

// ACL changes only need HTTP metadata. Do not negotiate RDF or download the
// linked data file (CSV, gzip, video, etc.) just to read its permissions.
const getResourceWithAcl = (url, fetch) => getResourceInfoWithAcl(url, { fetch });

const getResourceAndAcl = async (url, fetch) => {
  const resource = await getResourceWithAcl(url, fetch);
  let resourceAcl;
  if (!hasResourceAcl(resource)) {
    if (!hasAccessibleAcl(resource)) {
      throw new Error("No access to ACL.");
    }
    resourceAcl = createAclFromFallbackAcl(resource);
  } else {
    resourceAcl = getResourceAcl(resource);
  }
  return { resource, resourceAcl };
};

const setPublicReadAccess = async (url, fetch, read) => {
  const { resource, resourceAcl } = await getResourceAndAcl(url, fetch);
  const updatedAcl = setPublicResourceAccess(resourceAcl, {
    read,
    append: false,
    write: false,
    control: false,
  });
  await saveAclFor(resource, updatedAcl, { fetch });
};

// Publication must fail visibly if the metadata cannot be made discoverable.
// Dataset resource permissions are handled separately by syncLinkedResourceAccess.
const makePublicReadable = (url, fetch) => setPublicReadAccess(url, fetch, true);

// A WebID can identify the person through a 303 redirect. Persist RDF changes
// at the source of the dataset so the Solid client can PATCH the right document.
const saveWebIdProfile = (webId, dataset, fetch) => {
  const target = getSourceUrl(dataset) || (webId.includes("#") ? getDocumentUrl(webId) : "");
  if (!target) throw new Error("Cannot resolve the writable Solid profile document.");
  const url = new URL(target);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Invalid Solid profile document URL.");
  }
  return saveSolidDatasetAt(url.href, dataset, { fetch });
};

const setCatalogLinkInProfile = async (webId, catalogUrl, fetch) => {
  if (!webId || !catalogUrl) return;
  const profileDocUrl = webId.split("#")[0];
  const profileDataset = await getSolidDataset(profileDocUrl, { fetch });
  let profileThing = getThing(profileDataset, webId);
  if (!profileThing) {
    profileThing = createThing({ url: webId });
  }
  profileThing = removeAll(profileThing, SDP_CATALOG);
  profileThing = removeAll(profileThing, DCAT.catalog);
  profileThing = setUrl(profileThing, SDP_CATALOG, catalogUrl);
  // Keep older deployed applications able to discover the same catalog.
  profileThing = setUrl(profileThing, LEGACY_SDP_CATALOG, catalogUrl);
  const updatedProfile = setThing(profileDataset, profileThing);
  await saveWebIdProfile(webId, updatedProfile, fetch);
};

export const loadRegistryConfig = async (webId, fetch, { podRoot = "", onLoadError } = {}) => {
  if (!webId || !fetch) {
    return { mode: "research", registries: [], privateRegistry: "" };
  }
  const profileDocUrl = webId.split("#")[0];
  try {
    const profileDataset = await getSolidDataset(profileDocUrl, { fetch });
    const profileThing = getThing(profileDataset, webId);
    const mode = (getStringNoLocale(profileThing, SDM_REGISTRY_MODE) || "research").toLowerCase();
    const registries = (getUrlAll(profileThing, SDM_REGISTRY) || [])
      .filter(Boolean)
      .map((url) => url.replace(/\/+$/, ""));
    const privateRegistry =
      getUrl(profileThing, SDM_PRIVATE_REGISTRY) ||
      buildDefaultPrivateRegistry(webId, podRoot);
    return {
      mode: mode === "private" ? "private" : "research",
      registries,
      privateRegistry,
    };
  } catch (err) {
    console.warn("Failed to load registry config from profile:", err);
    onLoadError?.(err);
    return {
      mode: "research",
      registries: [],
      privateRegistry: buildDefaultPrivateRegistry(webId, podRoot),
    };
  }
};

export const saveRegistryConfig = async (
  webId,
  fetch,
  config,
  { podRoot = "" } = {}
) => {
  if (!webId || !fetch) return;
  const profileDocUrl = webId.split("#")[0];
  const profileDataset = await getSolidDataset(profileDocUrl, { fetch });
  let profileThing = getThing(profileDataset, webId);
  if (!profileThing) {
    profileThing = createThing({ url: webId });
  }

  const mode = config?.mode === "private" ? "private" : "research";
  const registries = (config?.registries || [])
    .filter(Boolean)
    .map((url) => url.replace(/\/+$/, ""));
  const privateRegistry =
    config?.privateRegistry || buildDefaultPrivateRegistry(webId, podRoot);

  profileThing = removeAll(profileThing, SDM_REGISTRY_MODE);
  profileThing = setStringNoLocale(profileThing, SDM_REGISTRY_MODE, mode);
  profileThing = removeAll(profileThing, SDM_REGISTRY);
  registries.forEach((url) => {
    profileThing = addUrl(profileThing, SDM_REGISTRY, url);
  });
  profileThing = removeAll(profileThing, SDM_PRIVATE_REGISTRY);
  if (privateRegistry) {
    profileThing = setUrl(profileThing, SDM_PRIVATE_REGISTRY, privateRegistry);
  }

  const updatedProfile = setThing(profileDataset, profileThing);
  await saveWebIdProfile(webId, updatedProfile, fetch);
};

const ensureRegistryContainer = async (containerUrl, fetch) => {
  await ensureContainer(containerUrl, fetch);
  await makePublicReadable(containerUrl, fetch);
};

export const ensurePrivateRegistryContainer = async (
  webId,
  fetch,
  privateRegistryUrl,
  { podRoot = "" } = {}
) => {
  if (!webId || !fetch) return "";
  const target =
    normalizeContainerUrl(
      privateRegistryUrl || buildDefaultPrivateRegistry(webId, podRoot)
    );
  if (!target) return "";
  await ensureRegistryContainer(target, fetch);
  return target;
};

const resolveRegistryConfig = async (webId, fetch, override, podRoot = "") => {
  const base = override || (await loadRegistryConfig(webId, fetch, { podRoot }));
  const mode = base?.mode === "private" ? "private" : "research";
  const registries = (base?.registries || []).filter(Boolean);
  const privateRegistry =
    base?.privateRegistry || buildDefaultPrivateRegistry(webId, podRoot);
  return { mode, registries, privateRegistry };
};

const registerWebIdInRegistryContainer = async (
  containerUrl,
  fetch,
  memberWebId,
  { allowCreate } = {}
) => {
  const normalizedUrl = normalizeContainerUrl(containerUrl);
  if (!normalizedUrl || !memberWebId) return;

  if (allowCreate) {
    await ensureRegistryContainer(normalizedUrl, fetch);
  }

  const containerDataset = await getSolidDataset(normalizedUrl, { fetch });
  const resources = getContainedResourceUrlAll(containerDataset);
  for (const resourceUrl of resources) {
    try {
      const memberDataset = await getSolidDataset(resourceUrl, { fetch });
      const memberThing =
        getThing(memberDataset, `${resourceUrl}#it`) || getThingAll(memberDataset)[0];
        const existingWebId = memberThing ? getUrl(memberThing, FOAF.member) : "";
        if (existingWebId === memberWebId) return;
    } catch {
      // Ignore malformed entries.
    }
  }

  const turtle = [
    "@prefix foaf: <http://xmlns.com/foaf/0.1/>.",
    "@prefix dcterms: <http://purl.org/dc/terms/>.",
    "",
    "<#it> a foaf:Group ;",
    `  foaf:member <${memberWebId}> ;`,
    `  dcterms:modified "${new Date().toISOString()}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`,
    "",
  ].join("\n");

  const res = await fetch(normalizedUrl, {
    method: "POST",
    headers: {
      "Content-Type": "text/turtle",
      "Slug": `member-${encodeURIComponent(memberWebId)}`,
    },
    body: turtle,
  });
  if (!res.ok) {
    throw new Error(`Failed to write registry (${normalizedUrl}): ${res.status}`);
  }
};

const registerWebIdInRegistries = async (
  webId,
  fetch,
  registryConfig,
  podRoot = ""
) => {
  if (!webId) return;
  const config = await resolveRegistryConfig(webId, fetch, registryConfig, podRoot);
  let containers = [];
  let allowCreate = false;

  if (config.mode === "private") {
    allowCreate = true;
    containers = [config.privateRegistry];
  } else {
    containers = config.registries;
  }

  const normalized = Array.from(
    new Set(containers.map(normalizeContainerUrl).filter(Boolean))
  );
  if (!normalized.length) return;

  for (const containerUrl of normalized) {
    try {
      await registerWebIdInRegistryContainer(containerUrl, fetch, webId, { allowCreate });
    } catch (err) {
      throw new Error(
        `Failed to access registry (${containerUrl}): ${err?.message || err}`
      );
    }
  }
};

export const loadRegistryMembersFromContainer = async (containerUrl, fetch, { onLoadError } = {}) => {
  const normalizedUrl = normalizeContainerUrl(containerUrl);
  if (!normalizedUrl || !fetch) return [];
  try {
    const containerDataset = await getSolidDataset(normalizedUrl, { fetch });
    const resourceUrls = getContainedResourceUrlAll(containerDataset);
    const members = new Set();
    for (const resourceUrl of resourceUrls) {
      try {
        const memberDataset = await getSolidDataset(resourceUrl, { fetch });
        const memberThing =
          getThing(memberDataset, `${resourceUrl}#it`) || getThingAll(memberDataset)[0];
        const memberWebId = memberThing ? getUrl(memberThing, FOAF.member) : "";
        if (memberWebId) members.add(memberWebId);
      } catch (error) {
        onLoadError?.(error);
      }
    }
    return Array.from(members);
  } catch (err) {
    const status = err?.statusCode || err?.response?.status;
    onLoadError?.(err);
    if (status === 404) return [];
    console.warn("Failed to load registry container", normalizedUrl, err);
    return [];
  }
};

export const syncRegistryMembersInContainer = async (
  containerUrl,
  fetch,
  members,
  { allowCreate } = {}
) => {
  const normalizedUrl = normalizeContainerUrl(containerUrl);
  if (!normalizedUrl || !fetch) return;
  const cleanedMembers = Array.from(
    new Set((members || []).map((m) => (m || "").trim()).filter(Boolean))
  );

  if (allowCreate) {
    await ensureRegistryContainer(normalizedUrl, fetch);
  }

  const containerDataset = await getSolidDataset(normalizedUrl, { fetch });
  const resourceUrls = getContainedResourceUrlAll(containerDataset);
  const existing = new Map();
  for (const resourceUrl of resourceUrls) {
    try {
      const memberDataset = await getSolidDataset(resourceUrl, { fetch });
      const memberThing =
        getThing(memberDataset, `${resourceUrl}#it`) || getThingAll(memberDataset)[0];
      const memberWebId = memberThing ? getUrl(memberThing, FOAF.member) : "";
      if (memberWebId) {
        existing.set(memberWebId, resourceUrl);
      }
    } catch {
      // Ignore malformed entries.
    }
  }

  for (const [memberWebId, resourceUrl] of existing.entries()) {
    if (!cleanedMembers.includes(memberWebId)) {
      await deleteFile(resourceUrl, { fetch });
      existing.delete(memberWebId);
    }
  }

  for (const memberWebId of cleanedMembers) {
    if (!existing.has(memberWebId)) {
      await registerWebIdInRegistryContainer(normalizedUrl, fetch, memberWebId, { allowCreate });
    }
  }
};

export const ensureCatalogStructure = async (
  session,
  { title, description, registryConfig, podRoot: podRootOverride, catalogUrl: explicitCatalog } = {}
) => {
  if (!session?.info?.webId) {
    throw new Error("No Solid WebID available.");
  }
  const webId = session.info.webId;
  const podRoot = podRootOverride || getPodRoot(webId);
  const fetch = session.fetch;

  await ensureContainer(`${podRoot}${CATALOG_CONTAINER}`, fetch);
  await ensureContainer(`${podRoot}${DATASET_CONTAINER}`, fetch);
  await ensureContainer(`${podRoot}${SERIES_CONTAINER}`, fetch);
  await ensureContainer(`${podRoot}${RECORDS_CONTAINER}`, fetch);

  // Legacy local registry.ttl is no longer used.

  const catalogResourceUrl = explicitCatalog || getCatalogResourceUrl(webId, podRoot);
  const catalogDocUrl = getDocumentUrl(catalogResourceUrl);

  await ensureCatalogDocument(session, catalogDocUrl, {
    title: title || "Solid Dataspace Catalog",
    description: description || "",
    contactPoint: webId,
  });

  await makePublicReadable(catalogDocUrl, fetch);
  await makePublicReadable(`${podRoot}${CATALOG_CONTAINER}`, fetch);
  await makePublicReadable(`${podRoot}${DATASET_CONTAINER}`, fetch);
  await makePublicReadable(`${podRoot}${SERIES_CONTAINER}`, fetch);
  await makePublicReadable(`${podRoot}${RECORDS_CONTAINER}`, fetch);

  await setCatalogLinkInProfile(webId, catalogResourceUrl, fetch);
  await registerWebIdInRegistries(webId, fetch, registryConfig, podRoot);

  return {
    catalogDocUrl,
    catalogUrl: catalogResourceUrl,
  };
};

const deleteResourcesInContainer = async (containerUrl, fetch) => {
  try {
    const containerDataset = await getSolidDataset(containerUrl, { fetch });
    const resourceUrls = getContainedResourceUrlAll(containerDataset);
    for (const resourceUrl of resourceUrls) {
      try {
        await deleteFile(resourceUrl, { fetch });
      } catch (err) {
        console.warn("Failed to delete resource", resourceUrl, err);
      }
    }
  } catch (err) {
    const status = err?.statusCode || err?.response?.status;
    if (status === 404) return;
    console.warn("Failed to read container", containerUrl, err);
  }
};

export const resetCatalog = async (session, { registryConfig } = {}) => {
  if (!session?.info?.webId) {
    throw new Error("No Solid WebID available.");
  }
  await ensureCatalogStructure(session, { registryConfig });
  const webId = session.info.webId;
  const podRoot = getPodRoot(webId);
  const fetch = session.fetch;

  await deleteResourcesInContainer(`${podRoot}${DATASET_CONTAINER}`, fetch);
  await deleteResourcesInContainer(`${podRoot}${SERIES_CONTAINER}`, fetch);
  await deleteResourcesInContainer(`${podRoot}${RECORDS_CONTAINER}`, fetch);

  await writeCatalogDoc(session, getCatalogDocUrl(webId), []);
  clearCache();
};

export const resolveCatalogContextFromWebId = async (webId, fetch, knownCatalogUrl = "", { forWrite = false } = {}) => {
  const fallback = knownCatalogUrl || getCatalogResourceUrl(webId);
  if (!webId || !fetch) return catalogOrigin(fallback);
  try {
    const profileDoc = await getSolidDataset(webId.split("#")[0], { fetch });
    const profile = getThing(profileDoc, webId);
    const storageRoots = profile ? safeGetUrlAll(profile, "http://www.w3.org/ns/pim/space#storage") : [];
    const profileCatalog = profile && (getUrl(profile, SDP_CATALOG) || getUrl(profile, LEGACY_SDP_CATALOG) || getUrl(profile, DCAT.catalog));
    if (forWrite && !storageRoots.length && !profileCatalog && !new URL(webId).pathname.includes('/profile/')) {
      throw new Error("The WebID profile does not identify a writable Pod.");
    }
    const catalogUrl = knownCatalogUrl || profileCatalog || (storageRoots[0] ? `${storageRoots[0].replace(/\/+$/, "")}/${CATALOG_DOC}#it` : fallback);
    return catalogOrigin(catalogUrl, storageRoots);
  } catch (err) {
    if (forWrite) throw err;
    console.warn("Failed to resolve catalog provenance from profile:", err);
    return catalogOrigin(fallback);
  }
};

export async function writableCatalogContext(session) {
  const context = await resolveCatalogContextFromWebId(session.info.webId, session.fetch, "", { forWrite: true });
  if (!context?.podRoot || !context.catalogUrl) throw new Error("The WebID profile does not identify a writable catalog.");
  return context;
}

export const resolveCatalogUrlFromWebId = async (webId, fetch) =>
  (await resolveCatalogContextFromWebId(webId, fetch))?.catalogUrl || getCatalogResourceUrl(webId);

const loadRegistryMembers = async (webId, fetch, { podRoot = "", onLoadError } = {}) => {
  const members = new Set();
  if (webId) members.add(webId);

  const config = await loadRegistryConfig(webId, fetch, { podRoot, onLoadError });
  let containers = [];
  if (config.mode === "private") {
    containers = [config.privateRegistry];
  } else {
    containers = config.registries || [];
  }

  const normalized = Array.from(
    new Set(containers.map(normalizeContainerUrl).filter(Boolean))
  );
  if (!normalized.length) return Array.from(members);

  for (const containerUrl of normalized) {
    try {
      const containerDataset = await getSolidDataset(containerUrl, { fetch });
      const resourceUrls = getContainedResourceUrlAll(containerDataset);
      for (const resourceUrl of resourceUrls) {
        try {
          const memberDataset = await getSolidDataset(resourceUrl, { fetch });
          const memberThing =
            getThing(memberDataset, `${resourceUrl}#it`) || getThingAll(memberDataset)[0];
          const memberWebId = memberThing ? getUrl(memberThing, FOAF.member) : "";
          if (memberWebId) members.add(memberWebId);
        } catch (error) {
          onLoadError?.(error);
        }
      }
    } catch (err) {
      console.warn("Failed to load registry container:", containerUrl, err);
      onLoadError?.(err);
    }
  }

  return Array.from(members);
};

export const parseDatasetFromDoc = (datasetDoc, datasetUrl) => {
  const datasetThing = resolveDatasetThing(datasetDoc, datasetUrl);
  if (!datasetThing) return null;

  const baseIri =
    datasetDoc?.internal_resourceInfo?.sourceIri || getDocumentUrl(datasetUrl);

  const identifier = getStringNoLocale(datasetThing, DCTERMS.identifier) || datasetUrl;
  const types = getUrlAll(datasetThing, RDF.type) || [];
  const seriesMembersRaw = safeGetUrlAll(datasetThing, DCAT_SERIES_MEMBER);
  const isService = types.includes(DATA_SERVICE);
  const isSeries =
    types.includes(DCAT_DATASET_SERIES) ||
    types.includes(DCAT.DatasetSeries) ||
    types.includes("http://www.w3.org/ns/dcat#DatasetSeries") ||
    seriesMembersRaw.length > 0;
  // Cards and detail views provide display fallbacks. Keep an absent title empty in the editor.
  const title = getAnyString(datasetThing, DCTERMS.title) || "";
  const description = getAnyString(datasetThing, DCTERMS.description) || "";
  const issued = getDatetime(datasetThing, DCTERMS.issued);
  const modified = getDatetime(datasetThing, DCTERMS.modified);
  const publisherLiteral = getAnyString(datasetThing, DCTERMS.publisher) || "";
  const publisherRef = getUrl(datasetThing, DCTERMS.publisher) || "";
  let publisher = publisherLiteral;
  if (!publisher && publisherRef) {
    const publisherThing = getThing(datasetDoc, publisherRef);
    if (publisherThing) {
      publisher =
        getAnyString(publisherThing, FOAF.name) ||
        getAnyString(publisherThing, VCARD.fn) ||
        getAnyString(publisherThing, DCTERMS.title) ||
        "";
    }
  }
  if (!publisher) publisher = publisherRef;
  const creator = getUrl(datasetThing, DCTERMS.creator) || "";
  let theme =
    getStringNoLocale(datasetThing, DCAT.theme) || safeGetUrlAll(datasetThing, DCAT.theme).find(value => !isMetadataTheme(value)) || "";
  if (!theme) {
    theme = getAnyString(datasetThing, DCAT.theme) || "";
  }
  const accessRights = getStringNoLocale(datasetThing, DCTERMS.accessRights) || "";

  const contactRef = getUrl(datasetThing, DCAT.contactPoint) || "";
  const contactLiteral =
    getStringNoLocale(datasetThing, DCAT.contactPoint) ||
    getAnyString(datasetThing, DCAT.contactPoint) ||
    "";
  let contact = stripMailto(contactLiteral);
  let contactType = contact
    ? contactLiteral.startsWith("mailto:") || contact.includes("@")
      ? "email"
      : isValidUrl(contact)
        ? "url"
        : "text"
    : "";
  if (!contact && contactRef) {
    const contactThing = getThing(datasetDoc, contactRef);
    if (contactThing) {
      const mailto =
        getUrl(contactThing, VCARD.hasEmail) ||
        getUrl(contactThing, VCARD.value) ||
        getStringNoLocale(contactThing, VCARD.hasEmail) ||
        getStringNoLocale(contactThing, VCARD.value) ||
        getUrl(contactThing, FOAF.mbox) ||
        getStringNoLocale(contactThing, FOAF.mbox) ||
        "";
      if (mailto) {
        contact = stripMailto(mailto);
        contactType = "email";
      } else {
        const contactUrl =
          getUrl(contactThing, VCARD_HAS_URL) || getUrl(contactThing, VCARD_URL) || "";
        if (contactUrl) {
          contact = contactUrl;
          contactType = "url";
        } else {
          contact = getAnyString(contactThing, VCARD.fn) || "";
          contactType = contact ? "text" : "";
        }
      }
    } else if (isValidUrl(contactRef)) {
      contact = contactRef;
      contactType = "url";
    }
  }

  const datasetSemanticModels = safeGetUrlAll(datasetThing, DCTERMS.conformsTo);
  const legacyModels = [
    ...datasetSemanticModels,
    ...safeGetUrlAll(datasetThing, LEGACY_DCAT_CONFORMS_TO),
  ];
  const distributions = safeGetUrlAll(datasetThing, DCAT.distribution).map((url) => {
    const distributionUrl = resolveUrl(url, baseIri);
    const thing = getThing(datasetDoc, distributionUrl) || getThing(datasetDoc, url);
    if (!thing) return null;
    const downloadURL = getUrl(thing, DCAT.downloadURL) || "";
    const accessURL = getUrl(thing, DCAT.accessURL) || "";
    const conformsTo = safeGetUrlAll(thing, DCTERMS.conformsTo);
    return {
      url: distributionUrl,
      downloadURL: downloadURL ? resolveUrl(downloadURL, baseIri) : "",
      accessURL: accessURL ? resolveUrl(accessURL, baseIri) : "",
      mediaType: getUrl(thing, DCAT.mediaType) || getStringNoLocale(thing, DCAT.mediaType) ||
        getAnyString(thing, DCTERMS.format) || getUrl(thing, DCTERMS.format) || "",
      conformsTo: [...new Set(conformsTo.length ? conformsTo : legacyModels)],
    };
  }).filter(Boolean);
  const primaryDistribution = distributions.find((item) => item.downloadURL || item.accessURL);
  const accessUrlDataset = primaryDistribution?.downloadURL || primaryDistribution?.accessURL || "";
  const semanticModels = [...new Set(distributions.flatMap((item) => item.conformsTo).concat(legacyModels))];
  const accessUrlModel = primaryDistribution?.conformsTo?.[0] || semanticModels[0] || "";
  const fileFormat = primaryDistribution?.mediaType || "";
  const distributionAccessType = !primaryDistribution || primaryDistribution.downloadURL ? "download" : "access";

  const isPublic = (accessRights || "").toLowerCase() === "public";
  const seriesMembers = isSeries ? seriesMembersRaw : [];
  const inSeries = safeGetUrlAll(datasetThing, DCAT_IN_SERIES);

  return {
    identifier,
    title,
    description,
    issued: issued ? issued.toISOString() : "",
    modified: modified ? modified.toISOString() : "",
    publisher,
    publisher_url: publisherRef,
    contact_point: contact,
    contact_point_type: contactType,
    access_url_dataset: accessUrlDataset,
    access_url_semantic_model: accessUrlModel,
    distributions,
    datasetSemanticModels,
    semanticModels,
    file_format: fileFormat,
    distribution_access_type: distributionAccessType,
    theme,
    themes: safeGetUrlAll(datasetThing, DCAT.theme),
    is_public: isPublic,
    webid: creator,
    datasetUrl,
    datasetType: isService ? "service" : isSeries ? "series" : "dataset",
    ...(isService ? {endpointURL: getUrl(datasetThing, "http://www.w3.org/ns/dcat#endpointURL") || "", endpointDescription: getUrl(datasetThing, "http://www.w3.org/ns/dcat#endpointDescription") || "", authentication: getStringNoLocale(datasetThing, SERVICE_AUTH) || "public", servesDataset: safeGetUrlAll(datasetThing, "http://www.w3.org/ns/dcat#servesDataset")} : {}),
    seriesMembers,
    inSeries,
  };
};

export const loadCatalogDatasets = async (catalogUrl, fetch, onLoadError) => {
  const documents = new Map();
  const visited = new Set();
  const datasets = new Map();
  const reportedFailures = new Set();
  const read = (url) => {
    const docUrl = getDocumentUrl(url);
    if (!documents.has(docUrl)) {
      if (documents.size >= 1000) throw new Error("Catalog metadata document limit reached.");
      documents.set(docUrl, getSolidDataset(docUrl, { fetch }));
    }
    return documents.get(docUrl);
  };
  let pending = [catalogUrl];
  while (pending.length) {
    const next = [];
    await Promise.all(pending.map(async (url) => {
      if (visited.has(url)) return;
      visited.add(url);
      try {
        let doc = await read(url);
        const thing = getThing(doc, url) || getThingByTypes(doc, [DCAT.Catalog, DCAT.CatalogRecord, DCAT.Dataset, DCAT.DatasetSeries, DATA_SERVICE]);
        if (!thing) return;
        const types = getUrlAll(thing, RDF.type);
        if (url === catalogUrl || types.includes(DCAT.Catalog)) {
          next.push(...safeGetUrlAll(thing, DCAT.dataset), ...safeGetUrlAll(thing, DCAT.record), ...safeGetUrlAll(thing, SERVICE_LINK),
            ...safeGetUrlAll(thing, "http://www.w3.org/ns/dcat#datasetSeries"));
          return;
        }
        if (types.includes(DCAT.CatalogRecord)) {
          next.push(...safeGetUrlAll(thing, FOAF.primaryTopic));
          return;
        }
        // Distribution descriptions are metadata. Never fetch downloadURL,
        // accessURL or conformsTo targets during catalog discovery.
        for (const distribution of safeGetUrlAll(thing, DCAT.distribution)) {
          if (!getThing(doc, distribution)) {
            const distributionDoc = await read(distribution);
            getThingAll(distributionDoc).forEach((item) => { doc = setThing(doc, item); });
          }
        }
        const dataset = parseDatasetFromDoc(doc, thing.url);
        if (dataset) datasets.set(dataset.datasetUrl, { ...dataset, catalogUrl, catalogOrigins: [catalogOrigin(catalogUrl)].filter(Boolean) });
        next.push(...safeGetUrlAll(thing, DCAT_SERIES_MEMBER));
      } catch (err) {
        const isCatalog = url === catalogUrl;
        const docUrl = getDocumentUrl(url);
        const status = err?.statusCode || err?.response?.status;
        // Private records may be linked by a public catalog. Respect their ACLs;
        // a rejected record is not a failed login or a broken registry.
        if (!isCatalog && status === 403) return;
        // dcat:record and dcat:dataset can point at the same failed document.
        if (!reportedFailures.has(docUrl)) {
          reportedFailures.add(docUrl);
          console.warn("Catalog metadata unavailable", docUrl, status || err?.message);
          onLoadError?.(err, { stage: isCatalog ? "catalog" : "dataset" });
        }
        if (isCatalog) throw err;
      }
    }));
    pending = [...new Set(next)].filter((url) => !visited.has(url));
  }
  return [...datasets.values()];
};

const mergeDatasets = (lists) => {
  const map = new Map();
  lists.flat().forEach((dataset) => {
    if (!dataset) return;
    const key =
      dataset.datasetUrl ||
      `${dataset.catalogUrl || "unknown-catalog"}::${dataset.identifier || ""}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, dataset);
      return;
    }
    const existingModified = existing.modified ? new Date(existing.modified).getTime() : 0;
    const nextModified = dataset.modified ? new Date(dataset.modified).getTime() : 0;
    const origins = datasetCatalogOrigins({ catalogOrigins: [...datasetCatalogOrigins(existing), ...datasetCatalogOrigins(dataset)] });
    map.set(key, { ...(nextModified >= existingModified ? dataset : existing), catalogOrigins: origins });
  });
  return Array.from(map.values());
};

export const loadAggregatedDatasets = async (
  session,
  fetchOverride,
  { researchRegistries, registryUrl, requireEnrollment = false, onLoadError, usePublicCache = false, personalOnly = false } = {}
) => {
  const webId = session?.info?.webId || "";
  // Traverse only the signed-in user's catalog, never their registry members.
  if (personalOnly && (!session?.info?.isLoggedIn || !webId)) return { datasets: [], catalogs: [] };
  let fetch =
    fetchOverride ||
    session?.fetch ||
    (typeof window !== "undefined" ? window.fetch.bind(window) : fetchOverride);
  if (!fetch) return { datasets: [], catalogs: [] };

  let snapshots = [];
  if (requireEnrollment && !personalOnly) {
    if (!webId || !session?.info?.isLoggedIn || !registryUrl) return { datasets: [], catalogs: [] };
    let failed = false;
    const config = await loadRegistryConfig(webId, fetch, { onLoadError: (error) => { failed = true; onLoadError?.(error); } });
    const enrolled = (config.mode === 'private' ? [config.privateRegistry] : config.registries || []).map(normalizeContainerUrl);
    if (failed) throw new Error('Registry enrollment could not be loaded.');
    if (!enrolled.includes(normalizeContainerUrl(registryUrl))) throw new Error('The selected registry is not enrolled.');
    researchRegistries = [normalizeContainerUrl(registryUrl)];
  }
  let selectedRegistries = registryUrl ? [normalizeContainerUrl(registryUrl)] : researchRegistries;
  if (usePublicCache && !personalOnly) {
    if (!Array.isArray(selectedRegistries)) {
      const registryConfig = await loadRegistryConfig(webId, fetch, { onLoadError });
      if (registryConfig.mode !== "private") selectedRegistries = registryConfig.registries;
    }
    if (Array.isArray(selectedRegistries)) snapshots = await loadPublicCatalogCache(selectedRegistries);
  }
  const cachedMembers = new Map(snapshots.filter((s) => s.discoveryComplete).map((s) => [s.registryUrl, s.members]));
  const cachedCatalogs = new Map(snapshots.flatMap((s) => s.members.map((m) => [m.webId, m.catalogUrl])));
  let registryMembers;
  if (personalOnly) {
    registryMembers = [webId];
  } else if (Array.isArray(selectedRegistries)) {
    const membersByRegistry = await Promise.all(
      selectedRegistries.map((registryUrl) =>
        cachedMembers.get(normalizeContainerUrl(registryUrl))?.map((m) => m.webId) ||
        loadRegistryMembersFromContainer(registryUrl, fetch, { onLoadError })
      )
    );
    registryMembers = Array.from(
      new Set(
        membersByRegistry
          .flat()
          .filter((memberWebId) => {
            try {
              const url = new URL(memberWebId);
              return (
                (url.protocol === "https:" || url.protocol === "http:") &&
                !url.username &&
                !url.password &&
                !url.search
              );
            } catch {
              return false;
            }
          })
      )
    );
    // An explicit host registry is complete: do not add the viewer's own Pod
    // unless their WebID is actually a member of this registry.
    if (!registryUrl && !Array.isArray(researchRegistries) && webId && !registryMembers.includes(webId)) registryMembers.push(webId);
  } else {
    registryMembers = await loadRegistryMembers(webId, fetch, { onLoadError });
  }
  const catalogContexts = await Promise.all(registryMembers.map(member =>
    resolveCatalogContextFromWebId(member, fetch, member !== webId ? cachedCatalogs.get(member) || "" : "")));
  const catalogUrls = catalogContexts.map(context => context?.catalogUrl || "");
  const origins = new Map(catalogContexts.filter(Boolean).map(context => [context.catalogUrl, context]));
  if (snapshots.length) {
    const ownIndex = registryMembers.indexOf(webId);
    fetch = cachedCatalogFetch(snapshots, fetch, { ownCatalogUrl: catalogUrls[ownIndex], isLoggedIn: Boolean(session?.info?.isLoggedIn) });
  }
  const uniqueCatalogUrls = Array.from(
    new Set(
      catalogUrls.filter((catalogUrl) => {
        if (!catalogUrl) return false;
        try {
          const url = new URL(catalogUrl);
          return (
            (url.protocol === "https:" || url.protocol === "http:") &&
            !url.username &&
            !url.password &&
            !url.search
          );
        } catch {
          return false;
        }
      })
    )
  );

  const cache = loadCache();
  const now = Date.now();
  const useCacheOnly = now - cache.updatedAt < CACHE_TTL_MS;
  const results = [];
  const updatedCache = { ...cache, catalogs: { ...cache.catalogs } };

  const fetchCatalog = async (catalogUrl) => {
    try {
      const datasets = await loadCatalogDatasets(catalogUrl, fetch, onLoadError);
      updatedCache.catalogs[catalogUrl] = {
        datasets,
        lastSuccess: now,
      };
      return { datasets, lastSuccess: now, failed: false };
    } catch (err) {
      console.warn("Catalog load failed", catalogUrl, err);
      onLoadError?.(err, { stage: "catalog" });
      const cached = cache.catalogs[catalogUrl];
      if (cached?.datasets) {
        return { datasets: cached.datasets, lastSuccess: cached.lastSuccess || 0, failed: true };
      }
      return { datasets: [], lastSuccess: 0, failed: true };
    }
  };

  for (const catalogUrl of uniqueCatalogUrls) {
    if (useCacheOnly && cache.catalogs[catalogUrl]) {
      results.push({
        catalogUrl,
        datasets: cache.catalogs[catalogUrl].datasets || [],
        lastSuccess: cache.catalogs[catalogUrl].lastSuccess || 0,
        failed: false,
      });
      continue;
    }
    const catalogResult = await fetchCatalog(catalogUrl);
    results.push({ catalogUrl, ...catalogResult });
  }

  updatedCache.updatedAt = now;
  saveCache(updatedCache);

  const annotated = results.flatMap((result) => {
    const lastSeen = result.lastSuccess || 0;
    const age = now - lastSeen;
    if (lastSeen && age > DROP_AFTER_MS) {
      return [];
    }
    const stale = lastSeen && age > STALE_AFTER_MS;
    return (result.datasets || []).map((dataset) => ({
      ...dataset,
      catalogUrl: result.catalogUrl,
      catalogOrigins: [origins.get(result.catalogUrl) || catalogOrigin(result.catalogUrl)].filter(Boolean),
      lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : "",
      isStale: Boolean(stale),
    }));
  });

  return {
    datasets: mergeDatasets(annotated),
    catalogs: uniqueCatalogUrls,
  };
};

const DCAT_DATASET_SERIES = "http://www.w3.org/ns/dcat#DatasetSeries";
const DCAT_SERIES_MEMBER = DCAT.seriesMember || "http://www.w3.org/ns/dcat#seriesMember";
const DCAT_IN_SERIES = DCAT.inSeries || "http://www.w3.org/ns/dcat#inSeries";
const toThemeIri = normalizeThemeIri;

const isValidUrl = (value) => {
  if (!value || typeof value !== "string") return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
};

export const buildDatasetResource = (datasetDocUrl, input, previous = null) => {
  const datasetUrl = `${datasetDocUrl}#it`;
  let datasetThing = previous || createThing({ url: datasetUrl });
  datasetThing = addUrl(datasetThing, RDF.type, DCAT.Dataset);
  datasetThing = removeAll(datasetThing, DCTERMS.identifier);
  datasetThing = setStringNoLocale(datasetThing, DCTERMS.identifier, input.identifier);
  datasetThing = removeAll(datasetThing, DCTERMS.title);
  datasetThing = setLocaleString(datasetThing, DCTERMS.title, input.title || "");
  datasetThing = removeAll(datasetThing, DCTERMS.description);
  datasetThing = setLocaleString(datasetThing, DCTERMS.description, input.description || "");
  datasetThing = removeAll(datasetThing, DCTERMS.issued);
  datasetThing = setDatetime(datasetThing, DCTERMS.issued, new Date(input.issued || safeNow()));
  datasetThing = removeAll(datasetThing, DCTERMS.modified);
  datasetThing = setDatetime(datasetThing, DCTERMS.modified, new Date(safeNow()));
  datasetThing = removeAll(datasetThing, DCTERMS.publisher);
  if (input.publisher_url) {
    datasetThing = setUrl(datasetThing, DCTERMS.publisher, input.publisher_url);
  } else if (input.publisher) {
    datasetThing = setLocaleString(datasetThing, DCTERMS.publisher, input.publisher);
  }
  datasetThing = removeAll(datasetThing, DCTERMS.creator);
  if (input.webid) {
    datasetThing = setUrl(datasetThing, DCTERMS.creator, input.webid);
  }
  datasetThing = removeAll(datasetThing, DCAT.contactPoint);
  datasetThing = applyDatasetThemes(datasetThing, input, toThemeIri, previous);
  // Update only the explicitly selected model. Preserve other profiles and aliases.
  if (input.fieldModelUrl != null) {
    const model = input.fieldModelUrl.trim();
    const previousModel = input.replacesFieldModelUrl;
    assertFieldModelUrl(model, datasetDocUrl);
    assertFieldModelUrl(previousModel, datasetDocUrl);
    if (previousModel && model !== previousModel) {
      if (!getUrlAll(datasetThing, DCTERMS.conformsTo).includes(previousModel)) {
        throw new Error("The field model changed. Reload the dataset before editing.");
      }
      datasetThing = removeUrl(datasetThing, DCTERMS.conformsTo, previousModel);
    }
    if (model) datasetThing = addUrl(datasetThing, DCTERMS.conformsTo, model);
  }
  datasetThing = removeAll(datasetThing, LEGACY_DCAT_CONFORMS_TO);
  datasetThing = removeAll(datasetThing, DCTERMS.accessRights);
  datasetThing = setStringNoLocale(
    datasetThing,
    DCTERMS.accessRights,
    input.is_public ? "public" : "restricted"
  );
  const inSeries = input.in_series ?? input.inSeries ?? (previous ? getUrlAll(previous, DCAT_IN_SERIES) : []);
  datasetThing = removeAll(datasetThing, DCAT_IN_SERIES);
  if (inSeries) {
    const seriesList = Array.isArray(inSeries) ? inSeries : [inSeries];
    seriesList.filter(Boolean).forEach((seriesUrl) => {
      datasetThing = addUrl(datasetThing, DCAT_IN_SERIES, seriesUrl);
    });
  }

  return datasetThing;
};

const buildSeriesResource = (seriesDocUrl, input, previous = null) => {
  const seriesUrl = input.seriesUrl || `${seriesDocUrl}#it`;
  let seriesThing = previous || createThing({ url: seriesUrl });
  seriesThing = addUrl(seriesThing, RDF.type, DCAT_DATASET_SERIES);
  seriesThing = addUrl(seriesThing, RDF.type, DCAT.Dataset);
  seriesThing = removeAll(seriesThing, DCTERMS.identifier);
  if (input.identifier) {
    seriesThing = setStringNoLocale(seriesThing, DCTERMS.identifier, input.identifier);
  }
  seriesThing = removeAll(seriesThing, DCTERMS.title);
  seriesThing = setLocaleString(seriesThing, DCTERMS.title, input.title || "");
  seriesThing = removeAll(seriesThing, DCTERMS.description);
  if (input.description) {
    seriesThing = setLocaleString(seriesThing, DCTERMS.description, input.description);
  }
  seriesThing = removeAll(seriesThing, DCTERMS.issued);
  if (input.issued) {
    seriesThing = setDatetime(seriesThing, DCTERMS.issued, new Date(input.issued));
  }
  seriesThing = removeAll(seriesThing, DCTERMS.modified);
  seriesThing = setDatetime(seriesThing, DCTERMS.modified, new Date(safeNow()));
  seriesThing = removeAll(seriesThing, DCTERMS.publisher);
  if (input.publisher_url) {
    seriesThing = setUrl(seriesThing, DCTERMS.publisher, input.publisher_url);
  } else if (input.publisher) {
    seriesThing = setLocaleString(seriesThing, DCTERMS.publisher, input.publisher);
  }
  seriesThing = removeAll(seriesThing, DCTERMS.creator);
  if (input.webid) {
    seriesThing = setUrl(seriesThing, DCTERMS.creator, input.webid);
  }
  seriesThing = removeAll(seriesThing, DCAT.contactPoint);
  if (input.contact_point || input.contact_url) {
    const contactThing = buildContactThing(seriesDocUrl, input);
    input.__contactThing = contactThing;
    seriesThing = setUrl(seriesThing, DCAT.contactPoint, contactThing.url);
  }
  if (input.publisher_url && input.publisher) {
    input.__publisherThing = buildPublisherThing(input);
  }
  seriesThing = applyDatasetThemes(seriesThing, input, toThemeIri, previous);
  seriesThing = removeAll(seriesThing, DCTERMS.accessRights);
  seriesThing = removeAll(seriesThing, DCAT_SERIES_MEMBER);
  (input.seriesMembers || [])
    .filter((memberUrl) => isValidUrl(memberUrl))
    .forEach((memberUrl) => {
      seriesThing = addUrl(seriesThing, DCAT_SERIES_MEMBER, memberUrl);
    });

  return seriesThing;
};

export const buildContactThing = (datasetDocUrl, input) => {
  if (!input.contact_point && !input.contact_url) return null;
  const contactUrl = `${datasetDocUrl}#contact`;
  let contactThing = createThing({ url: contactUrl });
  contactThing = addUrl(contactThing, RDF.type, VCARD.Individual);
  if (input.publisher) {
    contactThing = setLocaleString(contactThing, VCARD.fn, input.publisher);
  }
  contactThing = removeAll(contactThing, VCARD.hasEmail);
  if (input.contact_point) {
    contactThing = setUrl(contactThing, VCARD.hasEmail, `mailto:${input.contact_point}`);
  }
  contactThing = removeAll(contactThing, VCARD_HAS_URL);
  if (input.contact_url) {
    contactThing = setUrl(contactThing, VCARD_HAS_URL, input.contact_url);
  }
  return contactThing;
};

export const buildPublisherThing = (input) => {
  if (!input.publisher_url || !input.publisher) return null;
  let publisherThing = createThing({ url: input.publisher_url });
  publisherThing = addUrl(publisherThing, RDF.type, FOAF.Agent);
  publisherThing = setLocaleString(publisherThing, FOAF.name, input.publisher);
  return publisherThing;
};

const isLocalPodResource = (webId, targetUrl, podRootOverride = "") => {
  if (!webId || !targetUrl) return false;
  try {
    const root = new URL(podRootOverride || getPodRoot(webId));
    const target = new URL(targetUrl);
    if (
      (root.protocol !== "https:" && root.protocol !== "http:") ||
      root.username ||
      root.password ||
      root.search ||
      root.hash ||
      (target.protocol !== "https:" && target.protocol !== "http:") ||
      target.username ||
      target.password ||
      target.search
    ) {
      return false;
    }
    const rootPath = root.pathname.endsWith("/")
      ? root.pathname
      : `${root.pathname}/`;
    return target.origin === root.origin && target.pathname.startsWith(rootPath);
  } catch {
    return false;
  }
};

const getAclTargetUrl = (resourceUrl) => {
  const target = new URL(resourceUrl);
  target.hash = "";
  return target.href;
};

// Validate a future public resource without changing any permission.
export const assertPublicResourceTarget = (session, resourceUrl, { podRoot = "" } = {}) => {
  if (!session?.info?.webId || typeof session.fetch !== "function") {
    throw new Error("An authenticated Solid session is required.");
  }
  if (!isLocalPodResource(session.info.webId, resourceUrl, podRoot)) {
    throw new Error("Public programmatic datasets must use a resource in the owner's Pod.");
  }
  const aclTargetUrl = getAclTargetUrl(resourceUrl);
  if (new URL(aclTargetUrl).pathname.endsWith("/")) {
    throw new Error("Public programmatic datasets must use a non-container resource.");
  }
  return aclTargetUrl;
};

export const ensurePublicReadOnlyResourceAccess = async (
  session,
  resourceUrl,
  { podRoot = "" } = {}
) => {
  const aclTargetUrl = assertPublicResourceTarget(session, resourceUrl, { podRoot });

  await setPublicReadAccess(aclTargetUrl, session.fetch, true);
  const { resourceAcl } = await getResourceAndAcl(aclTargetUrl, session.fetch);
  const publicAccess = getPublicResourceAccess(resourceAcl) || {};
  if (
    publicAccess.read !== true ||
    publicAccess.append !== false ||
    publicAccess.write !== false ||
    publicAccess.control !== false
  ) {
    throw new Error(
      `Resource does not have verified public read-only access after ACL update: ${resourceUrl}`
    );
  }
};

export const ensureRestrictedResourceAccess = async (
  session,
  resourceUrl,
  { podRoot = "" } = {}
) => {
  if (!session?.info?.webId || typeof session.fetch !== "function") {
    throw new Error("An authenticated Solid session is required.");
  }
  if (!isLocalPodResource(session.info.webId, resourceUrl, podRoot)) {
    throw new Error("Restricted programmatic datasets must use a resource in the owner's Pod.");
  }

  const aclTargetUrl = getAclTargetUrl(resourceUrl);
  await setPublicReadAccess(aclTargetUrl, session.fetch, false);
  const { resourceAcl } = await getResourceAndAcl(aclTargetUrl, session.fetch);
  const publicAccess = getPublicResourceAccess(resourceAcl);
  if (
    publicAccess.read ||
    publicAccess.append ||
    publicAccess.write ||
    publicAccess.control
  ) {
    throw new Error(`Resource still has public access after ACL update: ${resourceUrl}`);
  }
};

// A restricted upload must never inherit public access, even if a later
// metadata write fails before its individual resource ACL can be created.
export async function assertRestrictedUploadFolder(session, folder) {
  const { resourceAcl } = await getResourceAndAcl(folder, session.fetch);
  const permissions = getPublicDefaultAccess(resourceAcl);
  if (!permissions || ["read", "append", "write", "control"].some(mode => permissions[mode] !== false)) {
    throw new Error(`Choose a folder without inherited public permissions for restricted uploads: ${folder}`);
  }
}

export async function currentDataVisibility(session, url, podRoot) {
  if (!isLocalPodResource(session.info.webId, url, podRoot)) return "External";
  const { resourceAcl } = await getResourceAndAcl(getAclTargetUrl(url), session.fetch);
  return getPublicResourceAccess(resourceAcl)?.read ? "Public" : "Restricted";
}

const syncLinkedResourceAccess = async (session, input) => {
  // Models can be shared across many records. Only data downloads are in scope.
  const downloads = new Set(profileDistributions(input).map(item => item.downloadURL).filter(Boolean));
  const checked = [];
  for (const url of downloads) {
    if (!isLocalPodResource(session?.info?.webId, url, input.podRoot)) {
      if (!input.is_public || input.strict_public_acl) {
        throw new Error(`Linked resource is outside the owner's Pod: ${url}`);
      }
      continue;
    }
    const ensure = input.is_public ? ensurePublicReadOnlyResourceAccess : ensureRestrictedResourceAccess;
    try {
      await ensure(session, url, { podRoot: input.podRoot });
      checked.push(url);
    } catch (cause) {
      const mode = input.is_public ? "public" : "restricted";
      const progress = checked.length ? ` Already verified as ${mode}: ${checked.join(", ")}.` : "";
      throw new Error(`Could not verify ${mode} access to ${url}. ${cause.message}${progress}`);
    }
  }
};

const withCatalogRecord = (document, docUrl, datasetUrl, operationId = "") => {
  let record = getThing(document, docUrl) || createThing({ url: docUrl });
  record = addUrl(record, RDF.type, DCAT.CatalogRecord);
  record = setUrl(record, FOAF.primaryTopic, datasetUrl);
  record = setDatetime(record, DCTERMS.modified, new Date());
  if (operationId) {
    const changeUrl = `${docUrl}#change-${operationId}`;
    let change = createThing({ url: changeUrl });
    change = addUrl(change, RDF.type, SDM_CHANGE_EVENT);
    change = setDatetime(change, DCTERMS.modified, new Date());
    document = setThing(document, change);
    if (!getUrlAll(record, SDM_CHANGELOG).includes(changeUrl)) record = addUrl(record, SDM_CHANGELOG, changeUrl);
  }
  return setThing(document, record);
};

const readExistingMetadata = async (url, fetch, allowCreate = true) => {
  try { return await getSolidDataset(url, { fetch }); }
  catch (error) { if (isNotFound(error) && allowCreate) return null; throw error; }
};

const addDistributionDescriptions = (document, datasetThing, docUrl, input) => {
  const values = profileDistributions(input);
  assertProfileDistributions(values);
  const original = document;
  const oldThing = getThing(document, datasetThing.url);
  for (const oldUrl of oldThing ? getUrlAll(oldThing, DCAT.distribution) : []) {
    if (oldUrl.startsWith(`${docUrl}#`)) document = removeThing(document, oldUrl);
  }
  datasetThing = removeAll(datasetThing, DCAT.distribution);
  values.forEach((distribution, index) => {
    // All descriptions are secondary resources of this record document.
    const url = distribution.url?.startsWith(`${docUrl}#`) ? distribution.url : `${docUrl}#dist${index || ""}`;
    let thing = getThing(original, url) || createThing({ url });
    for (const predicate of [DCAT.downloadURL, DCAT.accessURL, DCAT.mediaType, DCTERMS.format, DCTERMS.conformsTo]) {
      thing = removeAll(thing, predicate);
    }
    thing = addUrl(thing, RDF.type, DCAT.Distribution);
    thing = setUrl(thing, DCAT.downloadURL, distribution.downloadURL);
    if (distribution.accessURL) thing = setUrl(thing, DCAT.accessURL, distribution.accessURL);
    thing = /^https?:/.test(distribution.mediaType)
      ? setUrl(thing, DCAT.mediaType, distribution.mediaType)
      : setStringNoLocale(thing, DCAT.mediaType, distribution.mediaType);
    distribution.conformsTo.forEach((model) => { thing = addUrl(thing, DCTERMS.conformsTo, model); });
    document = setThing(document, thing);
    datasetThing = addUrl(datasetThing, DCAT.distribution, url);
  });
  return setThing(document, datasetThing);
};

const prepareDatasetDocument = async (session, datasetDocUrl, input, { allowCreate = true, createOnly = false } = {}) => {
  const previous = await readExistingMetadata(datasetDocUrl, session.fetch, allowCreate);
  if (createOnly && previous) {
    const error = new Error("A dataset with this identifier already exists. Use the edit action to update it.");
    error.code = "dataset-already-exists";
    throw error;
  }
  let document = previous || createSolidDataset();
  const existing = getThing(document, `${datasetDocUrl}#it`);
  if (previous && input.strict_public_acl &&
      (!existing || !getUrlAll(existing, RDF.type).includes(DCAT.Dataset) ||
       getStringNoLocale(existing, DCTERMS.identifier) !== input.identifier ||
       getUrlAll(existing, DCTERMS.creator).some(owner => owner !== session.info.webId))) {
    throw new Error("The catalog entry does not match the dataset or its owner.");
  }
  let datasetThing = buildDatasetResource(datasetDocUrl, input, existing);
  const publisher = buildPublisherThing(input);
  if (publisher) document = setThing(document, publisher);
  const contact = buildContactThing(datasetDocUrl, input);
  if (contact) {
    document = setThing(document, contact);
    datasetThing = setUrl(datasetThing, DCAT.contactPoint, contact.url);
  }
  document = addDistributionDescriptions(document, datasetThing, datasetDocUrl, input);
  document = withCatalogRecord(document, datasetDocUrl, datasetThing.url, input.operation_id);
  await assertProfileRecord({ url: datasetDocUrl, turtle: await solidDatasetAsTurtle(document) }, session.fetch);
  return { previous, document };
};

const writeDatasetDocument = async (session, datasetDocUrl, input, options = {}) => {
  const { previous, document } = options.prepared || await prepareDatasetDocument(session, datasetDocUrl, input, options);
  // Editing must never open an existing private record as a side effect.
  if (previous) await assertPublicMetadata(datasetDocUrl);
  // Tighten first. On metadata conflict keep the file protected. Broaden only
  // after the conditional record write and public record verification succeed.
  if (!input.is_public) await syncLinkedResourceAccess(session, input);
  await saveProfileDocument(datasetDocUrl, previous, document, session.fetch);
  try {
    await makePublicReadable(datasetDocUrl, session.fetch);
    await assertPublicMetadata(datasetDocUrl);
    if (input.is_public) await syncLinkedResourceAccess(session, input);
  } catch (error) {
    if (!previous) error.catalogDatasetCreated = true;
    throw error;
  }
};

export const validateSeriesMembers = async (session, urls) => {
  const members = [];
  for (const url of urls) {
    let doc = await getSolidDataset(getDocumentUrl(url), { fetch: session.fetch });
    const thing = resolveDatasetThing(doc, url);
    for (const distribution of thing ? getUrlAll(thing, DCAT.distribution) : []) {
      if (!getThing(doc, distribution)) {
        const linked = await getSolidDataset(getDocumentUrl(distribution), { fetch: session.fetch });
        getThingAll(linked).forEach(item => { doc = setThing(doc, item); });
      }
    }
    const member = parseDatasetFromDoc(doc, url);
    if (!member) throw new Error("Series member metadata is unavailable.");
    // Legacy fallback is for reading only; do not publish new series on that basis.
    const distributions = member.distributions.map(distribution => ({
      ...distribution,
      conformsTo: getUrlAll(getThing(doc, distribution.url), DCTERMS.conformsTo),
    }));
    assertProfileDistributions(distributions);
    await assertProfileRecord({ url: getDocumentUrl(url), turtle: await solidDatasetAsTurtle(doc) }, session.fetch);
    members.push(member);
  }
  return members;
};

export const validateSeriesContainer = async (session, containerUrl, resourceUrls = []) => {
  if (!containerUrl || !containerUrl.endsWith("/")) {
    throw new Error("A dataset series must describe a Solid container. Select files from one container or supply its URL.");
  }
  const container = await getSolidDataset(containerUrl, { fetch: session.fetch });
  const root = getThing(container, containerUrl);
  const containerTypes = root ? getUrlAll(root, RDF.type) : [];
  const containerType = containerTypes.find(type => [LDP.Container, LDP.BasicContainer,
    "http://www.w3.org/ns/ldp#DirectContainer", "http://www.w3.org/ns/ldp#IndirectContainer"].includes(type));
  if (!containerType) throw new Error("The series URL is not an RDF description of a Solid container.");
  const contained = new Set(getContainedResourceUrlAll(container));
  if (resourceUrls.some(url => !contained.has(url))) {
    throw new Error("All series members must describe resources contained in the selected Solid container.");
  }
  return containerType;
};

const seriesInput = async (session, input) => {
  const members = await validateSeriesMembers(session, input.seriesMembers || []);
  const parents = [...new Set(members.map(member => new URL("./", member.access_url_dataset).href))];
  const containerUrl = input.container_url || input.access_url_dataset || (parents.length === 1 ? parents[0] : "");
  const containerType = await validateSeriesContainer(session, containerUrl, members.map(member => member.access_url_dataset));
  return { ...input, access_url_dataset: containerUrl, file_format: "text/turtle",
    access_url_semantic_model: containerType, distribution_access_type: "download",
    distributions: [{ downloadURL: containerUrl, mediaType: "text/turtle", conformsTo: [containerType] }] };
};

const prepareSeriesDocument = async (session, seriesDocUrl, input, { createOnly = false } = {}) => {
  const normalized = await seriesInput(session, input);
  const previous = await readExistingMetadata(seriesDocUrl, session.fetch);
  if (createOnly && previous) throw new Error("A dataset series with this identifier already exists. Use the edit action to update it.");
  let document = previous || createSolidDataset();
  const seriesThing = buildSeriesResource(seriesDocUrl, normalized, getThing(document, input.seriesUrl || `${seriesDocUrl}#it`));
  if (normalized.__publisherThing) document = setThing(document, normalized.__publisherThing);
  if (normalized.__contactThing) document = setThing(document, normalized.__contactThing);
  document = addDistributionDescriptions(document, seriesThing, seriesDocUrl, normalized);
  document = withCatalogRecord(document, seriesDocUrl, seriesThing.url);
  await assertProfileRecord({ url: seriesDocUrl, turtle: await solidDatasetAsTurtle(document) }, session.fetch);
  return { previous, document };
};

const writeSeriesDocument = async (session, seriesDocUrl, input, prepared) => {
  const { previous, document } = prepared || await prepareSeriesDocument(session, seriesDocUrl, input);
  if (previous) await assertPublicMetadata(seriesDocUrl);
  await saveProfileDocument(seriesDocUrl, previous, document, session.fetch);
  await makePublicReadable(seriesDocUrl, session.fetch);
  await assertPublicMetadata(seriesDocUrl);
};

export const updateCatalogDatasets = async (
  session,
  catalogDocUrl,
  datasetUrl,
  { remove, recordUrls = [] } = {}
) => {
  const datasetRef = toCatalogDatasetRef(catalogDocUrl, datasetUrl);
  if (!remove) await assertProfileCatalogAddition(datasetUrl, session.fetch);
  await mutateCatalogDocument(session, catalogDocUrl, (current, snapshot) => {
    const recordRef = toCatalogDatasetRef(catalogDocUrl, getDocumentUrl(datasetUrl));
    const records = new Set(snapshot.recordRefs);
    if (remove) {
      current.delete(datasetRef);
      current.delete(recordRef);
      records.delete(recordRef);
      recordUrls.forEach(url => records.delete(toCatalogDatasetRef(catalogDocUrl, url)));
    } else {
      current.add(datasetRef);
      records.add(recordRef);
    }
    snapshot.recordRefs = [...records];
    return current;
  });
  if (!remove) await makePublicReadable(catalogDocUrl, session.fetch);
};

const linkDatasetToSeries = async (session, datasetUrl, seriesUrl) => {
  if (!datasetUrl || !seriesUrl) return;
  const datasetDocUrl = getDocumentUrl(datasetUrl);
  let solidDataset;
  try {
    solidDataset = await getSolidDataset(datasetDocUrl, { fetch: session.fetch });
  } catch (err) {
    console.warn("Failed to read dataset for series link", datasetDocUrl, err);
    return;
  }
  const previous = solidDataset;
  let datasetThing = getThing(solidDataset, datasetUrl);
  if (!datasetThing) {
    datasetThing = resolveDatasetThing(solidDataset, datasetUrl);
  }
  if (!datasetThing) return;
  const existing = getUrlAll(datasetThing, DCAT_IN_SERIES) || [];
  if (existing.includes(seriesUrl)) return;
  datasetThing = addUrl(datasetThing, DCAT_IN_SERIES, seriesUrl);
  solidDataset = setThing(solidDataset, datasetThing);
  await saveProfileDocument(datasetDocUrl, previous, solidDataset, session.fetch);
};

const unlinkDatasetFromSeries = async (session, datasetUrl, seriesUrl) => {
  if (!datasetUrl || !seriesUrl) return;
  const datasetDocUrl = getDocumentUrl(datasetUrl);
  let solidDataset;
  try {
    solidDataset = await getSolidDataset(datasetDocUrl, { fetch: session.fetch });
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }
  const previous = solidDataset;
  let datasetThing = getThing(solidDataset, datasetUrl);
  if (!datasetThing) {
    datasetThing = resolveDatasetThing(solidDataset, datasetUrl);
  }
  if (!datasetThing) return;
  const existing = getUrlAll(datasetThing, DCAT_IN_SERIES) || [];
  if (!existing.includes(seriesUrl)) return;
  datasetThing = removeAll(datasetThing, DCAT_IN_SERIES);
  existing
    .filter((url) => url !== seriesUrl)
    .forEach((url) => {
      datasetThing = addUrl(datasetThing, DCAT_IN_SERIES, url);
    });
  solidDataset = setThing(solidDataset, datasetThing);
  await saveProfileDocument(datasetDocUrl, previous, solidDataset, session.fetch);
};

const generateIdentifier = () => {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `dataset-${Date.now()}`;
};

export const validateDatasetCreation = async (session, input) => {
  if (!session?.info?.webId || typeof session.fetch !== "function") throw new Error("An authenticated Solid session is required.");
  validateDatasetInput(input);
  const podRoot = input?.podRoot || getPodRoot(session?.info?.webId);
  const identifier = input.identifier || (input.datasetUrl ? getDocumentUrl(input.datasetUrl).split("/").pop().replace(/\.ttl$/, "") : generateIdentifier());
  if (!CATALOG_IDENTIFIER_PATTERN.test(identifier)) throw new Error("Dataset identifier contains unsupported characters.");
  const datasetDocUrl = `${podRoot}${DATASET_CONTAINER}${identifier}.ttl`;
  const datasetUrl = `${datasetDocUrl}#it`;
  const normalized = { ...input, identifier };
  // Complete validation before catalog setup, ACL changes or publication.
  const prepared = await prepareDatasetDocument(session, datasetDocUrl, normalized, { createOnly: true });
  return { podRoot, identifier, datasetDocUrl, datasetUrl, normalized, prepared };
};

export const createDataset = async (session, input) => {
  const { podRoot, identifier, datasetDocUrl, datasetUrl, normalized, prepared } = await validateDatasetCreation(session, input);
  await ensureCatalogStructure(session, { podRoot, catalogUrl: input.catalogUrl, registryConfig: input?.registryConfig });
  await writeDatasetDocument(session, datasetDocUrl, normalized, { prepared });
  try {
    await updateCatalogDatasets(session, getDocumentUrl(input.catalogUrl || getCatalogDocUrl(session.info.webId, podRoot)), datasetUrl, { remove: false });
  } catch (error) {
    error.catalogDatasetCreated = true;
    throw error;
  }
  clearCache();
  return { datasetUrl, identifier, recordUrl: datasetDocUrl };
};

export const createDatasetSeries = async (session, input) => {
  if (!session?.info?.webId) throw new Error("No Solid WebID available.");
  const identifier = input.identifier || (input.datasetUrl ? getDocumentUrl(input.datasetUrl).split("/").pop().replace(/\.ttl$/, "") : generateIdentifier());
  if (!CATALOG_IDENTIFIER_PATTERN.test(identifier)) throw new Error("Dataset identifier contains unsupported characters.");
  const context = await writableCatalogContext(session);
  const seriesDocUrl = getSeriesDocUrl(context.podRoot, identifier);
  const seriesUrl = getSeriesResourceUrl(seriesDocUrl);
  const seriesMembers = input.seriesMembers || [];
  if (!Array.isArray(seriesMembers) || seriesMembers.some(url => !isValidUrl(url))) throw new Error("Series members must be metadata IRIs.");
  const normalized = { ...input, identifier, seriesUrl, seriesMembers };
  const prepared = await prepareSeriesDocument(session, seriesDocUrl, normalized, { createOnly: true });
  await ensureCatalogStructure(session, context);
  await writeSeriesDocument(session, seriesDocUrl, normalized, prepared);
  await updateCatalogDatasets(session, getDocumentUrl(context.catalogUrl), seriesUrl, {
    remove: false,
  });
  for (const memberUrl of seriesMembers) {
    await linkDatasetToSeries(session, memberUrl, seriesUrl);
  }
  clearCache();
  return { seriesUrl, identifier, recordUrl: seriesDocUrl };
};

export const updateDataset = async (session, input) => {
  if (!input.datasetUrl) throw new Error("Missing dataset URL.");
  validateDatasetInput(input);
  const podRoot = input?.podRoot || getPodRoot(session?.info?.webId);
  const datasetDocUrl = getDocumentUrl(input.datasetUrl);
  await writeDatasetDocument(session, datasetDocUrl, input, {
    allowCreate: false,
  });
  await updateCatalogDatasets(session, getCatalogDocUrl(session.info.webId, podRoot), input.datasetUrl, {
    remove: false,
  });
  clearCache();
};

export const updateDatasetSeries = async (session, input) => {
  const seriesUrl = input.seriesUrl || input.datasetUrl;
  if (!seriesUrl) throw new Error("Missing series URL.");
  const context = await writableCatalogContext(session);
  assertCatalogDatasetDeletionTarget(context.podRoot, seriesUrl, input.identifier, SERIES_CONTAINER);
  const seriesDocUrl = getDocumentUrl(seriesUrl);
  const nextMembers = Array.isArray(input.seriesMembers)
    ? input.seriesMembers.filter((memberUrl) => isValidUrl(memberUrl))
    : [];

  const seriesDoc = await readExistingMetadata(seriesDocUrl, session.fetch, false);
  const seriesThing = getThing(seriesDoc, seriesUrl);
  const previousMembers = seriesThing ? getUrlAll(seriesThing, DCAT_SERIES_MEMBER) : [];

  await writeSeriesDocument(session, seriesDocUrl, {
    ...input,
    seriesUrl,
    seriesMembers: nextMembers,
  });
  await updateCatalogDatasets(session, getDocumentUrl(context.catalogUrl), seriesUrl, {
    remove: false,
  });

  const prevSet = new Set(previousMembers);
  const nextSet = new Set(nextMembers);
  const added = nextMembers.filter((url) => !prevSet.has(url));
  const removed = previousMembers.filter((url) => !nextSet.has(url));

  for (const memberUrl of added) {
    await linkDatasetToSeries(session, memberUrl, seriesUrl);
  }
  for (const memberUrl of removed) {
    await unlinkDatasetFromSeries(session, memberUrl, seriesUrl);
  }

  clearCache();
};

const unlinkFromParentSeries = async (session, datasetUrl, podRoot) => {
  const doc = await readExistingMetadata(getDocumentUrl(datasetUrl), session.fetch);
  if (!doc) return;
  const thing = resolveDatasetThing(doc, datasetUrl);
  for (const seriesUrl of thing ? getUrlAll(thing, DCAT_IN_SERIES) : []) {
    if (!isLocalPodResource(session.info.webId, seriesUrl, podRoot)) {
      throw new Error("A parent series belongs to another Pod; remove its member link before deleting this entry.");
    }
    const seriesDocUrl = getDocumentUrl(seriesUrl);
    const previous = await readExistingMetadata(seriesDocUrl, session.fetch);
    if (!previous) continue;
    let series = getThing(previous, seriesUrl);
    if (!series) continue;
    const members = getUrlAll(series, DCAT_SERIES_MEMBER).filter(url => url !== datasetUrl);
    series = removeAll(series, DCAT_SERIES_MEMBER);
    members.forEach(url => { series = addUrl(series, DCAT_SERIES_MEMBER, url); });
    await saveProfileDocument(seriesDocUrl, previous, setThing(previous, series), session.fetch);
  }
};

export const deleteSeriesEntry = async (session, seriesUrl, identifier) => {
  if (!seriesUrl) return;
  const context = await writableCatalogContext(session);
  assertCatalogDatasetDeletionTarget(context.podRoot, seriesUrl, identifier, SERIES_CONTAINER);
  const seriesDocUrl = getDocumentUrl(seriesUrl);
  const seriesDoc = await readExistingMetadata(seriesDocUrl, session.fetch);
  if (seriesDoc) {
    await unlinkFromParentSeries(session, seriesUrl, context.podRoot);
    const seriesThing = getThing(seriesDoc, seriesUrl);
    const members = seriesThing ? getUrlAll(seriesThing, DCAT_SERIES_MEMBER) : [];
    for (const memberUrl of members) await unlinkDatasetFromSeries(session, memberUrl, seriesUrl);
    try {
      await deleteFile(seriesDocUrl, { fetch: session.fetch });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  // Keep the entry discoverable and retryable until its document is gone.
  await updateCatalogDatasets(session, getDocumentUrl(context.catalogUrl), seriesUrl, { remove: true });
  clearCache();
};

export const deleteDatasetEntry = async (
  session,
  datasetUrl,
  identifier,
  { podRoot: podRootOverride = "" } = {}
) => {
  if (!datasetUrl) return;
  const podRoot = podRootOverride || getPodRoot(session.info.webId);
  const safeDatasetUrl = assertCatalogDatasetDeletionTarget(
    podRoot,
    datasetUrl,
    identifier
  );
  // Derive legacy paths from the validated direct dataset URL. Callers
  // may supply just the URL without a separate identifier.
  const datasetDocUrl = getDocumentUrl(safeDatasetUrl);
  const root = new URL("../../", datasetDocUrl).href;
  const filename = new URL(datasetDocUrl).pathname.split("/").pop();
  const recordDocUrl = `${root}${RECORDS_CONTAINER}${filename}`;
  try {
    await unlinkFromParentSeries(session, safeDatasetUrl, root);
    await updateCatalogDatasets(
      session,
      getCatalogDocUrl(session.info.webId, root),
      safeDatasetUrl,
      { remove: true, recordUrls: [recordDocUrl, `${recordDocUrl}#desc`, `${recordDocUrl}#wac`] }
    );
    await deleteCatalogDatasetDocuments({
      datasetDocUrl,
      recordDocUrl,
      fetch: session.fetch,
      deleteResource: deleteFile,
    });
  } finally {
    clearCache();
  }
};

export const cleanupCatalogSeriesLinks = async (session) => {
  if (!session?.info?.webId) throw new Error("No Solid WebID available.");
  const catalogDocUrl = getCatalogDocUrl(session.info.webId);
  const catalogUrl = `${catalogDocUrl}#it`;
  const datasetSeriesPredicate =
    DCAT.datasetSeries || "http://www.w3.org/ns/dcat#datasetSeries";

  const catalogDataset = await getSolidDataset(catalogDocUrl, { fetch: session.fetch });
  const catalogThing = getThing(catalogDataset, catalogUrl);
  if (!catalogThing) throw new Error("Catalog thing not found.");

  const datasetRefs = safeGetUrlAll(catalogThing, DCAT.dataset);
  const seriesRefs = safeGetUrlAll(catalogThing, datasetSeriesPredicate);
  const allRefs = Array.from(new Set([...datasetRefs, ...seriesRefs]));
  const resolvedUrls = allRefs
    .map((url) => resolveUrl(url, catalogDocUrl))
    .filter(Boolean);

  const catalogDatasets = new Set(datasetRefs.map((url) => toCatalogDatasetRef(catalogDocUrl, url)));
  const catalogSeries = new Set(seriesRefs.map((url) => toCatalogDatasetRef(catalogDocUrl, url)));
  const finalRefs = new Set([...catalogDatasets, ...catalogSeries]);

  for (const resourceUrl of resolvedUrls) {
    try {
      const docUrl = getDocumentUrl(resourceUrl);
      const doc = await getSolidDataset(docUrl, { fetch: session.fetch });
      const thing = resolveDatasetThing(doc, resourceUrl);
      if (!thing) continue;
      const types = getUrlAll(thing, RDF.type) || [];
      const isSeries =
        types.includes(DCAT_DATASET_SERIES) ||
        types.includes(DCAT.DatasetSeries) ||
        safeGetUrlAll(thing, DCAT_SERIES_MEMBER).length > 0;
      if (isSeries) {
        finalRefs.add(toCatalogDatasetRef(catalogDocUrl, resourceUrl));
        const members = safeGetUrlAll(thing, DCAT_SERIES_MEMBER);
        for (const memberUrl of members) {
          const resolvedMember = resolveUrl(memberUrl, docUrl);
          await linkDatasetToSeries(session, resolvedMember, resourceUrl);
        }
      } else {
        finalRefs.add(toCatalogDatasetRef(catalogDocUrl, resourceUrl));
      }
    } catch (err) {
      console.warn("Cleanup failed for resource", resourceUrl, err);
    }
  }

  await mutateCatalogDocument(session, catalogDocUrl, (current) => {
    finalRefs.forEach((ref) => current.add(ref));
    return current;
  });
  await makePublicReadable(catalogDocUrl, session.fetch);
  clearCache();
};

// API metadata uses an explicit extension profile. Existing dataset MUST rules
// and linked data/model ACLs remain unchanged.
export const saveDataService = async (session, input) => {
  assertApiCatalogWritesEnabled();
  if (!session?.info?.webId || typeof session.fetch !== "function") throw new Error("An authenticated Solid session is required.");
  const normalized = normalizeServiceInput(input);
  const root = getPodRoot(session.info.webId);
  const identifier = input.identifier || (input.datasetUrl ? getDocumentUrl(input.datasetUrl).split("/").pop().replace(/\.ttl$/, "") : generateIdentifier());
  if (!CATALOG_IDENTIFIER_PATTERN.test(identifier)) throw new Error("Dataset identifier contains unsupported characters.");
  const docUrl = input.datasetUrl ? getDocumentUrl(input.datasetUrl) : `${root}${DATASET_CONTAINER}${identifier}.ttl`;
  if (new URL(docUrl).href !== docUrl || !docUrl.startsWith(root + DATASET_CONTAINER) || docUrl.slice((root + DATASET_CONTAINER).length).includes("/") || new URL(docUrl).search || new URL(docUrl).hash) throw new Error("API metadata must belong to your catalog.");
  const catalogDocUrl = getCatalogDocUrl(session.info.webId);
  const catalog = await readCatalogSnapshot(session.fetch, catalogDocUrl);
  if (!catalog.exists) throw new Error("Set up your catalog before publishing an API.");
  const previous = await readExistingMetadata(docUrl, session.fetch, !input.datasetUrl);
  if (!input.datasetUrl && previous) throw new Error("An entry with this identifier already exists.");
  if (previous && !getUrlAll(getThing(previous, docUrl + "#it"), RDF.type).includes(DATA_SERVICE)) throw new Error("This entry is not an API.");
  let document = previous || createSolidDataset();
  let service = getThing(document, docUrl + "#it") || createThing({url: docUrl + "#it"});
  service = setUrl(service, RDF.type, DATA_SERVICE);
  for (const [property,value] of [[DCTERMS.title,normalized.title],[DCTERMS.description,normalized.description],[DCTERMS.publisher,normalized.publisher],[DCTERMS.identifier,identifier],[DCTERMS.accessRights,normalized.authentication === "public" ? "public" : "restricted"],[SERVICE_AUTH,normalized.authentication]]) service = setStringNoLocale(service,property,value);
  service = setUrl(service,DCTERMS.creator,session.info.webId);
  service = setDatetime(service,DCTERMS.modified,new Date());
  if (!previous) service = setDatetime(service,DCTERMS.issued,new Date());
  service = setUrl(service,"http://www.w3.org/ns/dcat#endpointURL",normalized.endpointURL);
  service = removeAll(service,"http://www.w3.org/ns/dcat#endpointDescription");
  if (normalized.endpointDescription) service = setUrl(service,"http://www.w3.org/ns/dcat#endpointDescription",normalized.endpointDescription);
  service = removeAll(service,"http://www.w3.org/ns/dcat#servesDataset");
  normalized.servesDataset.forEach(url => {service = addUrl(service,"http://www.w3.org/ns/dcat#servesDataset",url);});
  document = withCatalogRecord(setThing(document,service),docUrl,service.url);
  document = setThing(document,addUrl(getThing(document,docUrl),DCTERMS.conformsTo,SERVICE_PROFILE));
  await assertProfileRecord({url:docUrl,turtle:await solidDatasetAsTurtle(document)},session.fetch);
  await saveProfileDocument(docUrl,previous,document,session.fetch);
  if (!previous) await makePublicReadable(docUrl,session.fetch);
  await mutateCatalogDocument(session,catalogDocUrl,(refs,snapshot) => {
    snapshot.serviceRefs = [...new Set([...(snapshot.serviceRefs || []),toCatalogDatasetRef(catalogDocUrl,service.url)])];
    snapshot.recordRefs = [...new Set([...snapshot.recordRefs,toCatalogDatasetRef(catalogDocUrl,docUrl)])];
    return refs;
  });
  clearCache();return {datasetUrl:service.url,identifier,recordUrl:docUrl};
};

export const removeDataService = async (session, service) => {
  const root=getPodRoot(session?.info?.webId),docUrl=getDocumentUrl(service.datasetUrl);
  if (!root || new URL(docUrl).href !== docUrl || !docUrl.startsWith(root+DATASET_CONTAINER) || docUrl.slice((root+DATASET_CONTAINER).length).includes("/") || new URL(docUrl).search || new URL(docUrl).hash) throw new Error("API metadata must belong to your catalog.");
  const document=await getSolidDataset(docUrl,{fetch:session.fetch});
  if (!getUrlAll(getThing(document,service.datasetUrl),RDF.type).includes(DATA_SERVICE)) throw new Error("This entry is not an API.");
  // Only remove discovery links. Keep the document, data, API and ACLs intact.
  const catalogDocUrl=getCatalogDocUrl(session.info.webId);
  await mutateCatalogDocument(session,catalogDocUrl,(refs,snapshot)=>{
    snapshot.serviceRefs=(snapshot.serviceRefs||[]).filter(ref=>ref!==toCatalogDatasetRef(catalogDocUrl,service.datasetUrl));
    snapshot.recordRefs=snapshot.recordRefs.filter(ref=>ref!==toCatalogDatasetRef(catalogDocUrl,docUrl));
    return refs;
  });
  clearCache();
};
