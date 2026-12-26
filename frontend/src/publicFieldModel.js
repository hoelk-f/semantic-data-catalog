import { Parser } from "n3";
import { anonymousCatalogFetch } from "./catalogFetch";
import { triggerBrowserDownload } from "./catalogActions";
import { additionalDatasetModels } from "./modelReference";

const MAX_FIELD_MODEL_BYTES = 256 * 1024;
const SOURCE_MODEL = "https://w3id.org/solid-dataspace/integration#SourceModel";
const FIELD = "https://w3id.org/solid-dataspace/integration#field";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

// The anonymous download path is only for the public field models published
// next to their records on our Solid server. Other catalog links remain links.
export function fieldModelFileName(dataset, url) {
  const record = /^https:\/\/solid-community-server\.tmdt\.info\/([a-z0-9-]+)\/catalog\/ds\/[a-z0-9-]+\.ttl#it$/.exec(dataset?.datasetUrl);
  if (!record || !additionalDatasetModels(dataset).includes(url)) return "";
  const root = "https://solid-community-server.tmdt.info/" + record[1] + "/public/semantic/v1/";
  if (!url.startsWith(root)) return "";
  const name = url.slice(root.length);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*\.ttl$/.test(name) && name.length <= 160 ? name : "";
}

async function readTurtle(response, url) {
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || response.redirected || response.url !== url ||
      mime !== "text/turtle" || Number(response.headers.get("content-length")) > MAX_FIELD_MODEL_BYTES) {
    await response.body?.cancel();
    throw new Error("Unexpected field model response");
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_FIELD_MODEL_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > MAX_FIELD_MODEL_BYTES) {
        await reader.cancel();
        throw new Error("Field model too large");
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const data = bytes.subarray(0, length);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const quads = new Parser({ baseIRI: url, format: "text/turtle" }).parse(text);
  const describes = (predicate, matches) => quads.some(q => q.subject.termType === "NamedNode" &&
    q.subject.value === url && q.predicate.value === predicate &&
    q.object.termType === "NamedNode" && matches(q.object.value));
  if (!describes(RDF_TYPE, type => type === SOURCE_MODEL) || !describes(FIELD, field => field.startsWith(url + "#"))) {
    throw new Error("Expected a field model for the requested resource");
  }
  return new Blob([data], { type: "text/turtle" });
}

export async function downloadFieldModel(dataset, url, signal, browser) {
  const name = fieldModelFileName(dataset, url);
  if (!name || signal.aborted) return false;
  const response = await anonymousCatalogFetch(url, {
    headers: { Accept: "text/turtle" }, redirect: "error", cache: "no-store",
    referrerPolicy: "no-referrer", signal,
  });
  const blob = await readTurtle(response, url);
  if (signal.aborted) return false;
  triggerBrowserDownload(blob, name, browser);
  return true;
}
