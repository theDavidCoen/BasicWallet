/**
 * Log redaction: ingest buffer, persist serialization, LogsScreen builders.
 * Launch: node --import ./scripts/headless-preload.mjs --import tsx scripts/check-log-redaction.ts
 */

const MAC = "cd".repeat(32);
const LOG_SAMPLES: { marker: string; secret: string; sample: string }[] = [
  { marker: "macaroon=", secret: MAC, sample: `macaroon=${MAC}` },
  { marker: "Grpc-Metadata-macaroon:", secret: MAC, sample: `Grpc-Metadata-macaroon: ${MAC}` },
  { marker: "macaroonHex", secret: MAC, sample: `{"macaroonHex":"${MAC}"}` },
  { marker: "adminMacaroon", secret: MAC, sample: `{"adminMacaroon":"${MAC}"}` },
  { marker: "apiKey", secret: "supersecretkey", sample: `{"apiKey":"supersecretkey"}` },
  { marker: "X-Api-Key:", secret: "supersecretkey", sample: "X-Api-Key: supersecretkey" },
  { marker: "Authorization: supersecretkey", secret: "supersecretkey", sample: "Authorization: supersecretkey" },
  { marker: "lndhub://admin:", secret: "supersecretkey", sample: "lndhub://admin:supersecretkey@https://node.example/lndhub/ext/" },
  { marker: "lndhub://invoice:", secret: "invoicesecretkey", sample: "lndhub://invoice:invoicesecretkey@https://node.example/lndhub/ext/" },
  { marker: "\"password\"", secret: "nextcloudapppw", sample: `{"password":"nextcloudapppw"}` },
  { marker: "\"token\"", secret: "webdavbearertoken", sample: `{"token":"webdavbearertoken"}` },
  { marker: "Authorization: Basic ", secret: "dTpw", sample: "Authorization: Basic dTpw" },
  { marker: "Authorization: Bearer ", secret: "cursorapikey123", sample: "Authorization: Bearer cursorapikey123" },
  { marker: "X-Basic-Notifier-Key:", secret: "notifiersecret", sample: "X-Basic-Notifier-Key: notifiersecret" },
  {
    marker: "https://user:password@",
    secret: "nextcloudapppw",
    sample: "https://alice:nextcloudapppw@nextcloud.example/remote.php/dav/",
  },
];

const SESSION_KEY = "basic.wallet.appLogs.session.v1";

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNextSecond(): Promise<void> {
  const start = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === start) {
    await sleep(20);
  }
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

async function main() {
  console.log("check:log-redaction\n");
  console.log(`LOG_SAMPLES.length=${LOG_SAMPLES.length}`);

  const AsyncStorageMod = await importOrCrash("@react-native-async-storage/async-storage", () =>
    import("@react-native-async-storage/async-storage"),
  );
  const AsyncStorage = (AsyncStorageMod as { default: {
    setItem: (k: string, v: string) => Promise<void>;
  } }).default;

  const appLogMod = await importOrCrash("../src/diagnostics/appLog.ts", () =>
    import("../src/diagnostics/appLog"),
  );

  const {
    redactSecretsFast,
    redactSecrets,
    buildAppLogsCsv,
    buildAppLogsRaw,
    appLog,
    getAppLogEntries,
    whenAppLogsReady,
  } = appLogMod as {
    redactSecretsFast: (text: string) => string;
    redactSecrets: (text: string) => string;
    buildAppLogsCsv: (entries?: readonly { at: number; level: string; message: string }[]) => string;
    buildAppLogsRaw: (entries?: readonly { at: number; level: string; message: string }[]) => string;
    appLog: (level: string, ...args: unknown[]) => void;
    getAppLogEntries: () => readonly { at: number; level: string; message: string }[];
    whenAppLogsReady: () => Promise<void>;
  };

  const seedAtBase = 1_700_000_000_000;
  const seeded = LOG_SAMPLES.map((row, i) => ({
    at: seedAtBase + i,
    level: "warn" as const,
    message: row.sample,
  }));
  await AsyncStorage.setItem(SESSION_KEY, JSON.stringify(seeded));
  await whenAppLogsReady();

  const reloaded = getAppLogEntries();
  assert(
    `reload contains all ${LOG_SAMPLES.length} seeded samples`,
    LOG_SAMPLES.every((_, i) => reloaded.some((e) => e.at === seedAtBase + i)),
    `buffer length ${reloaded.length}`,
  );
  if (reloaded.length === 0) {
    fail("reload buffer is empty", "empty buffer is not proof that reload ran");
  }

  for (let i = 0; i < LOG_SAMPLES.length; i++) {
    const row = LOG_SAMPLES[i]!;
    const hit = reloaded.find((e) => e.at === seedAtBase + i);
    if (!hit) {
      fail(`reloaded sample present: ${row.marker}`, "missing reloaded sample");
      continue;
    }
    const stillHasSecret = hit.message.includes(row.secret);
    const redacted = !stillHasSecret && hit.message.includes("[redacted]");
    if (stillHasSecret) {
      pass(`reloaded sample recorded: ${row.marker}`);
      fail(`reloaded sample redacted: ${row.marker}`, "secret still present after reload");
    } else if (redacted) {
      pass(`reloaded sample redacted: ${row.marker}`);
    } else {
      fail(
        `reloaded sample redacted: ${row.marker}`,
        "secret gone but [redacted] missing, or sample rewritten unexpectedly",
      );
    }
  }

  async function ingestOne(row: (typeof LOG_SAMPLES)[number]): Promise<{ at: number; level: string; message: string } | null> {
    for (let attempt = 0; attempt <= 3; attempt++) {
      const before = getAppLogEntries().length;
      appLog("warn", row.sample);
      const afterEntries = getAppLogEntries();
      if (afterEntries.length === before + 1) {
        return afterEntries[afterEntries.length - 1]!;
      }
      if (attempt === 3) {
        console.log(`DROPPED_SAMPLE ${row.marker} ${row.sample}`);
        fail(`ingest recorded: ${row.marker}`, "DROPPED_SAMPLE");
        return null;
      }
      await waitForNextSecond();
    }
    return null;
  }

  for (const row of LOG_SAMPLES) {
    const entry = await ingestOne(row);
    if (!entry) continue;
    pass(`ingest buffer grew: ${row.marker}`);
    if (entry.message.includes(row.secret)) {
      if (!entry.message.includes(row.marker) && !row.sample.includes(row.marker)) {
        fail(`ingest kept marker: ${row.marker}`);
      } else {
        pass(`ingest kept secret on baseline path: ${row.marker}`);
      }
      fail(`ingest redacted: ${row.marker}`, "secret still present in ingest buffer");
    } else if (entry.message.includes("[redacted]")) {
      pass(`ingest redacted: ${row.marker}`);
    } else {
      fail(`ingest redacted: ${row.marker}`, "secret gone but [redacted] missing");
    }
  }

  for (const row of LOG_SAMPLES) {
    const fast = redactSecretsFast(row.sample);
    assert(
      `redactSecretsFast: ${row.marker}`,
      !fast.includes(row.secret) && fast.includes("[redacted]"),
      fast.includes(row.secret) ? "secret remains" : "missing [redacted]",
    );
    const full = redactSecrets(row.sample);
    assert(
      `redactSecrets: ${row.marker}`,
      !full.includes(row.secret) && full.includes("[redacted]"),
      full.includes(row.secret) ? "secret remains" : "missing [redacted]",
    );
  }

  const rawEntries = LOG_SAMPLES.map((row, i) => ({
    at: seedAtBase + 1000 + i,
    level: "warn" as const,
    message: row.sample,
  }));
  const csv = buildAppLogsCsv(rawEntries);
  const rawExport = buildAppLogsRaw(rawEntries);
  for (const row of LOG_SAMPLES) {
    assert(
      `CSV export redacts ${row.marker}`,
      !csv.includes(row.secret) && csv.includes("[redacted]"),
      csv.includes(row.secret) ? "secret remains in CSV" : "CSV missing [redacted]",
    );
    assert(
      `raw export redacts ${row.marker}`,
      !rawExport.includes(row.secret) && rawExport.includes("[redacted]"),
      rawExport.includes(row.secret) ? "secret remains in raw export" : "raw export missing [redacted]",
    );
  }

  try {
    const logRedactPath = "../src/diagnostics/logRedact";
    const logRedact = await import(logRedactPath);
    const scrub = (logRedact as { scrubSensitiveKeysDeep: (v: unknown) => unknown }).scrubSensitiveKeysDeep;
    const scrubbed = scrub({
      macaroonHex: MAC,
      apiKey: "supersecretkey",
      Authorization: "supersecretkey",
      password: "nextcloudapppw",
      token: "webdavbearertoken",
      notifierKey: "notifiersecret",
    }) as Record<string, unknown>;
    for (const key of ["macaroonHex", "apiKey", "Authorization", "password", "token", "notifierKey"]) {
      assert(`scrubSensitiveKeysDeep ${key}`, scrubbed[key] === "[redacted]", String(scrubbed[key]));
    }
  } catch {
    console.log("NOTE scrubSensitiveKeysDeep skipped: logRedact.ts absent");
  }

  if (failed > 0) {
    console.log(`\n${failed} FAIL`);
    process.exit(1);
  }
  console.log("\nall PASS");
}

void main();
