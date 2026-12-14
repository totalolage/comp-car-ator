import { fileURLToPath } from "node:url";
import { fsLoader } from "@cca/bundle/node";
import { openModel } from "@cca/catalog";
import { parseHTML } from "linkedom";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { firstPage } from "../lib/listing-view.ts";
import ModelExplorer from "./ModelExplorer.tsx";

const sample = fsLoader(
  fileURLToPath(new URL("../../../../fixtures/sample-bundle", import.meta.url)),
);
const modelId = "skoda/octavia";
const first = "/model/skoda/octavia/first.json.gz";

afterEach(() => {
  render(null, document.body);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function visit(search: string) {
  const { document } = parseHTML("<html><body></body></html>");
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", new URL(`https://example.test/model/${modelId}/${search}`));
  const view = await openModel(sample, modelId);
  if (!view) throw new Error("Missing sample Model");
  const initial = await firstPage(view);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    requests.push(url.pathname);
    if (url.pathname === first) return new Response(JSON.stringify(initial));
    const path = /^\/bundle\/(.+)\.gz$/.exec(url.pathname)?.[1];
    const body = path && (await sample(path));
    return body ? new Response(body) : new Response(null, { status: 404 });
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(() => {
    render(
      h(ModelExplorer, {
        lang: "en",
        modelId,
        total: initial.total,
        initialStats: [],
        names: {},
        history: view.history,
      }),
      document.body,
    );
  });
  await vi.waitFor(() => expect(document.querySelector("[data-listing]")).toBeTruthy());
  // Include requests from effects scheduled by the render that showed the Listings.
  await vi.runAllTimersAsync();
  return requests;
}

it("opens an unfiltered Model with only its first page", async () => {
  expect(await visit("")).toEqual([first]);
});

it("opens a filtered Model directly without fetching the catalog or first page", async () => {
  expect(await visit("?market=DE")).toEqual([
    "/bundle/manifest.json.gz",
    "/bundle/models/skoda/octavia/index.json.gz",
    "/bundle/models/skoda/octavia/0.json.gz",
  ]);
});
