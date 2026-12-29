/**
 * Redirect / sink check for credentialed requests.
 * Launch: node --import ./scripts/headless-preload.mjs --import tsx scripts/check-node-redirect.ts
 */

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const MACAROON = "cd".repeat(32);
const APIKEY = "supersecretkey";
const NOTIFIER_KEY = "notifiersecret";
const FIXED_AMOUNT_INVOICE =
  "lnbc2500u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq30k7gt";
const AMOUNTLESS_INVOICE =
  "lnbc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnechl9";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Hit = {
  sink: "http" | "httpsOther" | "sameOriginFollow" | "redirector";
  method: string;
  url: string;
  macaroon: string | null;
  xApiKey: string | null;
  authorization: string | null;
  notifierKey: string | null;
};

type RedirectMode = "toHttp" | "toHttpsOther" | "sameOrigin" | "ok200";
type SpecialMode = "none" | "lnbitsPostPay" | "webdavUnlock" | "webdavSecondPut";

let failed = 0;
let sinkHitsMacaroon = false;
let sinkHitsApiKey = false;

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
    const message = e instanceof Error ? e.stack ?? e.message : String(e);
    console.log(`IMPORT_CRASH ${label} ${message}`);
    process.exit(1);
  }
}

function header(req: http.IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

function recordHit(
  sink: Hit["sink"],
  req: http.IncomingMessage,
): Hit {
  const hit: Hit = {
    sink,
    method: req.method ?? "GET",
    url: req.url ?? "",
    macaroon: header(req, "grpc-metadata-macaroon"),
    xApiKey: header(req, "x-api-key"),
    authorization: header(req, "authorization"),
    notifierKey: header(req, "x-basic-notifier-key"),
  };
  if (sink !== "redirector") {
    if (hit.macaroon) sinkHitsMacaroon = true;
    if (hit.xApiKey) sinkHitsApiKey = true;
  }
  return hit;
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function makeTls(): { key: Buffer; cert: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basic-redir-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

function listen<T extends http.Server | https.Server>(server: T): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as { port: number }).port);
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function main() {
  console.log("check:node-redirect\n");
  console.log(`NOTE  Android expo/fetch is not loaded in this Node process.
        The headless seam aliases expo/fetch to Node fetch, which honors redirect:manual.
        Device proof records the release fetch implementation and a refused redirect.`);

  function walkFiles(dir: string, out: string[] = []): string[] {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkFiles(full, out);
      else out.push(full);
    }
    return out;
  }

  function runSeamIsolationGate() {
    const files = [
      ...walkFiles(path.join(APP_ROOT, "src")),
      path.join(APP_ROOT, "index.ts"),
      path.join(APP_ROOT, "App.tsx"),
    ];
    let seamOk = true;
    for (const file of files) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const text = fs.readFileSync(file, "utf8");
      if (
        /headless-preload|headless-rn-stubs|headless-expo-fetch-shim|scripts\/headless/.test(text) ||
        text.includes("__BASIC_HEADLESS_EXPO_FETCH_SHIM__")
      ) {
        seamOk = false;
        fail("seam isolation", `${path.relative(APP_ROOT, file)} imports or mentions the headless seam`);
      }
    }
    const metroNames = ["metro.config.js", "metro.config.ts", "metro.config.cjs", "metro.config.mjs"];
    for (const name of metroNames) {
      const metroPath = path.join(APP_ROOT, name);
      if (!fs.existsSync(metroPath)) continue;
      const text = fs.readFileSync(metroPath, "utf8");
      if (/expo\/fetch/.test(text)) {
        seamOk = false;
        fail("metro expo/fetch alias", `${name} mentions expo/fetch`);
      }
    }
    if (seamOk) pass("seam isolation gate");
  }

  function helperPresent(): boolean {
    return fs.existsSync(path.join(APP_ROOT, "src/net/credentialedFetch.ts"));
  }

  function runSourceGate() {
    runSeamIsolationGate();
    if (!helperPresent()) {
      console.log("NOTE source gate skipped: helper absent");
      return;
    }
    const callSites = [
      "src/lightning/lndRest.ts",
      "src/lightning/lndhub.ts",
      "src/lightning/btcpayConfig.ts",
      "src/nostr/homeServerWebdav.ts",
      "src/notifications/register.ts",
      "src/agent/cursorCloud.ts",
    ];
    const bare = [/\bfetch\s*\(/, /globalThis\.fetch/, /global\.fetch/];
    for (const rel of callSites) {
      const text = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
      for (const re of bare) {
        if (re.test(text)) fail(`source gate ${rel}`, `matched ${re}`);
      }
      if (!/\bcredentialedFetch\s*\(/.test(text)) {
        fail(`source gate ${rel}`, "missing credentialedFetch(");
      } else {
        pass(`source gate ${rel} uses credentialedFetch`);
      }
    }
    const wrapper = fs.readFileSync(path.join(APP_ROOT, "src/net/credentialedFetch.ts"), "utf8");
    const exact = 'import { fetch as expoCredentialedFetch } from "expo/fetch";';
    assert("credentialedFetch.ts static named expo/fetch import", wrapper.includes(exact));
    assert(
      "credentialedFetch.ts has no global fetch fallback",
      !wrapper.includes("globalThis.fetch") && !/=\s*globalThis\.fetch/.test(wrapper),
    );
  }

  runSourceGate();

  const tls = makeTls();
  const hits: Hit[] = [];
  let redirectStatus = 302;
  let redirectMode: RedirectMode = "toHttp";
  let specialMode: SpecialMode = "none";
  let putCount = 0;
  const ok200Log: Hit[] = [];

  const httpSink = http.createServer((req, res) => {
    hits.push(recordHit("http", req));
    json(res, 200, {
      alias: "sink",
      BTC: { AvailableBalance: 7 },
      identity_pubkey: "02" + "11".repeat(32),
      payment_hash: "aa".repeat(32),
      preimage: "bb".repeat(32),
      checking_id: "aa".repeat(32),
      local_balance: { sat: "1" },
      remote_balance: { sat: "0" },
    });
  });
  const httpSinkPort = await listen(httpSink);

  const httpsOther = https.createServer(tls, (req, res) => {
    hits.push(recordHit("httpsOther", req));
    json(res, 200, {
      alias: "https-sink",
      BTC: { AvailableBalance: 7 },
      identity_pubkey: "02" + "11".repeat(32),
      payment_hash: "aa".repeat(32),
      preimage: "bb".repeat(32),
      local_balance: { sat: "1" },
    });
  });
  const httpsOtherPort = await listen(httpsOther);

  function followTarget(reqUrl: string, redirectorPort: number): string {
    if (redirectMode === "toHttp") return `http://127.0.0.1:${httpSinkPort}${reqUrl}`;
    if (redirectMode === "toHttpsOther") return `https://127.0.0.1:${httpsOtherPort}${reqUrl}`;
    return `https://127.0.0.1:${redirectorPort}/followed${reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`}`;
  }

  const redirector = https.createServer(tls, async (req, res) => {
    const url = req.url ?? "/";
    await readBody(req);
    if (url.startsWith("/followed")) {
      hits.push(recordHit("sameOriginFollow", req));
      json(res, 200, { alias: "followed", BTC: { AvailableBalance: 7 }, payment_hash: "aa".repeat(32), preimage: "bb".repeat(32) });
      return;
    }

    hits.push(recordHit("redirector", req));

    if (redirectMode === "ok200") {
      ok200Log.push(hits[hits.length - 1]!);
      if (url.includes("/v1/getinfo")) {
        json(res, 200, {
          alias: "ok200",
          identity_pubkey: "02" + "11".repeat(32),
          BTC: { AvailableBalance: 7 },
        });
        return;
      }
      if (url.includes("/balance")) {
        json(res, 200, { BTC: { AvailableBalance: 7 } });
        return;
      }
      json(res, 200, { ok: true, BTC: { AvailableBalance: 7 } });
      return;
    }

    const port = (redirector.address() as { port: number }).port;

    if (specialMode === "lnbitsPostPay") {
      if (req.method === "POST" && url.includes("/api/v1/payments")) {
        json(res, 200, { payment_hash: "aa".repeat(32), checking_id: "aa".repeat(32) });
        return;
      }
      if (req.method === "GET" && url.includes("/api/v1/payments/")) {
        res.writeHead(redirectStatus, { Location: followTarget(url, port) });
        res.end();
        return;
      }
    }

    if (specialMode === "webdavUnlock" || specialMode === "webdavSecondPut") {
      if (req.method === "MKCOL") {
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        putCount += 1;
        if (putCount === 1) {
          res.writeHead(423, { "content-type": "text/plain" });
          res.end("Locked");
          return;
        }
        if (specialMode === "webdavSecondPut") {
          res.writeHead(redirectStatus, { Location: followTarget(url, port) });
          res.end();
          return;
        }
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "UNLOCK") {
        if (specialMode === "webdavUnlock") {
          res.writeHead(redirectStatus, { Location: followTarget(url, port) });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }
    }

    res.writeHead(redirectStatus, { Location: followTarget(url, port) });
    res.end();
  });
  const redirectorPort = await listen(redirector);
  const httpsBase = `https://127.0.0.1:${redirectorPort}`;

  function followUpHits(): Hit[] {
    return hits.filter((h) => h.sink !== "redirector");
  }

  function resetHits() {
    hits.length = 0;
    ok200Log.length = 0;
    putCount = 0;
  }

  const lndRest = await importOrCrash("../src/lightning/lndRest.ts", () => import("../src/lightning/lndRest"));
  const lndhub = await importOrCrash("../src/lightning/lndhub.ts", () => import("../src/lightning/lndhub"));
  const btcpay = await importOrCrash("../src/lightning/btcpayConfig.ts", () =>
    import("../src/lightning/btcpayConfig"),
  );
  const webdav = await importOrCrash("../src/nostr/homeServerWebdav.ts", () =>
    import("../src/nostr/homeServerWebdav"),
  );

  process.env.EXPO_PUBLIC_BASIC_NOTIFIER_KEY = NOTIFIER_KEY;
  process.env.EXPO_PUBLIC_BASIC_NOTIFIER_URL = httpsBase;

  const AsyncStorage = (
    await importOrCrash("@react-native-async-storage/async-storage", () =>
      import("@react-native-async-storage/async-storage"),
    )
  ).default as { setItem: (k: string, v: string) => Promise<void> };
  await AsyncStorage.setItem(
    "basic.wallet.notifications.optIn.v1",
    JSON.stringify({ enabled: true, updatedAt: 1 }),
  );

  const keys = await importOrCrash("../src/nostr/keys.ts", () => import("../src/nostr/keys"));
  const identity = (keys as { generateNostrKeys: () => { nsec: string } }).generateNostrKeys();
  const SecureStore = await importOrCrash("expo-secure-store", () => import("expo-secure-store"));
  await (SecureStore as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync(
    "basic.wallet.nostr.nsec.v1",
    identity.nsec,
  );

  const register = await importOrCrash("../src/notifications/register.ts", () =>
    import("../src/notifications/register"),
  );

  const restCfg = (base: string) => ({
    restUrl: base,
    macaroonHex: MACAROON,
    source: "lnd-rest-string" as const,
  });
  const hubCfg = (base: string) => ({
    baseUrl: base,
    role: "admin" as const,
    apiKey: APIKEY,
    hostLabel: "x",
  });
  const backupBlob = { saltHex: "aa", ivHex: "bb", ciphertextHex: "cc" };
  const webdavCreds = { username: "u", password: "p", token: null };

  type Call = { name: string; run: () => Promise<unknown>; lookup?: boolean };

  function matrixCalls(): Call[] {
    const rest = restCfg(httpsBase);
    const hub = hubCfg(`${httpsBase}/lndhub/ext/`);
    return [
      { name: "lndGetInfo", run: () => (lndRest as { lndGetInfo: (c: typeof rest) => Promise<unknown> }).lndGetInfo(rest) },
      {
        name: "lndChannelBalance",
        run: () => (lndRest as { lndChannelBalance: (c: typeof rest) => Promise<unknown> }).lndChannelBalance(rest),
      },
      {
        name: "lndPayInvoice",
        run: () =>
          (lndRest as { lndPayInvoice: (c: typeof rest, inv: string) => Promise<unknown> }).lndPayInvoice(
            rest,
            FIXED_AMOUNT_INVOICE,
          ),
      },
      {
        name: "lndhubGetBalance",
        run: () => (lndhub as { lndhubGetBalance: (c: typeof hub) => Promise<unknown> }).lndhubGetBalance(hub),
      },
      {
        name: "lndhubPayInvoice fixed",
        run: () =>
          (lndhub as { lndhubPayInvoice: (c: typeof hub, inv: string) => Promise<unknown> }).lndhubPayInvoice(
            hub,
            FIXED_AMOUNT_INVOICE,
          ),
      },
      {
        name: "lndhubPayInvoice amountless",
        run: () =>
          (
            lndhub as {
              lndhubPayInvoice: (c: typeof hub, inv: string, opts: { amountSats: number }) => Promise<unknown>;
            }
          ).lndhubPayInvoice(hub, AMOUNTLESS_INVOICE, { amountSats: 1000 }),
      },
      {
        name: "lnbitsLookupPreimage",
        lookup: true,
        run: () =>
          (
            lndhub as { lnbitsLookupPreimage: (c: typeof hub, hash: string) => Promise<unknown> }
          ).lnbitsLookupPreimage(hub, "aa".repeat(32)),
      },
      {
        name: "fetchBtcPayConfigUrl",
        run: () =>
          (btcpay as { fetchBtcPayConfigUrl: (url: string) => Promise<unknown> }).fetchBtcPayConfigUrl(
            `${httpsBase}/lnd.config`,
          ),
      },
      {
        name: "uploadHomeBackupCipher",
        run: () =>
          (
            webdav as {
              uploadHomeBackupCipher: (
                url: string,
                blob: typeof backupBlob,
                creds: typeof webdavCreds,
              ) => Promise<unknown>;
            }
          ).uploadHomeBackupCipher(httpsBase, backupBlob, webdavCreds),
      },
      {
        name: "downloadHomeBackupCipher",
        run: () =>
          (
            webdav as {
              downloadHomeBackupCipher: (url: string, creds: typeof webdavCreds) => Promise<unknown>;
            }
          ).downloadHomeBackupCipher(httpsBase, webdavCreds),
      },
      {
        name: "notifier register POST",
        run: () =>
          (register as { registerPushWithNotifier: () => Promise<unknown> }).registerPushWithNotifier(),
      },
    ];
  }

  async function runCase(label: string, fn: () => Promise<unknown>, lookup = false) {
    resetHits();
    let resolved = false;
    let thrown: string | null = null;
    try {
      await fn();
      resolved = true;
    } catch (e) {
      thrown = e instanceof Error ? e.message : String(e);
    }
    const follow = followUpHits();
    if (lookup) {
      assert(`${label} resolved`, resolved, thrown ?? "did not resolve");
    }
    assert(`${label} follow-up sink empty`, follow.length === 0, JSON.stringify(follow).slice(0, 400));
  }

  const statuses = [302, 307] as const;
  const modes: { mode: RedirectMode; label: string }[] = [
    { mode: "toHttp", label: "HTTPS→HTTP" },
    { mode: "toHttpsOther", label: "HTTPS→other HTTPS" },
    { mode: "sameOrigin", label: "HTTPS→same origin" },
  ];

  for (const status of statuses) {
    for (const { mode, label } of modes) {
      redirectStatus = status;
      redirectMode = mode;
      specialMode = "none";
      for (const call of matrixCalls()) {
        await runCase(`${call.name} ${status} ${label}`, call.run, call.lookup);
      }
    }
  }

  redirectMode = "toHttp";
  specialMode = "none";
  for (const status of statuses) {
    redirectStatus = status;
    redirectMode = "toHttp";
    specialMode = "lnbitsPostPay";
    const hub = hubCfg(`${httpsBase}/lndhub/ext/`);
    await runCase(`LNbits post-pay GET ${status} HTTPS→HTTP`, () =>
      (
        lndhub as {
          lndhubPayInvoice: (
            c: typeof hub,
            inv: string,
            opts: { amountSats: number },
          ) => Promise<unknown>;
        }
      ).lndhubPayInvoice(hub, AMOUNTLESS_INVOICE, { amountSats: 1000 }),
    );

    specialMode = "webdavUnlock";
    await runCase(`WebDAV UNLOCK ${status} HTTPS→HTTP`, () =>
      (
        webdav as {
          uploadHomeBackupCipher: (url: string, blob: typeof backupBlob, creds: typeof webdavCreds) => Promise<unknown>;
        }
      ).uploadHomeBackupCipher(httpsBase, backupBlob, webdavCreds),
    );

    specialMode = "webdavSecondPut";
    await runCase(`WebDAV second PUT ${status} HTTPS→HTTP`, () =>
      (
        webdav as {
          uploadHomeBackupCipher: (url: string, blob: typeof backupBlob, creds: typeof webdavCreds) => Promise<unknown>;
        }
      ).uploadHomeBackupCipher(httpsBase, backupBlob, webdavCreds),
    );
  }

  specialMode = "none";
  redirectMode = "toHttp";
  for (const status of statuses) {
    redirectStatus = status;
    for (const mode of ["toHttpsOther", "sameOrigin"] as const) {
      redirectMode = mode;
      specialMode = "lnbitsPostPay";
      const hub = hubCfg(`${httpsBase}/lndhub/ext/`);
      await runCase(`LNbits post-pay GET ${status} ${mode}`, () =>
        (
          lndhub as {
            lndhubPayInvoice: (
              c: typeof hub,
              inv: string,
              opts: { amountSats: number },
            ) => Promise<unknown>;
          }
        ).lndhubPayInvoice(hub, AMOUNTLESS_INVOICE, { amountSats: 1000 }),
      );
      specialMode = "webdavUnlock";
      await runCase(`WebDAV UNLOCK ${status} ${mode}`, () =>
        (
          webdav as {
            uploadHomeBackupCipher: (url: string, b: typeof backupBlob, creds: typeof webdavCreds) => Promise<unknown>;
          }
        ).uploadHomeBackupCipher(httpsBase, backupBlob, webdavCreds),
      );
      specialMode = "webdavSecondPut";
      await runCase(`WebDAV second PUT ${status} ${mode}`, () =>
        (
          webdav as {
            uploadHomeBackupCipher: (url: string, b: typeof backupBlob, creds: typeof webdavCreds) => Promise<unknown>;
          }
        ).uploadHomeBackupCipher(httpsBase, backupBlob, webdavCreds),
      );
    }
  }

  resetHits();
  redirectMode = "ok200";
  specialMode = "none";
  globalThis.__basicHeadlessExpoFetchCalls = 0;
  let infoOk = false;
  let balOk = false;
  try {
    await (lndRest as { lndGetInfo: (c: ReturnType<typeof restCfg>) => Promise<unknown> }).lndGetInfo(
      restCfg(httpsBase),
    );
    infoOk = true;
  } catch (e) {
    fail("HTTPS 200 lndGetInfo resolves", e instanceof Error ? e.message : String(e));
  }
  try {
    await (lndhub as { lndhubGetBalance: (c: ReturnType<typeof hubCfg>) => Promise<unknown> }).lndhubGetBalance(
      hubCfg(`${httpsBase}/lndhub/ext/`),
    );
    balOk = true;
  } catch (e) {
    fail("HTTPS 200 lndhubGetBalance resolves", e instanceof Error ? e.message : String(e));
  }
  if (infoOk) pass("HTTPS 200 lndGetInfo resolves");
  if (balOk) pass("HTTPS 200 lndhubGetBalance resolves");
  assert(
    "HTTPS 200 server received macaroon",
    ok200Log.some((h) => h.url.includes("/v1/getinfo") && h.macaroon === MACAROON),
    JSON.stringify(ok200Log).slice(0, 300),
  );
  assert(
    "HTTPS 200 server received API key",
    ok200Log.some((h) => h.url.includes("/balance") && h.authorization === APIKEY),
    JSON.stringify(ok200Log).slice(0, 300),
  );
  if (helperPresent()) {
    assert(
      "HTTPS 200 used expo/fetch shim",
      (globalThis.__basicHeadlessExpoFetchCalls ?? 0) > 0,
      String(globalThis.__basicHeadlessExpoFetchCalls ?? 0),
    );
  }

  resetHits();
  try {
    await (lndRest as { lndGetInfo: (c: ReturnType<typeof restCfg>) => Promise<unknown> }).lndGetInfo(
      restCfg(`http://127.0.0.1:${httpSinkPort}`),
    );
  } catch {
    /* expected after the fix */
  }
  assert(
    "direct http:// lndGetInfo sink empty",
    hits.filter((h) => h.sink === "http").length === 0,
    JSON.stringify(hits).slice(0, 300),
  );

  resetHits();
  try {
    await (lndhub as { lndhubGetBalance: (c: ReturnType<typeof hubCfg>) => Promise<unknown> }).lndhubGetBalance(
      hubCfg(`http://127.0.0.1:${httpSinkPort}/lndhub/ext/`),
    );
  } catch {
    /* expected after the fix */
  }
  assert(
    "direct http:// lndhubGetBalance sink empty",
    hits.filter((h) => h.sink === "http").length === 0,
    JSON.stringify(hits).slice(0, 300),
  );

  resetHits();
  redirectMode = "toHttp";
  redirectStatus = 302;
  specialMode = "none";
  try {
    const res = await fetch(`${httpsBase}/v1/getinfo`, {
      redirect: "manual",
      headers: { "Grpc-Metadata-macaroon": MACAROON },
    });
    assert("raw Node redirect:manual returns 3xx", res.status >= 300 && res.status <= 399, String(res.status));
  } catch (e) {
    fail("raw Node redirect:manual returns 3xx", e instanceof Error ? e.message : String(e));
  }
  assert("raw Node redirect:manual follow-up empty", followUpHits().length === 0);

  if (helperPresent()) {
    try {
      const core = await import("../src/net/credentialedFetchCore");
      const credentialedFetchWith = (
        core as {
          credentialedFetchWith: (
            impl: typeof fetch,
            input: string,
            init?: RequestInit,
          ) => Promise<Response>;
        }
      ).credentialedFetchWith;
      resetHits();
      redirectMode = "toHttp";
      let refused = false;
      try {
        await credentialedFetchWith(fetch, `${httpsBase}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": MACAROON },
        });
      } catch {
        refused = true;
      }
      assert("core refuses HTTPS redirect", refused && followUpHits().length === 0);
      let httpsRequired = false;
      try {
        await credentialedFetchWith(fetch, `http://127.0.0.1:${httpSinkPort}/v1/getinfo`);
      } catch (e) {
        httpsRequired = /https/i.test(e instanceof Error ? e.message : String(e));
      }
      assert("core refuses http:// before send", httpsRequired && followUpHits().length === 0);
    } catch (e) {
      fail("core policy cases", e instanceof Error ? e.message : String(e));
    }
  }

  httpSink.close();
  httpsOther.close();
  redirector.close();

  if (!sinkHitsMacaroon && !helperPresent()) {
    fail("baseline sink hit macaroon", "no follow-up request carried Grpc-Metadata-macaroon");
  }
  if (!sinkHitsApiKey && !helperPresent()) {
    fail("baseline sink hit X-Api-Key", "no follow-up request carried X-Api-Key");
  }
  if (!helperPresent()) {
    console.log(
      `BASELINE_SINK macaroon=${sinkHitsMacaroon ? "yes" : "no"} x-api-key=${sinkHitsApiKey ? "yes" : "no"}`,
    );
  }

  if (failed > 0) {
    console.log(`\n${failed} FAIL`);
    process.exit(1);
  }
  console.log("\nall PASS");
}

void main();

declare global {
  // eslint-disable-next-line no-var
  var __basicHeadlessExpoFetchCalls: number | undefined;
}
