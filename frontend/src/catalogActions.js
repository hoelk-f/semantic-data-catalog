import { fetchCatalogResource } from './catalogFetch';
import { trackCatalogEvent } from "./statistics";

export const openExternalLink = (url, windowRef) => {
  const targetWindow = windowRef !== undefined
    ? windowRef
    : (typeof window !== "undefined" ? window : undefined);
  if (!url || !targetWindow?.open) return false;
  targetWindow.open(url, "_blank", "noopener,noreferrer");
  return true;
};

const startTracking = (trackEvent, options) => {
  try {
    const result = trackEvent(options);
    if (result && typeof result.catch === "function") {
      result.catch(() => false);
    }
  } catch {
    // Statistics are deliberately best effort and must never block the action.
  }
};

export const triggerBrowserDownload = (blob, fileName, browser = {}) => {
  const documentRef = browser.document !== undefined
    ? browser.document
    : (typeof document !== "undefined" ? document : undefined);
  const urlApi = browser.URL !== undefined
    ? browser.URL
    : (typeof URL !== "undefined" ? URL : undefined);
  if (!documentRef?.createElement || !urlApi?.createObjectURL) {
    throw new Error("Browser download APIs are unavailable.");
  }

  const objectUrl = urlApi.createObjectURL(blob);
  try {
    const link = documentRef.createElement("a");
    link.href = objectUrl;
    link.download = fileName;
    link.click();
  } finally {
    urlApi.revokeObjectURL?.(objectUrl);
  }
};

export const openDatasetAccess = ({
  resourceUrl,
  windowRef,
} = {}) => {
  return openExternalLink(resourceUrl, windowRef);
};

export const downloadCatalogResource = async ({
  session,
  dataset,
  resourceUrl,
  fileName,
  eventType,
  statisticsConfig,
  trackEvent = trackCatalogEvent,
  openLink = openExternalLink,
  onAccessResult,
  signal,
  browser,
} = {}) => {
  const isPublic = dataset?.is_public === true;
  if (signal?.aborted) return false;
  if (!isPublic && !session?.info?.isLoggedIn) {
    onAccessResult?.('unknown');
    return false;
  }

  let response, blob;
  try {
    const options = { cache: 'no-store', signal };
    if (!isPublic) options.redirect = 'error';
    response = await fetchCatalogResource(session, resourceUrl, options);
    if (signal?.aborted) return false;
    if (response.ok) blob = await response.blob();
  } catch (error) {
    if (signal?.aborted) return false;
    console.error("Download error:", error);
    onAccessResult?.('unknown');
    if (isPublic) openLink(resourceUrl);
    return false;
  }
  if (signal?.aborted) return false;
  if (!response.ok) {
    onAccessResult?.(response.status === 403 ? 'restricted' : 'unknown');
    if (isPublic && response.status !== 401 && response.status !== 403) openLink(resourceUrl);
    return false;
  }

  try {
    triggerBrowserDownload(blob, fileName, browser);
  } catch (error) {
    console.error("Browser download error:", error);
    return isPublic && Boolean(openLink(resourceUrl));
  }

  startTracking(trackEvent, {
    session,
    statisticsConfig,
    eventType,
    dataset,
    resourceUrl,
  });

  return true;
};
