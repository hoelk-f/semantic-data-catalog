import {
  downloadCatalogResource,
  openDatasetAccess,
} from "./catalogActions";
import { CATALOG_EVENT_TYPES } from "./statistics";

const dataset = {
  datasetUrl: "https://pod.example/catalog/ds/air.ttl#it",
  title: "Air quality",
  is_public: false,
};

const createBrowser = (order) => ({
  document: {
    createElement: () => ({
      click: () => order.push("click"),
    }),
  },
  URL: {
    createObjectURL: () => "blob:test",
    revokeObjectURL: () => order.push("revoke"),
  },
});

describe("catalog resource actions", () => {
  test("records a dataset download only after a successful blob fetch", async () => {
    const order = [];
    const session = {
      info: { isLoggedIn: true },
      fetch: jest.fn(async () => {
        order.push("fetch");
        return {
          ok: true,
          blob: async () => {
            order.push("blob");
            return {};
          },
        };
      }),
    };
    const trackEvent = jest.fn((event) => {
      order.push(`track:${event.eventType}`);
    });

    await downloadCatalogResource({
      session,
      dataset,
      resourceUrl: "https://pod.example/files/air.csv",
      fileName: "air.csv",
      eventType: CATALOG_EVENT_TYPES.datasetDownload,
      statisticsConfig: { enabled: true },
      trackEvent,
      browser: createBrowser(order),
    });

    expect(order).toEqual([
      "fetch",
      "blob",
      "click",
      "revoke",
      "track:dataset_download",
    ]);
    expect(session.fetch).toHaveBeenCalledWith(
      "https://pod.example/files/air.csv",
      expect.objectContaining({ cache: "no-store", redirect: "error" })
    );
  });

  test("can open a public external download without recording a failed fetch", async () => {
    const order = [];
    const trackEvent = jest.fn((event) => {
      order.push(`track:${event.eventType}`);
    });
    const openLink = jest.fn(() => order.push("open"));
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await downloadCatalogResource({
      session: {
        info: { isLoggedIn: true },
        fetch: jest.fn(async () => {
          order.push("fetch");
          return { ok: false };
        }),
      },
      dataset: { ...dataset, is_public: true },
      resourceUrl: "https://source.example/air.csv",
      fileName: "air.csv",
      eventType: CATALOG_EVENT_TYPES.datasetDownload,
      trackEvent,
      openLink,
    });

    expect(order).toEqual(["fetch", "open"]);
    expect(trackEvent).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  test.each([
    [403, "restricted"],
    [401, "unknown"],
    [503, "unknown"],
  ])("an HTTP %i from a protected file is reported without starting another download", async (status, state) => {
    const fetch = jest.fn().mockResolvedValue({ ok: false, status });
    const openLink = jest.fn(), trackEvent = jest.fn(), onAccessResult = jest.fn();
    const order = [];

    const downloaded = await downloadCatalogResource({
      session: { info: { isLoggedIn: true }, fetch },
      dataset,
      resourceUrl: "https://source.example/model.ttl",
      fileName: "model.ttl",
      eventType: CATALOG_EVENT_TYPES.semanticModelDownload,
      trackEvent,
      openLink,
      onAccessResult,
      browser: createBrowser(order),
    });

    expect(downloaded).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onAccessResult).toHaveBeenCalledWith(state);
    expect(openLink).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  test("a network error leaves protected access unconfirmed and never opens a direct link", async () => {
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const openLink = jest.fn(), trackEvent = jest.fn(), onAccessResult = jest.fn();
    const downloaded = await downloadCatalogResource({
      session: { info: { isLoggedIn: true }, fetch: jest.fn().mockRejectedValue(new TypeError("Network error")) },
      dataset, resourceUrl: "https://pod.example/files/air.csv", trackEvent, openLink, onAccessResult,
    });
    consoleSpy.mockRestore();
    expect(downloaded).toBe(false);
    expect(onAccessResult).toHaveBeenCalledWith("unknown");
    expect(openLink).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  test("a protected download needs an active session even if catalog metadata lacks an access flag", async () => {
    const openLink = jest.fn(), trackEvent = jest.fn(), onAccessResult = jest.fn();
    const guest = jest.spyOn(global, "fetch").mockRejectedValue(new Error("Unexpected guest request"));
    const downloaded = await downloadCatalogResource({
      session: null, resourceUrl: "https://pod.example/files/air.csv", trackEvent, openLink, onAccessResult,
    });
    expect(guest).not.toHaveBeenCalled();
    guest.mockRestore();
    expect(downloaded).toBe(false);
    expect(onAccessResult).toHaveBeenCalledWith("unknown");
    expect(openLink).not.toHaveBeenCalled();
  });

  test("a cancelled transfer does not save bytes or publish stale access state", async () => {
    const controller = new AbortController();
    const response = { ok: true, blob: async () => { controller.abort(); return {}; } };
    const fetch = jest.fn().mockResolvedValue(response);
    const openLink = jest.fn(), onAccessResult = jest.fn(), trackEvent = jest.fn(), order = [];
    expect(await downloadCatalogResource({
      session: { info: { isLoggedIn: true }, fetch }, dataset, resourceUrl: "https://pod.example/files/air.csv",
      signal: controller.signal, onAccessResult, openLink, trackEvent, browser: createBrowser(order),
    })).toBe(false);
    expect(fetch).toHaveBeenCalledWith("https://pod.example/files/air.csv", expect.objectContaining({ signal: controller.signal }));
    expect(onAccessResult).not.toHaveBeenCalled();
    expect(openLink).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  test("a protected transfer cannot fall back to a direct link if the browser cannot save the file", async () => {
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const openLink = jest.fn(), trackEvent = jest.fn();
    const response = { ok: true, blob: async () => ({}) };
    const downloaded = await downloadCatalogResource({
      session: { info: { isLoggedIn: true }, fetch: jest.fn().mockResolvedValue(response) },
      dataset, resourceUrl: "https://pod.example/files/air.csv", openLink, trackEvent, browser: { URL: null },
    });
    consoleSpy.mockRestore();
    expect(downloaded).toBe(false);
    expect(openLink).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  test("opens an access URL without recording a statistics event", () => {
    const order = [];
    const trackEvent = jest.fn(() => order.push("track"));
    const windowRef = {
      open: jest.fn(() => order.push("open")),
    };

    expect(openDatasetAccess({
      session: {},
      dataset,
      resourceUrl: "https://source.example/air",
      statisticsConfig: { enabled: true },
      trackEvent,
      windowRef,
    })).toBe(true);

    expect(order).toEqual(["open"]);
    expect(trackEvent).not.toHaveBeenCalled();
  });
});
