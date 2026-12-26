const formats = new Map([
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["geojson", "application/geo+json"],
  ["jsonld", "application/ld+json"],
  ["json-ld", "application/ld+json"],
  ["ttl", "text/turtle"],
  ["rdf", "application/rdf+xml"],
  ["xml", "application/xml"],
  ["pdf", "application/pdf"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["txt", "text/plain"],
]);

export function resourceName(source) {
  if (typeof source !== "string") return source?.name || "";
  let path;
  try { path = new URL(source).pathname; }
  catch { path = source.split(/[?#]/)[0]; }
  const name = path.split("/").pop();
  try { return decodeURIComponent(name); }
  catch { return name; }
}

export const isMediaType = value =>
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(value);

// A generic download type is not evidence that we recognized the format.
export function specificMediaType(value) {
  const type = value?.trim() || "";
  return type.split(";")[0].trim().toLowerCase() === "application/octet-stream" ? "" : type;
}

export function inferMediaType(source) {
  const name = resourceName(source);
  const suffix = name.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  const fileType = specificMediaType(source?.type);
  return formats.get(suffix) || (isMediaType(fileType) ? fileType : "");
}
