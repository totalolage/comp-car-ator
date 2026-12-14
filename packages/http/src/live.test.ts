// Tests the live adapter through `get()` against a local HTTP server: real T0 (fetch) and T1
// (Impit), the raw response cache, and T2 when CCA_HTTP_T2_TEST=1 (needs Chrome, see ADR 0005).
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBrowserFetcher } from "./browser.ts";
import { createCachedHttp } from "./cache.ts";
import { createLiveHttp, type Http, HttpBlockedError, type Page } from "./index.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let handler: Handler = (_req, res) => res.end();
const hits: string[] = [];
let base = "";
const server = createServer((req, res) => {
  hits.push(req.url ?? "");
  handler(req, res);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  hits.length = 0;
});

/** Cloudflare-style UA rule: a challenge for clients without Chrome client hints. */
const challengeUnlessBrowser: Handler = (req, res) => {
  if (!req.headers["sec-ch-ua"]) {
    res.writeHead(403, { "cf-mitigated": "challenge", "content-type": "text/html" });
    res.end("<title>Just a moment...</title>");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<h1>listing</h1><p>${req.headers["accept-language"]}</p>`);
};

describe("caller headers on redirects", () => {
  for (const tier of ["T1", "T2"] as const) {
    it.skipIf(tier === "T2" && !process.env.CCA_HTTP_T2_TEST)(
      `${tier} strips a lone caller Cookie on a cross-origin stream redirect`,
      tier === "T2" ? { timeout: 120_000 } : {},
      async ({ onTestFinished }) => {
        const http = createLiveHttp({ attempts: 1, browser: tier === "T2" ? {} : false });
        onTestFinished(() => http.close());
        const cookies: (string | undefined)[] = [];
        handler = (req, res) => {
          cookies.push(req.headers.cookie);
          if (req.url === "/start") {
            res.writeHead(302, { location: "/same" }).end();
          } else if (req.url === "/same") {
            const path = tier === "T2" ? Buffer.from("/škoda").toString("latin1") : "/download";
            res.writeHead(302, { location: base.replace("127.0.0.1", "localhost") + path }).end();
          } else res.end("done");
        };
        const page = await http.get({
          url: `${base}/start`,
          minTier: tier,
          stream: true,
          headers: { Cookie: "caller=one" },
        });
        expect(cookies).toEqual(["caller=one", "caller=one", undefined]);
        expect(hits).toEqual(["/start", "/same", tier === "T2" ? "/%C5%A1koda" : "/download"]);
        expect(page.chunks).toBeDefined();
        if (page.chunks) expect(await text(page.chunks)).toBe("done");
      },
    );
  }

  for (const tier of ["T0", "T1", "T2"] as const) {
    it.skipIf(tier === "T2" && !process.env.CCA_HTTP_T2_TEST)(
      `${tier} retains same-origin headers and strips them permanently after a port change`,
      tier === "T2" ? { timeout: 120_000 } : {},
      async ({ onTestFinished }) => {
        const http = createLiveHttp({ attempts: 1, browser: tier === "T2" ? {} : false });
        onTestFinished(() => http.close());
        const seen: (string | undefined)[][] = [];
        const other = createServer((req, res) => handler(req, res));
        await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
        onTestFinished(() => {
          other.close();
          other.closeAllConnections();
        });
        const target = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
        handler = (req, res) => {
          const { authorization, cookie } = req.headers;
          seen.push([req.url, authorization, cookie]);
          if (req.url === "/start") {
            res.writeHead(307, { location: "/same", "set-cookie": "jar=one; Path=/" }).end();
          } else if (req.url === "/same") {
            res.writeHead(302, { location: `${target}/other` }).end();
          } else if (req.url === "/other") {
            res.writeHead(308, { location: `${base}/back` }).end();
          } else {
            res.end("done");
          }
        };
        const page = await http.get({
          url: `${base}/start`,
          minTier: tier,
          binary: true,
          headers: { Authorization: "synthetic", CoOkIe: "caller=one" },
        });
        const managed = tier === "T2" ? "jar=one" : undefined;
        expect(seen).toEqual([
          ["/start", "synthetic", "caller=one"],
          ["/same", "synthetic", "caller=one"],
          ["/other", undefined, managed],
          ["/back", undefined, managed],
        ]);
        expect(page.url).toBe(`${base}/back`);
        expect(new TextDecoder().decode(page.bytes)).toBe("done");
      },
    );
  }
});

describe("live Http", () => {
  it("stops a retryable fetch and its queue at close, even without T2", async () => {
    const held = holdResponse("/slow");
    handler = held.handle;
    const http = createLiveHttp({ browser: false, hostIntervalMs: 0 });
    const pending = http.get({ url: `${base}/slow`, signal: new AbortController().signal });
    await held.arrival;
    const queued = http.get(`${base}/queued`);
    const rejected = Promise.all(
      [pending, queued].map((request) => expect(request).rejects.toThrow("Http is closed")),
    );
    await http.close();
    await rejected;
    await expect(http.get(base)).rejects.toThrow("Http is closed");
    expect(hits).toEqual(["/slow"]);
  });

  it("cannot launch a profile across or after browser shutdown", async ({ onTestFinished }) => {
    const profileDir = await mkdtemp(join(tmpdir(), "cca-http-profile-"));
    onTestFinished(() => rm(profileDir, { recursive: true, force: true }));
    const browser = createBrowserFetcher({ profileDir }, 1000);
    const fetch = () => browser.fetch({ url: base, headers: {}, binary: false, stream: false });
    const waiting = fetch();
    await browser.close();
    await expect(waiting).rejects.toThrow("Browser is closed");
    await expect(fetch()).rejects.toThrow("Browser is closed");
    // A launch writes Chrome preferences before it can reach the server.
    expect(await readdir(profileDir)).toEqual([]);
    expect(hits).toEqual([]);
  });

  it("serves T0 pages with the final URL, decoded charset and browser headers", async () => {
    handler = (req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { location: "/new" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=windows-1250" });
      // "Škoda" in windows-1250, followed by the User-Agent the server saw.
      res.end(
        Buffer.concat([Buffer.from([0x8a]), Buffer.from(`koda ${req.headers["user-agent"]}`)]),
      );
    };
    const page = await createLiveHttp({ hostIntervalMs: 0 }).get(`${base}/old`);
    expect(page).toMatchObject({ url: `${base}/new`, status: 200, tier: "T0" });
    expect(page.body).toMatch(/^Škoda Mozilla\/5\.0 .*Chrome\//);
  });

  it("escalates from T0 to T1 (Impit) on a bot challenge", async () => {
    handler = challengeUnlessBrowser;
    const page = await createLiveHttp({ hostIntervalMs: 0 }).get({
      url: `${base}/list`,
      locale: "de",
    });
    expect(page).toMatchObject({ status: 200, tier: "T1" });
    expect(page.body).toContain("de-DE");
    expect(hits).toEqual(["/list", "/list"]);
  });

  it("starts at T1 when the request asks for it", async () => {
    handler = challengeUnlessBrowser;
    const page = await createLiveHttp({ hostIntervalMs: 0 }).get({
      url: `${base}/x`,
      minTier: "T1",
    });
    expect(page.tier).toBe("T1");
    expect(hits).toEqual(["/x"]);
  });

  it("rejects with HttpBlockedError when T1 is challenged too, then stops asking the host", async () => {
    handler = (_req, res) => {
      res.writeHead(403, { server: "AkamaiGHost" }).end("Access Denied");
    };
    const http = createLiveHttp({ hostIntervalMs: 0, maxConsecutiveBlocks: 1, browser: false });
    await expect(http.get(`${base}/a`)).rejects.toMatchObject({ marker: "akamai", tier: "T1" });
    await expect(http.get(`${base}/b`)).rejects.toBeInstanceOf(HttpBlockedError);
    expect(hits).toEqual(["/a", "/a"]);
  });

  it("keeps a credentialed T1 form on 307 and switches to GET on 303", async () => {
    const methods: string[] = [];
    handler = (req, res) => {
      methods.push(`${req.method} ${req.url}`);
      if (req.url === "/form") res.writeHead(307, { location: "/forward" }).end();
      else if (req.url === "/forward") res.writeHead(303, { location: "/result" }).end();
      else res.end("done");
    };
    const http = createLiveHttp({ attempts: 1, browser: false });
    await http.get({
      url: `${base}/form`,
      minTier: "T1",
      headers: { Authorization: "synthetic" },
      form: { query: "test" },
    });
    expect(methods).toEqual(["POST /form", "POST /forward", "GET /result"]);
  });

  it("POSTs a form body at T0, and again at T1 after a 403", async () => {
    // A gateway that refuses clients without Chrome client hints, echoing what it was sent.
    handler = (req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const seen = `${req.method} ${req.headers["content-type"]} ${body}`;
        if (!req.headers["sec-ch-ua"]) res.writeHead(403).end(seen);
        else res.writeHead(200).end(seen);
      });
    };
    const http = createLiveHttp({ hostIntervalMs: 0, browser: false });
    const page = await http.get({
      url: `${base}/sql`,
      form: { query: "SELECT 'CZ' AS x", p: "1" },
    });
    const sent =
      "POST application/x-www-form-urlencoded;charset=UTF-8 query=SELECT+%27CZ%27+AS+x&p=1";
    expect(page).toMatchObject({ status: 200, tier: "T1", body: sent });
    expect(hits).toEqual(["/sql", "/sql"]);
  });

  it("returns raw bytes for binary requests", async () => {
    handler = (_req, res) => {
      res
        .writeHead(200, { "content-type": "application/pdf" })
        .end(Buffer.from([0x25, 0x50, 0x44, 0x46]));
    };
    const page = await createLiveHttp({ hostIntervalMs: 0 }).get({
      url: `${base}/a.pdf`,
      binary: true,
    });
    expect([...(page.bytes ?? [])]).toEqual([0x25, 0x50, 0x44, 0x46]);
    expect(page.body).toBe("");
  });
});

describe("raw response cache", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cca-http-cache-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("rejects even a cache hit after close", async () => {
    handler = (_req, res) => res.end("cached");
    const http = createLiveHttp({ cache: { dir } });
    await http.get(base);
    const lookup = http.get(base);
    await http.close();
    await expect(lookup).rejects.toThrow("Http is closed");
    await expect(http.get(base)).rejects.toThrow("Http is closed");
  });

  it("serves a repeated request from disk without touching the network", async () => {
    let n = 0;
    handler = (_req, res) => res.end(`page ${++n}`);
    const first = await createLiveHttp({ hostIntervalMs: 0, cache: { dir } }).get(
      `${base}/p?b=2&a=1`,
    );
    // A new Http (a later process in the same run) reads the same directory.
    const second = await createLiveHttp({ hostIntervalMs: 0, cache: { dir } }).get(
      `${base}/p?a=1&b=2`,
    );
    expect(second).toEqual(first);
    expect(second.body).toBe("page 1");
    expect(hits).toHaveLength(1);
  });

  it("keeps binary and text requests for one URL apart", async () => {
    handler = (_req, res) => res.end("data");
    const http = createLiveHttp({ hostIntervalMs: 0, cache: { dir } });
    await http.get(`${base}/d`);
    const binary = await http.get({ url: `${base}/d`, binary: true });
    expect(new TextDecoder().decode(binary.bytes)).toBe("data");
    expect(hits).toHaveLength(2);
  });

  it("keys form requests on their fields, in any order", async () => {
    handler = (req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => res.end(body));
    };
    const http = createLiveHttp({ hostIntervalMs: 0, cache: { dir } });
    await http.get({ url: `${base}/sql`, form: { query: "a", p: "1" } });
    const again = await http.get({ url: `${base}/sql`, form: { p: "1", query: "a" } });
    const other = await http.get({ url: `${base}/sql`, form: { query: "a", p: "2" } });
    expect([again.body, other.body]).toEqual(["query=a&p=1", "query=a&p=2"]);
    expect(hits).toHaveLength(2);
  });

  it("does not store 5xx responses or blocks", async () => {
    handler = (_req, res) => res.writeHead(500).end("down");
    const http = createLiveHttp({ hostIntervalMs: 0, attempts: 1, cache: { dir } });
    expect((await http.get(`${base}/e`)).status).toBe(500);
    handler = (_req, res) => res.writeHead(403, { "cf-mitigated": "challenge" }).end();
    await expect(http.get(`${base}/f`)).rejects.toBeInstanceOf(HttpBlockedError);
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  });

  it("fetches again once an entry is older than maxAgeMs", async () => {
    let t = 0;
    let n = 0;
    const inner: Http = {
      get: async (r) =>
        ({ url: String(r), status: 200, headers: {}, body: `v${++n}`, tier: "T0" }) satisfies Page,
    };
    const http = createCachedHttp(inner, { dir, maxAgeMs: 1000, now: () => t });
    expect((await http.get("https://a.example/")).body).toBe("v1");
    t = 1000;
    expect((await http.get("https://a.example/")).body).toBe("v1");
    t = 1001;
    expect((await http.get("https://a.example/")).body).toBe("v2");
  });
});

describe.skipIf(!process.env.CCA_HTTP_T2_TEST)("T2 browser (CCA_HTTP_T2_TEST=1)", () => {
  let http: ReturnType<typeof createLiveHttp>;
  const seen = new Map<string, IncomingMessage["headers"]>();
  beforeAll(() => {
    http = createLiveHttp({ hostIntervalMs: 0, browser: { engine: "patchright" } });
  });
  afterAll(() => http.close());
  beforeEach(() => seen.clear());

  it("can start a fresh profile after idle cleanup", async () => {
    const client = createLiveHttp({ hostIntervalMs: 0, browser: { idleCloseMs: 100 } });
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "visited=yes" });
      res.end(req.headers.cookie ?? "fresh");
    };
    const request = { url: base, minTier: "T2" } as const;
    try {
      expect((await client.get(request)).body).toContain("fresh");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await client.get(request)).body).toContain("fresh");
    } finally {
      await client.close();
    }
  }, 120_000);

  /** Records each request's headers by path, then hands it to `inner`. */
  const recording =
    (inner: Handler): Handler =>
    (req, res) => {
      seen.set(new URL(req.url ?? "", base).pathname, req.headers);
      inner(req, res);
    };

  it("renders the page in Chrome when the request starts at T2", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<body><script>document.body.append("rendered by js")</script></body>`);
    };
    const page = await http.get({ url: `${base}/t2`, minTier: "T2" });
    expect(page).toMatchObject({ status: 200, tier: "T2" });
    expect(page.body).toContain("rendered by js");
  }, 120_000);

  it("takes the request's locale as Chrome's language and does not flag itself as automated", async () => {
    handler = recording((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<body><script>document.body.append(navigator.languages.join(" ") + " webdriver=" + navigator.webdriver)</script></body>`,
      );
    });
    const page = await http.get({ url: `${base}/locale`, minTier: "T2", locale: "de" });
    expect(seen.get("/locale")?.["accept-language"]).toMatch(/^de-DE\b/);
    expect(page.body).toMatch(/<body>.*de-DE/);
    // Chrome flags itself as automated when its DevTools port is 0; Akamai denies that.
    expect(page.body).toContain("webdriver=false");
  }, 120_000);

  it("waits for an interstitial challenge to reload into the page", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.headers.cookie?.includes("passed=1")) {
        res.end("<p>the page</p>");
        return;
      }
      // Akamai's interstitial: it runs its sensor, sets a cookie and reloads.
      res.end(
        `<div id="sec-if-cpt-container"></div><script>setTimeout(() => { document.cookie = "passed=1"; location.reload(); }, 500)</script>`,
      );
    };
    const page = await http.get({ url: `${base}/interstitial`, minTier: "T2" });
    expect(page).toMatchObject({ status: 200, tier: "T2" });
    expect(page.body).toContain("the page");
  }, 120_000);

  it("rejects an aborted fetch at once while a challenge is being waited out", async () => {
    const challenge = stuckChallenge();
    handler = challenge.handle;
    const controller = new AbortController();
    const pending = http.get({ url: `${base}/stuck`, minTier: "T2", signal: controller.signal });
    pending.catch(() => {});
    await challenge.waiting;
    const abortedAt = Date.now();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // Unfixed, the fetch waits out the 20 s challenge allowance first.
    expect(Date.now() - abortedAt).toBeLessThan(1000);
  }, 120_000);

  it("rejects a fetch at close() while a challenge is being waited out", async () => {
    const challenge = stuckChallenge();
    handler = challenge.handle;
    const pending = http.get({ url: `${base}/stuck`, minTier: "T2" });
    pending.catch(() => {});
    try {
      await Promise.race([
        challenge.waiting,
        pending.then(() => Promise.reject(new Error("the fetch ended before the challenge"))),
      ]);
      const closedAt = Date.now();
      await http.close();
      await expect(pending).rejects.toThrow("Http is closed");
      expect(Date.now() - closedAt).toBeLessThan(1000);
    } finally {
      await http.close();
      http = createLiveHttp({ hostIntervalMs: 0, browser: { engine: "patchright" } });
    }
  }, 120_000);

  it("sends the caller's headers on the navigation, not on the page's subresources", async () => {
    handler = recording((req, res) => {
      if (req.url === "/sub.js") {
        res.writeHead(200, { "content-type": "text/javascript" }).end("");
        return;
      }
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "seen=1" });
      res.end(`<script src="/sub.js"></script><p>ok</p>`);
    });
    await http.get({ url: `${base}/first`, minTier: "T2" });
    seen.clear();
    await http.get({
      url: `${base}/headers`,
      minTier: "T2",
      headers: { "X-Test-Token": "abc", referer: `${base}/from` },
    });
    expect(seen.get("/headers")).toMatchObject({
      "x-test-token": "abc",
      referer: `${base}/from`,
      cookie: expect.stringContaining("seen=1"),
      "user-agent": expect.stringContaining("Chrome/"),
    });
    expect(seen.get("/sub.js")).toBeDefined();
    expect(seen.get("/sub.js")).not.toHaveProperty("x-test-token");
  }, 120_000);

  it("fetches binary requests with the browser's cookies and hands back the ones they change", async () => {
    handler = recording((req, res) => {
      if (req.url === "/a.pdf") {
        res.writeHead(200, {
          "content-type": "application/pdf",
          // A new cookie, a deletion, and an attribute-only change (now hidden from scripts).
          "set-cookie": ["pdf=1", "page=; Max-Age=0", "flag=1; HttpOnly"],
        });
        res.end(Buffer.from([0x25, 0x50, 0x44, 0x46]));
        return;
      }
      res.writeHead(200, { "content-type": "text/html", "set-cookie": ["page=1", "flag=1"] });
      res.end("ok");
    });
    await http.get({ url: `${base}/page`, minTier: "T2" });
    const pdf = await http.get({
      url: `${base}/a.pdf`,
      minTier: "T2",
      binary: true,
      headers: { "x-test-token": "abc" },
    });
    expect(pdf).toMatchObject({ status: 200, tier: "T2" });
    expect([...(pdf.bytes ?? [])]).toEqual([0x25, 0x50, 0x44, 0x46]);
    expect(seen.get("/a.pdf")).toMatchObject({
      cookie: expect.stringContaining("page=1"),
      "x-test-token": "abc",
      "user-agent": expect.stringContaining("Chrome/"),
    });
    handler = recording((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<body><script>document.body.append("js sees: " + document.cookie)</script></body>`);
    });
    const after = await http.get({ url: `${base}/after`, minTier: "T2" });
    expect(seen.get("/after")?.cookie).toContain("pdf=1");
    expect(seen.get("/after")?.cookie).toContain("flag=1");
    expect(seen.get("/after")?.cookie).not.toContain("page=");
    expect(after.body).toContain("js sees: ");
    expect(after.body).not.toContain("flag=1");
  }, 120_000);

  it("keeps a cookie a page changed while a binary fetch to another host ran", async () => {
    // A second host (pacing is per hostname), so the page fetch runs during the binary one.
    let release: () => void = () => {};
    const held = holdResponse("/held.bin", new Promise<void>((resolve) => (release = resolve)));
    const other = createServer(held.handle);
    await new Promise<void>((resolve) => other.listen(0, "localhost", resolve));
    const otherBase = `http://localhost:${(other.address() as AddressInfo).port}`;
    try {
      handler = recording((req, res) => {
        const value = new URL(req.url ?? "", base).searchParams.get("set");
        if (value) res.setHeader("set-cookie", `shared=${value}`);
        res.end("ok");
      });
      await http.get({ url: `${base}/?set=1`, minTier: "T2" });
      const binary = http.get({ url: `${otherBase}/held.bin`, minTier: "T2", binary: true });
      await held.arrival;
      await http.get({ url: `${base}/?set=2`, minTier: "T2" });
      release();
      await binary;
      await http.get({ url: `${base}/check`, minTier: "T2" });
      expect(seen.get("/check")?.cookie).toContain("shared=2");
    } finally {
      release();
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  }, 120_000);

  it("keeps a refreshed cookie whose seeded copy expired while a binary fetch ran", async () => {
    let release: () => void = () => {};
    const held = holdResponse("/held.bin", new Promise<void>((resolve) => (release = resolve)));
    const other = createServer(held.handle);
    await new Promise<void>((resolve) => other.listen(0, "localhost", resolve));
    const otherBase = `http://localhost:${(other.address() as AddressInfo).port}`;
    try {
      handler = recording((req, res) => {
        const value = new URL(req.url ?? "", base).searchParams.get("set");
        if (value) res.setHeader("set-cookie", value);
        res.end("ok");
      });
      await http.get({ url: `${base}/?set=session=old;Max-Age=3`, minTier: "T2" });
      const oldExpiry = Date.now() + 3000;
      const binary = http.get({ url: `${otherBase}/held.bin`, minTier: "T2", binary: true });
      await held.arrival;
      // The binary fetch took its cookie snapshot while session=old was still live.
      expect(Date.now()).toBeLessThan(oldExpiry);
      await http.get({ url: `${base}/?set=session=new;Max-Age=3600`, minTier: "T2" });
      await new Promise((resolve) => setTimeout(resolve, oldExpiry + 1000 - Date.now()));
      release();
      await binary;
      await http.get({ url: `${base}/check`, minTier: "T2" });
      expect(seen.get("/check")?.cookie).toContain("session=new");
    } finally {
      release();
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  }, 120_000);

  it("closes the connection of an aborted binary fetch", async () => {
    const held = holdResponse("/slow.zip");
    handler = held.handle;
    const controller = new AbortController();
    const pending = http.get({
      url: `${base}/slow.zip`,
      minTier: "T2",
      binary: true,
      signal: controller.signal,
    });
    await held.arrival;
    const abortedAt = Date.now();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // Unfixed, the connection stays open until the server ends the response 5 s later.
    expect((await held.closure) - abortedAt).toBeLessThan(2000);
  }, 120_000);

  it("closes the connection of a binary fetch still running at close()", async () => {
    const held = holdResponse("/slow.zip");
    handler = held.handle;
    const pending = http.get({ url: `${base}/slow.zip`, minTier: "T2", binary: true });
    pending.catch(() => {});
    try {
      // A fetch that fails before reaching the server (Chrome slow to start under memory
      // pressure, say) fails the test with its own error instead of a wait for the request.
      await Promise.race([
        held.arrival,
        pending.then(() => Promise.reject(new Error("the fetch ended before reaching the server"))),
      ]);
      const closedAt = Date.now();
      await http.close();
      expect((await held.closure) - closedAt).toBeLessThan(2000);
      await expect(pending).rejects.toThrow("Http is closed");
    } finally {
      await http.close();
      http = createLiveHttp({ hostIntervalMs: 0, browser: { engine: "patchright" } });
    }
  }, 120_000);
});

/**
 * Serves an Akamai interstitial that never clears. `waiting` resolves a moment after the
 * browser has loaded it (its script calls back), once T2 is waiting for it to navigate on.
 */
function stuckChallenge() {
  let loaded: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    loaded = () => setTimeout(resolve, 1000);
  });
  const handle: Handler = (req, res) => {
    if (req.url === "/stuck/loaded") {
      res.end();
      loaded();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<div id="sec-if-cpt-container"></div><script>fetch("/stuck/loaded")</script>`);
  };
  return { handle, waiting };
}

/**
 * Serves `path` slowly, the way a large download goes: the response ends after `release` settles
 * or 5 s. Reports when the request arrives and when its connection closes; other paths get "ok".
 */
function holdResponse(path: string, release: Promise<void> = new Promise(() => {})) {
  let arrived: () => void = () => {};
  let closed: (at: number) => void = () => {};
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const closure = new Promise<number>((resolve) => {
    closed = resolve;
  });
  const handle: Handler = (req, res) => {
    if (req.url !== path) {
      res.end("ok");
      return;
    }
    const timer = setTimeout(() => res.end("late"), 5000);
    void release.then(() => res.end("released"));
    res.on("close", () => {
      clearTimeout(timer);
      closed(Date.now());
    });
    arrived();
  };
  return { handle, arrival, closure };
}
