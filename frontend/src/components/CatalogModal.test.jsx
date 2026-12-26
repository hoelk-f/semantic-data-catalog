import React, { act } from "react";
import { createRoot } from "react-dom/client";
import CatalogModal from "./CatalogModal";
import PodContainerPicker from "./PodContainerPicker";
import StandaloneFooter from "../standalone/StandaloneFooter";

jest.mock("../solidSession", () => ({ session: { fetch: jest.fn() } }));
jest.mock("@inrupt/solid-client", () => ({
  getSolidDataset: async () => ({}), getContainedResourceUrlAll: () => [],
}));

let root, container;
beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

test("a click on the native dialog backdrop keeps the draft, cancel still works", () => {
  const close = jest.fn();
  act(() => root.render(<CatalogModal label="Dataset" onClose={close}><input /></CatalogModal>));
  const dialog = container.querySelector("dialog[open]");
  dialog.querySelector("input").value = "Weather readings";
  // A native dialog receives clicks on ::backdrop with the dialog itself as target.
  act(() => dialog.click());
  expect(close).not.toHaveBeenCalled();
  expect(dialog.querySelector("input").value).toBe("Weather readings");
  act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(close).toHaveBeenCalledTimes(1);
});

test("the nested folder dialog keeps its draft and Escape leaves the parent open", async () => {
  const close = jest.fn();
  await act(async () => root.render(<CatalogModal label="Dataset" onClose={close}>
    <PodContainerPicker webId="https://pod.example/demo/profile/card#me" onSelectPath={jest.fn()} />
  </CatalogModal>));
  act(() => container.querySelector(".pod-picker-new-folder-button").click());
  const field = container.querySelector("#pod-folder-name");
  field.value = "observations";
  act(() => container.querySelector(".pod-folder-modal-backdrop").click());
  expect(container.querySelector("#pod-folder-name")?.value).toBe("observations");
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(container.querySelector("#pod-folder-name")).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

test("legal information stays open until the user closes it", () => {
  act(() => root.render(<StandaloneFooter language="en" assetsBase="" />));
  act(() => container.querySelector(".ds-footer-legal button").click());
  const dialog = document.querySelector(".ds-legal-dialog[open]");
  act(() => dialog.click());
  expect(dialog.isConnected).toBe(true);
  act(() => dialog.querySelector("header button").click());
  expect(dialog.isConnected).toBe(false);
});
