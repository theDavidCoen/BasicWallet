/**
 * HTTPS-only parse, throw-on-http LNDHub/BTCPay, read-time mark.
 * Launch: node --import ./scripts/headless-preload.mjs --import tsx scripts/check-node-url-https.ts
 */

import http from "node:http";

const MAC = "cd".repeat(32);

let failed = 0;
function fail(name: string, detail?: string) {
  failed += 1;
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}
function pass(name: string) {
  console.log(`  PASS  ${name}`);
}
function assert(name: string, cond: boolean, detail?: string) {
  if (cond) pass(name);
  else fail(name, detail);
}

async function importOrCrash<T>(label: string, loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.log(`IMPORT_CRASH ${label} ${message}`);
    process.exit(1);
  }
}

function threwHttps(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /https/i.test(msg);
}

async function expectThrow(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    const value = await fn();
    fail(name, `accepted ${JSON.stringify(value)?.slice(0, 160)}`);
  } catch (e) {
    if (threwHttps(e)) pass(name);
    else fail(name, `threw without https: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function main() {
  console.log("check:node-url-https\n");

  const lndhub = await importOrCrash("../src/lightning/lndhub.ts", () => import("../src/lightning/lndhub"));
  const btcpay = await importOrCrash("../src/lightning/btcpayConfig.ts", () =>
    import("../src/lightning/btcpayConfig"),
  );
  const webdav = await importOrCrash("../src/nostr/homeServerWebdav.ts", () =>
    import("../src/nostr/homeServerWebdav"),
  );

  const parseLndHubUri = (lndhub as { parseLndHubUri: (raw: string) => unknown }).parseLndHubUri;
  const looksLikeLndHubUri = (lndhub as { looksLikeLndHubUri: (raw: string) => boolean }).looksLikeLndHubUri;
  const parseLndRestInline = (btcpay as { parseLndRestInline: (raw: string) => unknown }).parseLndRestInline;
  const parseBtcPayConfigJson = (btcpay as { parseBtcPayConfigJson: (data: unknown) => unknown }).parseBtcPayConfigJson;
  const extractBtcPayConfigUrl = (btcpay as { extractBtcPayConfigUrl: (raw: string) => string | null })
    .extractBtcPayConfigUrl;
  const looksLikeBtcPayOrLndConfig = (btcpay as { looksLikeBtcPayOrLndConfig: (raw: string) => boolean })
    .looksLikeBtcPayOrLndConfig;
  const fetchBtcPayConfigUrl = (btcpay as { fetchBtcPayConfigUrl: (url: string) => Promise<unknown> })
    .fetchBtcPayConfigUrl;
  const resolveBtcPayOrLndPayload = (btcpay as { resolveBtcPayOrLndPayload: (raw: string) => Promise<unknown> })
    .resolveBtcPayOrLndPayload;
  const resolveHomeBackupFileUrl = (
    webdav as { resolveHomeBackupFileUrl: (base: string, username?: string | null) => string }
  ).resolveHomeBackupFileUrl;
  const homeUrlWithoutUserinfo = (webdav as { homeUrlWithoutUserinfo?: (raw: string) => string })
    .homeUrlWithoutUserinfo;
  const homeUrlLogLabel = (webdav as { homeUrlLogLabel?: (raw: string) => string }).homeUrlLogLabel;

  const httpLndHub = "lndhub://admin:supersecretkey@http://node.example/lndhub/ext/";
  await expectThrow("parseLndHubUri throws on http://", () => parseLndHubUri(httpLndHub));
  assert("looksLikeLndHubUri recognizes http:// LNDHub URI", looksLikeLndHubUri(httpLndHub) === true);

  await expectThrow("parseLndRestInline rejects server=http://", () =>
    parseLndRestInline(`type=lnd-rest;server=http://node.example:8080;macaroon=${MAC}`),
  );
  await expectThrow("parseLndRestInline rejects allowinsecure=true with http://", () =>
    parseLndRestInline(
      `type=lnd-rest;server=http://node.example:8080;macaroon=${MAC};allowinsecure=true`,
    ),
  );
  await expectThrow("parseLndRestInline rejects http onion", () =>
    parseLndRestInline(`type=lnd-rest;server=http://abcdefghij234567.onion:8080;macaroon=${MAC}`),
  );
  await expectThrow("parseBtcPayConfigJson rejects http uri", () =>
    parseBtcPayConfigJson({
      configurations: [{ type: "lnd-rest", uri: "http://node.example:8080", adminMacaroon: MAC }],
    }),
  );

  const extracted = extractBtcPayConfigUrl("config=http://node.example/lnd.config");
  assert(
    "extractBtcPayConfigUrl still returns http:// config URL",
    extracted === "http://node.example/lnd.config",
    String(extracted),
  );
  assert(
    "looksLikeBtcPayOrLndConfig recognizes config=http://",
    looksLikeBtcPayOrLndConfig("config=http://node.example/lnd.config") === true,
  );

  const sink = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        configurations: [{ type: "lnd-rest", uri: "https://node.example:8080", adminMacaroon: MAC }],
      }),
    );
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkPort = (sink.address() as { port: number }).port;

  await expectThrow("fetchBtcPayConfigUrl throws on http://", () =>
    fetchBtcPayConfigUrl(`http://127.0.0.1:${sinkPort}/lnd.config`),
  );
  await expectThrow("resolveBtcPayOrLndPayload throws on config=http://", () =>
    resolveBtcPayOrLndPayload("config=http://node.example/lnd.config"),
  );
  await expectThrow("resolveBtcPayOrLndPayload rethrows HTTPS JSON uri error", () =>
    resolveBtcPayOrLndPayload(
      JSON.stringify({
        configurations: [{ type: "lnd-rest", uri: "http://node.example:8080", adminMacaroon: MAC }],
      }),
    ),
  );
  await expectThrow("resolveHomeBackupFileUrl throws on http://", () =>
    resolveHomeBackupFileUrl("http://nextcloud.example"),
  );
  await expectThrow("resolveHomeBackupFileUrl throws on URL userinfo", () =>
    resolveHomeBackupFileUrl("https://alice:nextcloudapppw@nextcloud.example"),
  );

  const homeUserinfoSamples: { raw: string; secret: string }[] = [
    { raw: "https://alice:nextcloudapppw@nextcloud.example", secret: "nextcloudapppw" },
    { raw: "alice:nextcloudapppw@nextcloud.example", secret: "nextcloudapppw" },
    { raw: "https://alice:nextcloudapppw @", secret: "nextcloudapppw" },
    { raw: "not-a-url alice:nextcloudapppw@host", secret: "nextcloudapppw" },
    { raw: "https://alice:nextcloudapppw%40nextcloud.example", secret: "nextcloudapppw" },
    { raw: "https://alice:nextcloudapppw%2540nextcloud.example", secret: "nextcloudapppw" },
    { raw: "https://alice:nextcloudapppw＠nextcloud.example", secret: "nextcloudapppw" },
    { raw: "alice:nextcloudapppw＠nextcloud.example", secret: "nextcloudapppw" },
    { raw: "https://alice:nextcloudapppw", secret: "nextcloudapppw" },
    { raw: "alice:nextcloudapppw", secret: "nextcloudapppw" },
    { raw: "https://:nextcloudapppw", secret: "nextcloudapppw" },
    { raw: "https://alice:sec/nextcloudapppw@nextcloud.example", secret: "nextcloudapppw" },
  ];
  if (typeof homeUrlWithoutUserinfo !== "function" || typeof homeUrlLogLabel !== "function") {
    for (const sample of homeUserinfoSamples) {
      fail(
        `homeUrlWithoutUserinfo hides password: ${sample.raw}`,
        "helper absent, raw saved home URL would be shown",
      );
      fail(
        `homeUrlLogLabel hides password: ${sample.raw}`,
        "helper absent, raw saved home URL would be logged",
      );
    }
  } else {
    let needsUpdate: ((raw: string) => boolean) | null = null;
    try {
      const core = await import("../src/net/credentialedFetchCore");
      needsUpdate = (core as { credentialUrlNeedsHttpsUpdate: (raw: string) => boolean })
        .credentialUrlNeedsHttpsUpdate;
    } catch {
      needsUpdate = null;
    }
    for (const sample of homeUserinfoSamples) {
      const shown = homeUrlWithoutUserinfo(sample.raw);
      const logged = homeUrlLogLabel(sample.raw);
      assert(
        `homeUrlWithoutUserinfo hides password: ${sample.raw}`,
        shown === "home-server" && !shown.includes(sample.secret) && shown !== sample.raw,
        shown,
      );
      assert(
        `homeUrlLogLabel hides password: ${sample.raw}`,
        logged === "home-server" && !logged.includes(sample.secret) && logged !== sample.raw,
        logged,
      );
      if (sample.raw.includes("alice:sec")) {
        assert(
          `homeUrlWithoutUserinfo hides password prefix: ${sample.raw}`,
          !shown.includes("alice:sec"),
          shown,
        );
        assert(
          `homeUrlLogLabel hides password prefix: ${sample.raw}`,
          !logged.includes("alice:sec"),
          logged,
        );
      }
      if (typeof needsUpdate === "function") {
        assert(
          `credentialUrlNeedsHttpsUpdate is true for saved userinfo: ${sample.raw}`,
          needsUpdate(sample.raw) === true,
        );
      } else {
        fail(
          `credentialUrlNeedsHttpsUpdate is true for saved userinfo: ${sample.raw}`,
          "needs-update helper absent",
        );
      }
    }
    const safeHome = "https://nextcloud.example/remote.php/dav/";
    assert(
      "homeUrlWithoutUserinfo keeps accepted https host and path",
      homeUrlWithoutUserinfo(safeHome).startsWith("https://nextcloud.example"),
      homeUrlWithoutUserinfo(safeHome),
    );
    assert(
      "homeUrlLogLabel keeps accepted https host",
      homeUrlLogLabel(safeHome) === "nextcloud.example",
      homeUrlLogLabel(safeHome),
    );

    const usableHomeSamples: { raw: string; host: string; path?: string; originOnly?: boolean }[] = [
      {
        raw: "https://nextcloud.example/remote.php/dav/files/alice/My%20Folder/basic-wallet-backup.v1.json",
        host: "nextcloud.example",
        path: "/remote.php/dav/files/alice/My%20Folder/basic-wallet-backup.v1.json",
      },
      { raw: "https://münchen.example/dav", host: "xn--mnchen-3ya.example", path: "/dav" },
      { raw: "https://nextcloud.example./dav", host: "nextcloud.example.", path: "/dav" },
      { raw: "https://next_cloud.example/dav", host: "next_cloud.example", path: "/dav" },
      { raw: "https://nextcloud.example/My Folder/file.json", host: "nextcloud.example", path: "/My%20Folder/file.json" },
      { raw: "https://nextcloud.example\\@evil.example/dav", host: "nextcloud.example", originOnly: true },
    ];
    for (const sample of usableHomeSamples) {
      const shown = homeUrlWithoutUserinfo(sample.raw);
      const logged = homeUrlLogLabel(sample.raw);
      assert(
        `homeUrlWithoutUserinfo shows usable https URL: ${sample.raw}`,
        shown !== "home-server" &&
          shown.includes(sample.host) &&
          !shown.includes("nextcloudapppw") &&
          !shown.includes("?") &&
          !shown.includes("#") &&
          (sample.originOnly
            ? shown === `https://${sample.host}` && !shown.includes("@")
            : !!sample.path && shown.includes(sample.path)),
        shown,
      );
      assert(
        `homeUrlLogLabel shows usable https host: ${sample.raw}`,
        logged === sample.host && logged !== "home-server" && !logged.includes("nextcloudapppw"),
        logged,
      );
    }
  }

  try {
    const httpsHub = parseLndHubUri(
      "lndhub://admin:supersecretkey@https://node.example/lndhub/ext/",
    ) as { baseUrl?: string } | null;
    assert("parseLndHubUri accepts https://", !!httpsHub?.baseUrl?.startsWith("https://"), JSON.stringify(httpsHub));
  } catch (e) {
    fail("parseLndHubUri accepts https://", e instanceof Error ? e.message : String(e));
  }

  try {
    const inline = parseLndRestInline(
      `type=lnd-rest;server=https://node.example:8080;macaroon=${MAC}`,
    ) as { restUrl?: string } | null;
    assert("parseLndRestInline accepts https://", inline?.restUrl === "https://node.example:8080", JSON.stringify(inline));
  } catch (e) {
    fail("parseLndRestInline accepts https://", e instanceof Error ? e.message : String(e));
  }

  try {
    const parsed = parseBtcPayConfigJson({
      configurations: [{ type: "lnd-rest", uri: "https://node.example:8080", adminMacaroon: MAC }],
    }) as { restUrl?: string };
    assert("parseBtcPayConfigJson accepts https://", parsed.restUrl === "https://node.example:8080");
  } catch (e) {
    fail("parseBtcPayConfigJson accepts https://", e instanceof Error ? e.message : String(e));
  }

  assert(
    "extractBtcPayConfigUrl returns https:// config URL",
    extractBtcPayConfigUrl("config=https://node.example/lnd.config") === "https://node.example/lnd.config",
  );

  try {
    const fileUrl = resolveHomeBackupFileUrl("https://nextcloud.example", "alice");
    assert("resolveHomeBackupFileUrl accepts https://", fileUrl.startsWith("https://nextcloud.example"));
  } catch (e) {
    fail("resolveHomeBackupFileUrl accepts https://", e instanceof Error ? e.message : String(e));
  }

  try {
    const creds = await import("../src/lightning/lndCredentials") as unknown as Record<string, unknown>;
    const needs = (creds as { lndRestNeedsHttpsUpdate?: (rec: { restUrl: string }) => boolean })
      .lndRestNeedsHttpsUpdate;
    const load = creds as unknown as {
      loadLndRestCredentials: (walletId: string) => Promise<{ restUrl: string; macaroonHex: string } | null>;
      saveLndRestCredentials: (rec: Record<string, unknown>) => Promise<void>;
    };
    if (typeof needs !== "function") {
      console.log("NOTE read-time helpers absent on this revision");
    } else {
      await load.saveLndRestCredentials({
        walletId: "w-http",
        restUrl: "http://node.example:8080",
        macaroonHex: MAC,
        source: "lnd-rest-string",
        savedAt: Date.now(),
      });
      const rec = await load.loadLndRestCredentials("w-http");
      assert("loader still returns saved http:// record", rec?.restUrl === "http://node.example:8080");
      assert("lndRestNeedsHttpsUpdate is true for saved http://", needs(rec!) === true);

      const lndRest = await import("../src/lightning/lndRest");
      let sinkHits = 0;
      const prev = sink.listeners("request");
      sink.removeAllListeners("request");
      sink.on("request", (_req, res) => {
        sinkHits += 1;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ alias: "sink" }));
      });
      try {
        await (lndRest as unknown as {
          lndGetInfo: (cfg: { restUrl: string; macaroonHex: string; source: string }) => Promise<unknown>;
        }).lndGetInfo({
          restUrl: `http://127.0.0.1:${sinkPort}`,
          macaroonHex: MAC,
          source: "lnd-rest-string",
        });
      } catch {
        /* helper refuses before send */
      }
      assert("lndGetInfo sends nothing for saved http://", sinkHits === 0, `sinkHits=${sinkHits}`);
      sink.removeAllListeners("request");
      for (const listener of prev) sink.on("request", listener as never);

      const hubCreds = await import("../src/lightning/lndhubCredentials");
      const hubNeeds = (hubCreds as { lndHubNeedsHttpsUpdate?: (rec: { baseUrl: string }) => boolean })
        .lndHubNeedsHttpsUpdate;
      if (typeof hubNeeds === "function") {
        assert(
          "lndHubNeedsHttpsUpdate is true for saved http://",
          hubNeeds({ baseUrl: "http://node.example/lndhub/ext/" }) === true,
        );
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/lndRestNeedsHttpsUpdate|Cannot find/.test(message)) {
      console.log("NOTE read-time helpers absent on this revision");
    } else {
      fail("read-time helper checks", message);
    }
  }

  sink.close();

  if (failed > 0) {
    console.log(`\n${failed} FAIL`);
    process.exit(1);
  }
  console.log("\nall PASS");
}

void main();
