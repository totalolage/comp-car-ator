// T2 navigation headers through `get()` against local servers: Authorization stays on the
// request's origin until a main-frame hop leaves it, and the caller's Cookie never goes out.
// The Chrome tests run when CCA_HTTP_T2_TEST=1 (see ADR 0005).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLiveHttp } from "./index.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Request headers by `host + path`, in arrival order. */
const seen: { at: string; headers: IncomingMessage["headers"] }[] = [];
let handler: Handler = (_req, res) => res.end();
const record = (req: IncomingMessage, res: ServerResponse) => {
  // Chrome asks for a favicon on its own schedule.
  if (req.url === "/favicon.ico") return res.writeHead(404).end();
  seen.push({ at: `${req.headers.host}${req.url}`, headers: req.headers });
  handler(req, res);
};
const serverA = createServer(record);
const serverB = createServer(record);
/** Origin A, the same port under another host name, and origin B on another port. */
let a = "";
let aByName = "";
let b = "";

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

beforeAll(async () => {
  const [portA, portB] = await Promise.all([listen(serverA), listen(serverB)]);
  a = `http://127.0.0.1:${portA}`;
  aByName = `http://localhost:${portA}`;
  b = `http://127.0.0.1:${portB}`;
});
afterAll(async () => {
  await Promise.all(
    [serverA, serverB].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});
beforeEach(() => {
  seen.length = 0;
});

/** The headers of the request to `url` (origin + path). */
const headersAt = (url: string) => {
  const { host, pathname } = new URL(url);
  const found = seen.filter((hit) => hit.at === `${host}${pathname}`);
  expect(found, `requests to ${url}`).toHaveLength(1);
  return (found[0] as (typeof seen)[number]).headers;
};

const redirect = (res: ServerResponse, to: string) => res.writeHead(302, { location: to }).end();
const html = (res: ServerResponse, body: string, extra: Record<string, string> = {}) =>
  res.writeHead(200, { "content-type": "text/html", ...extra }).end(body);

const caller = {
  authorization: "Bearer synthetic",
  "x-test-token": "abc",
  cookie: "caller=1",
};

describe("T2 navigation headers", () => {
  it("refuses Authorization on Camoufox before starting a browser", async () => {
    const http = createLiveHttp({
      hostIntervalMs: 0,
      attempts: 1,
      browser: { engine: "camoufox" },
    });
    try {
      await expect(
        http.get({ url: `${a}/camoufox`, minTier: "T2", headers: { Authorization: "Bearer x" } }),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: expect.stringContaining("cannot keep Authorization"),
        }),
      });
      expect(seen).toEqual([]);
    } finally {
      await http.close();
    }
  });
});

describe.skipIf(!process.env.CCA_HTTP_T2_TEST)("T2 navigation headers in Chrome", () => {
  let http: ReturnType<typeof createLiveHttp>;
  beforeAll(async () => {
    http = createLiveHttp({ hostIntervalMs: 0, browser: { engine: "patchright" } });
    // Put a cookie in the browser's jar for origin A.
    handler = (_req, res) => html(res, "<p>jar</p>", { "set-cookie": "jar=1; Path=/" });
    await http.get({ url: `${a}/jar`, minTier: "T2" });
  }, 120_000);
  afterAll(() => http.close());

  it("keeps Authorization on same-origin redirect hops and sends the jar's cookies, not the caller's", async () => {
    handler = (req, res) =>
      req.url === "/start" ? redirect(res, "/next") : html(res, "<p>landed</p>");
    const page = await http.get({ url: `${a}/start`, minTier: "T2", headers: caller });
    expect(page.body).toContain("landed");
    for (const path of ["/start", "/next"]) {
      const headers = headersAt(`${a}${path}`);
      expect(headers).toMatchObject({ authorization: "Bearer synthetic", "x-test-token": "abc" });
      expect(headers.cookie).toContain("jar=1");
      expect(headers.cookie).not.toContain("caller=1");
    }
  }, 120_000);

  for (const [change, other] of [
    ["port", () => b],
    ["host", () => aByName],
  ] as const) {
    it(`drops Authorization for good once a redirect changes the ${change}, even back on the origin`, async () => {
      handler = (req, res) => {
        if (req.url === "/away") redirect(res, `${other()}/elsewhere`);
        else if (req.url === "/elsewhere") redirect(res, `${a}/back`);
        else html(res, "<p>back</p>");
      };
      const page = await http.get({ url: `${a}/away`, minTier: "T2", headers: caller });
      expect(page.body).toContain("back");
      expect(headersAt(`${a}/away`)).toMatchObject({ authorization: "Bearer synthetic" });
      const elsewhere = headersAt(`${other()}/elsewhere`);
      expect(elsewhere).not.toHaveProperty("authorization");
      expect(elsewhere).not.toHaveProperty("x-test-token");
      expect(elsewhere.cookie ?? "").not.toContain("caller=1");
      const back = headersAt(`${a}/back`);
      expect(back).not.toHaveProperty("authorization");
      expect(back).toMatchObject({ "x-test-token": "abc" });
      expect(back.cookie).toContain("jar=1");
      expect(back.cookie).not.toContain("caller=1");
    }, 120_000);
  }

  it("sends Authorization on a challenge's same-origin reload with the cookie it set", async () => {
    handler = (req, res) => {
      if (req.headers.cookie?.includes("passed=1")) return html(res, "<p>the page</p>");
      // Akamai's interstitial: it runs its sensor, sets a cookie and reloads.
      html(
        res,
        `<div id="sec-if-cpt-container"></div><script>setTimeout(() => { document.cookie = "passed=1"; location.reload(); }, 300)</script>`,
      );
    };
    const page = await http.get({ url: `${a}/challenge`, minTier: "T2", headers: caller });
    expect(page.body).toContain("the page");
    expect(seen).toHaveLength(2);
    for (const { headers } of seen) {
      expect(headers).toMatchObject({ authorization: "Bearer synthetic" });
      expect(headers.cookie).not.toContain("caller=1");
    }
    expect(seen[1]?.headers.cookie).toContain("passed=1");
  }, 120_000);

  it("keeps the caller's headers off subresources and frames", async () => {
    handler = (req, res) => {
      if (req.url === "/sub.js") return res.writeHead(200).end("");
      if (req.url === "/frame") return html(res, "<p>frame</p>");
      html(res, `<script src="/sub.js"></script><iframe src="/frame"></iframe><p>ok</p>`);
    };
    await http.get({ url: `${a}/framed`, minTier: "T2", headers: caller });
    // The frame and script may still be loading when the page is returned.
    await expect.poll(() => seen.length).toBe(3);
    expect(headersAt(`${a}/framed`)).toMatchObject({ authorization: "Bearer synthetic" });
    for (const path of ["/sub.js", "/frame"]) {
      const headers = headersAt(`${a}${path}`);
      expect(headers).not.toHaveProperty("authorization");
      expect(headers).not.toHaveProperty("x-test-token");
      expect(headers.cookie).not.toContain("caller=1");
    }
  }, 120_000);
});
