// A file schema belongs to a Distribution. The optional Explorer model describes
// the fields of the Dataset and is resolved only within its own public model area.
export function isFieldModelUrl(url, datasetUrl) {
  try {
    const prefix = new URL("../../public/semantic/v1/", datasetUrl).href;
    return url.startsWith(prefix) && new URL(url).href === url &&
      /^[a-z0-9][a-z0-9-]{0,160}\.ttl$/.test(url.slice(prefix.length));
  } catch { return false; }
}

export function assertFieldModelUrl(url, datasetUrl) {
  if (url && !isFieldModelUrl(url, datasetUrl)) {
    throw new Error("Use a Turtle field model in this Pod under /public/semantic/v1/<name>.ttl.");
  }
}

export async function uploadNewFile(fetch, folder, file, mediaType, uploaded) {
  const name = file.name || `upload-${Date.now()}`;
  if (/[/\\]/.test(name) || name === "." || name === "..") throw new Error("Invalid file name.");
  const url = folder + encodeURIComponent(name);
  try {
    const response = await fetch(url, {
      method: "PUT", redirect: "error", body: file,
      headers: { "Content-Type": mediaType || file.type || "application/octet-stream", "If-None-Match": "*" },
    });
    if (response.status === 412) throw new Error("File already exists. Choose a different name or select the existing file from your Pod.");
    if (!response.ok) throw new Error(`Upload failed (${response.status})`);
    uploaded.push(url);
    return url;
  } catch (error) {
    throw new Error(`${url}: ${error.message}`);
  }
}

export const publicationError = (error, uploaded) => [
  error.message || String(error),
  ...(uploaded.length ? ["Already uploaded. Select these files from your Pod when retrying:", ...uploaded] : []),
].join("\n");

// A field model uploaded together with a public dataset is a new file that only
// describes fields. Open it after the record was saved. Shared models chosen from
// the Pod keep their own permissions. A failure must not hide the saved entry.
export async function shareUploadedModel(ensurePublic, session, url, podRoot) {
  if (!url) return true;
  try {
    await ensurePublic(session, url, { podRoot });
    return true;
  } catch (error) {
    console.warn("Could not share the uploaded field model.", error);
    return false;
  }
}

export const unsharedModelMessage = (t, url) =>
  `${t("The dataset was saved, but the uploaded field model is not public. Share it in your Pod so others can read it:")} ${url}`;
