import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  CHECK_TTL_MS,
  CLI_CHECK_TIMEOUT_MS,
  DEFAULT_RELEASE_URL,
  ERROR_BACKOFF_MS,
  MAX_SKIPPED_VERSIONS,
  MAX_UPDATE_STATE_BYTES,
  PLUGIN_REPO_URL,
  RELEASE_TAG_BASE_URL,
  SESSION_CHECK_TIMEOUT_MS,
  SNOOZE_DEFAULT_HOURS,
  SNOOZE_MAX_HOURS,
  UPDATE_STATE_FILE,
  applyCheckResult,
  applySkipVersion,
  applySnooze,
  compareSemver,
  defaultUpdateState,
  fetchLatestVersion,
  isUpdateCheckDisabledByEnv,
  parseStableSemver,
  readInstalledVersion,
  readUpdateState,
  releaseTagUrl,
  resolveReleaseUrl,
  resolveUpdateCheckUrl,
  shouldNotifyUpdate,
  shouldRefreshCache,
  updateStatePath,
  writeUpdateState,
} from "../scripts/lib/update-check.mjs";
import { mkTemp, removeTree } from "./helpers.mjs";

const BASE_NOW_MS = Date.parse("2026-11-30T12:00:00.000Z");

function trySymlink(target, linkPath, type = "file") {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EACCES") return false;
    throw err;
  }
}

async function withHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}/magalz/ignis-swarm/releases/latest`;
}

test("parseStableSemver accepts strict stable semver with at most one leading v/V and rejects invalid inputs", () => {
  assert.equal(parseStableSemver("1.4.0"), "1.4.0");
  assert.equal(parseStableSemver("v1.5.0"), "1.5.0");
  assert.equal(parseStableSemver("V0.0.1"), "0.0.1");
  assert.equal(parseStableSemver("0.0.0"), "0.0.0");

  const invalid = [
    "",
    "vv1.5.0",
    "1.5",
    "1.5.0.0",
    "01.5.0",
    "1.05.0",
    "1.5.00",
    "1.5.0-rc.1",
    "v1.5.0-alpha.1",
    "1.5.0+build.1",
    " 1.5.0 ",
    "9007199254740992.0.0",
    "1.9007199254740992.0",
    "1.0.9007199254740992",
    null,
    undefined,
    123,
    {},
  ];
  for (const input of invalid) {
    assert.equal(parseStableSemver(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test("compareSemver orders major, minor, and patch numerically and throws on invalid inputs", () => {
  assert.equal(compareSemver("1.4.0", "1.5.0"), -1);
  assert.equal(compareSemver("v1.5.0", "1.5.0"), 0);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemver("1.10.0", "1.2.0"), 1);
  assert.equal(compareSemver("1.4.10", "1.4.2"), 1);

  assert.throws(() => compareSemver("1.4.0-rc.1", "1.4.0"));
  assert.throws(() => compareSemver("1.4.0", "not-semver"));
});

test("releaseTagUrl and resolveReleaseUrl build tag URLs with safe fallback", () => {
  assert.equal(PLUGIN_REPO_URL, "https://github.com/magalz/ignis-swarm");
  assert.equal(DEFAULT_RELEASE_URL, "https://github.com/magalz/ignis-swarm/releases/latest");
  assert.equal(RELEASE_TAG_BASE_URL, "https://github.com/magalz/ignis-swarm/releases/tag/v");

  assert.equal(releaseTagUrl("v1.5.0"), "https://github.com/magalz/ignis-swarm/releases/tag/v1.5.0");
  assert.throws(() => releaseTagUrl("1.5.0-rc.1"));

  assert.equal(resolveReleaseUrl("1.5.0", "1.4.0"), "https://github.com/magalz/ignis-swarm/releases/tag/v1.5.0");
  assert.equal(resolveReleaseUrl("invalid", "v1.4.0"), "https://github.com/magalz/ignis-swarm/releases/tag/v1.4.0");
  assert.equal(resolveReleaseUrl(null, null), DEFAULT_RELEASE_URL);
  assert.equal(resolveReleaseUrl("bad", "also-bad"), DEFAULT_RELEASE_URL);
});

test("env helpers parse IGNIS_DISABLE_UPDATE_CHECK and IGNIS_UPDATE_URL", () => {
  assert.equal(isUpdateCheckDisabledByEnv({}), false);
  assert.equal(isUpdateCheckDisabledByEnv({ IGNIS_DISABLE_UPDATE_CHECK: "0" }), false);
  assert.equal(isUpdateCheckDisabledByEnv({ IGNIS_DISABLE_UPDATE_CHECK: "false" }), false);
  assert.equal(isUpdateCheckDisabledByEnv({ IGNIS_DISABLE_UPDATE_CHECK: "1" }), true);
  assert.equal(isUpdateCheckDisabledByEnv({ IGNIS_DISABLE_UPDATE_CHECK: " TRUE " }), true);

  assert.equal(resolveUpdateCheckUrl({}), DEFAULT_RELEASE_URL);
  assert.equal(resolveUpdateCheckUrl({ IGNIS_UPDATE_URL: "   " }), DEFAULT_RELEASE_URL);
  assert.equal(
    resolveUpdateCheckUrl({ IGNIS_UPDATE_URL: " https://example.com/releases/latest " }),
    "https://example.com/releases/latest"
  );
});

test("readInstalledVersion reads plugin.json with BOM support and rejects symlinks, oversized, or invalid files", (t) => {
  const dir = mkTemp("ignis-update-plugin-");
  t.after(() => removeTree(dir));

  assert.equal(readInstalledVersion(dir), null);
  assert.equal(readInstalledVersion(null), null);

  fs.writeFileSync(path.join(dir, "plugin.json"), `\ufeff${JSON.stringify({ version: "v1.4.2" })}`, "utf8");
  assert.equal(readInstalledVersion(dir), "1.4.2");

  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ version: "1.4.2-rc.1" }), "utf8");
  assert.equal(readInstalledVersion(dir), null);

  fs.writeFileSync(path.join(dir, "plugin.json"), "not json", "utf8");
  assert.equal(readInstalledVersion(dir), null);

  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ version: "1.4.2", pad: "a".repeat(70_000) }), "utf8");
  assert.equal(readInstalledVersion(dir), null);

  const symDir = mkTemp("ignis-update-plugin-sym-");
  t.after(() => removeTree(symDir));
  const target = path.join(symDir, "real.json");
  fs.writeFileSync(target, JSON.stringify({ version: "1.4.2" }), "utf8");
  if (trySymlink(target, path.join(symDir, "plugin.json"), "file")) {
    assert.equal(readInstalledVersion(symDir), null);
  }
});

test("readUpdateState and writeUpdateState persist atomically and validate schema strictly", (t) => {
  const dir = mkTemp("ignis-update-state-");
  t.after(() => removeTree(dir));

  assert.equal(updateStatePath(dir), path.join(dir, UPDATE_STATE_FILE));

  const missing = readUpdateState(dir);
  assert.deepEqual(missing, {
    state: defaultUpdateState(),
    exists: false,
    invalid: false,
    isSymlink: false,
    error: null,
  });

  const valid = {
    version: 1,
    lastCheckedAt: "2026-11-30T12:00:00.000Z",
    lastErrorAt: null,
    latestVersion: "1.5.0",
    snoozeUntil: "2026-12-01T12:00:00.000Z",
    skippedVersions: ["1.4.1", "1.4.2"],
  };
  const written = writeUpdateState(dir, valid);
  assert.deepEqual(written, valid);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(updateStatePath(dir)).mode & 0o777, 0o600);
  }

  const loaded = readUpdateState(dir);
  assert.deepEqual(loaded, {
    state: valid,
    exists: true,
    invalid: false,
    isSymlink: false,
    error: null,
  });

  const badStates = [
    { ...valid, version: 2 },
    { ...valid, extra: true },
    { ...valid, lastCheckedAt: "not-iso" },
    { ...valid, lastErrorAt: 123 },
    { ...valid, snoozeUntil: "2026-02-30T00:00:00.000Z" },
    { ...valid, latestVersion: "v1.5.0" },
    { ...valid, skippedVersions: ["1.4.1", "1.4.1"] },
    { ...valid, skippedVersions: ["v1.4.1"] },
    { ...valid, skippedVersions: Array.from({ length: MAX_SKIPPED_VERSIONS + 1 }, (_, i) => `1.0.${i}`) },
  ];
  for (const bad of badStates) {
    assert.throws(() => writeUpdateState(dir, bad));
  }
});

test("readUpdateState reports invalid without overwriting corrupted, oversized, non-regular, or symlink state", (t) => {
  const dir = mkTemp("ignis-update-bad-state-");
  t.after(() => removeTree(dir));
  const file = updateStatePath(dir);

  fs.writeFileSync(file, "{bad json", "utf8");
  const corrupt = readUpdateState(dir);
  assert.equal(corrupt.exists, true);
  assert.equal(corrupt.invalid, true);
  assert.equal(corrupt.isSymlink, false);
  assert.ok(corrupt.error);
  assert.deepEqual(corrupt.state, defaultUpdateState());
  assert.equal(fs.readFileSync(file, "utf8"), "{bad json");

  fs.writeFileSync(file, "x".repeat(MAX_UPDATE_STATE_BYTES + 1), "utf8");
  const oversized = readUpdateState(dir);
  assert.equal(oversized.exists, true);
  assert.equal(oversized.invalid, true);
  assert.equal(oversized.isSymlink, false);

  fs.rmSync(file);
  fs.mkdirSync(file);
  const nonRegular = readUpdateState(dir);
  assert.equal(nonRegular.exists, true);
  assert.equal(nonRegular.invalid, true);
  assert.equal(nonRegular.isSymlink, false);
  assert.throws(() => writeUpdateState(dir, defaultUpdateState()));

  const symDir = mkTemp("ignis-update-sym-state-");
  t.after(() => removeTree(symDir));
  const target = path.join(symDir, "real-state.json");
  fs.writeFileSync(target, JSON.stringify(defaultUpdateState()), "utf8");
  if (trySymlink(target, updateStatePath(symDir), "file")) {
    const symRes = readUpdateState(symDir);
    assert.equal(symRes.exists, true);
    assert.equal(symRes.invalid, true);
    assert.equal(symRes.isSymlink, true);
    assert.throws(() => writeUpdateState(symDir, defaultUpdateState()));
  }
});

test("fetchLatestVersion sends HEAD with manual redirect and extracts stable version from 302 Location", async (t) => {
  let seenMethod = null;
  let seenUserAgent = null;
  const url = await withHttpServer(t, (req, res) => {
    seenMethod = req.method;
    seenUserAgent = req.headers["user-agent"];
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v1.5.0" });
    res.end();
  });

  const res = await fetchLatestVersion({ url, timeoutMs: CLI_CHECK_TIMEOUT_MS });
  assert.deepEqual(res, { ok: true, version: "1.5.0" });
  assert.equal(seenMethod, "HEAD");
  assert.equal(seenUserAgent, "ignis-swarm-update-check");
});

test("fetchLatestVersion rejects prereleases, overflows, captive portals, HTTP errors, invalid URLs, and timeouts without throwing", async (t) => {
  const prereleaseUrl = await withHttpServer(t, (_req, res) => {
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v1.5.0-rc.1" });
    res.end();
  });
  assert.deepEqual(await fetchLatestVersion({ url: prereleaseUrl }), { ok: false, reason: "no_stable_release" });

  const overflowUrl = await withHttpServer(t, (_req, res) => {
    res.writeHead(302, { Location: "/magalz/ignis-swarm/releases/tag/v9007199254740992.0.0" });
    res.end();
  });
  assert.deepEqual(await fetchLatestVersion({ url: overflowUrl }), { ok: false, reason: "no_stable_release" });

  const captiveUrl = await withHttpServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>captive portal</html>");
  });
  assert.deepEqual(await fetchLatestVersion({ url: captiveUrl }), { ok: false, reason: "http_200" });

  const notFoundUrl = await withHttpServer(t, (_req, res) => {
    res.writeHead(404);
    res.end();
  });
  assert.deepEqual(await fetchLatestVersion({ url: notFoundUrl }), { ok: false, reason: "http_404" });

  const missingLocationUrl = await withHttpServer(t, (_req, res) => {
    res.writeHead(302);
    res.end();
  });
  assert.deepEqual(await fetchLatestVersion({ url: missingLocationUrl }), { ok: false, reason: "missing_location" });

  const malformedLoc = await fetchLatestVersion({
    url: "https://github.com/magalz/ignis-swarm/releases/latest",
    fetchImpl: async () => ({
      status: 302,
      headers: new Headers({ location: "http://[::1" }),
    }),
  });
  assert.deepEqual(malformedLoc, { ok: false, reason: "no_stable_release" });

  assert.deepEqual(await fetchLatestVersion({ url: "not a url" }), { ok: false, reason: "invalid_url" });
  assert.deepEqual(await fetchLatestVersion({ url: "http://github.com/magalz/ignis-swarm/releases/latest" }), {
    ok: false,
    reason: "invalid_url",
  });
  assert.deepEqual(await fetchLatestVersion({ url: "file:///etc/passwd" }), { ok: false, reason: "invalid_url" });

  const slowUrl = await withHttpServer(t, (_req, _res) => {});
  const timedOut = await fetchLatestVersion({ url: slowUrl, timeoutMs: 50 });
  assert.deepEqual(timedOut, { ok: false, reason: "timeout" });

  const netErr = await fetchLatestVersion({
    url: "https://github.com/magalz/ignis-swarm/releases/latest",
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.deepEqual(netErr, { ok: false, reason: "network_error" });
});

test("shouldRefreshCache respects snooze, 24h TTL, 6h error backoff, and backward clock skew", () => {
  const fresh = defaultUpdateState();
  assert.equal(shouldRefreshCache(fresh, BASE_NOW_MS), true);

  const snoozed = { ...fresh, snoozeUntil: new Date(BASE_NOW_MS + 1000).toISOString() };
  assert.equal(shouldRefreshCache(snoozed, BASE_NOW_MS), false);

  const snoozeExpired = { ...fresh, snoozeUntil: new Date(BASE_NOW_MS).toISOString() };
  assert.equal(shouldRefreshCache(snoozeExpired, BASE_NOW_MS), true);

  const withinTtl = { ...fresh, lastCheckedAt: new Date(BASE_NOW_MS - CHECK_TTL_MS + 1).toISOString() };
  assert.equal(shouldRefreshCache(withinTtl, BASE_NOW_MS), false);

  const pastTtl = { ...fresh, lastCheckedAt: new Date(BASE_NOW_MS - CHECK_TTL_MS).toISOString() };
  assert.equal(shouldRefreshCache(pastTtl, BASE_NOW_MS), true);

  const withinBackoff = { ...fresh, lastErrorAt: new Date(BASE_NOW_MS - ERROR_BACKOFF_MS + 1).toISOString() };
  assert.equal(shouldRefreshCache(withinBackoff, BASE_NOW_MS), false);

  const pastBackoff = { ...fresh, lastErrorAt: new Date(BASE_NOW_MS - ERROR_BACKOFF_MS).toISOString() };
  assert.equal(shouldRefreshCache(pastBackoff, BASE_NOW_MS), true);

  const skewedCheck = { ...fresh, lastCheckedAt: new Date(BASE_NOW_MS + 60_000).toISOString() };
  assert.equal(shouldRefreshCache(skewedCheck, BASE_NOW_MS), true);

  const skewedError = { ...fresh, lastErrorAt: new Date(BASE_NOW_MS + 60_000).toISOString() };
  assert.equal(shouldRefreshCache(skewedError, BASE_NOW_MS), true);
});

test("applyCheckResult, applySnooze, and applySkipVersion transition state cleanly", () => {
  const base = defaultUpdateState();

  const okState = applyCheckResult(base, { ok: true, version: "1.5.0" }, BASE_NOW_MS);
  assert.equal(okState.lastCheckedAt, new Date(BASE_NOW_MS).toISOString());
  assert.equal(okState.lastErrorAt, null);
  assert.equal(okState.latestVersion, "1.5.0");

  const errState = applyCheckResult(okState, { ok: false, reason: "timeout" }, BASE_NOW_MS + 10_000);
  assert.equal(errState.lastCheckedAt, okState.lastCheckedAt);
  assert.equal(errState.latestVersion, "1.5.0");
  assert.equal(errState.lastErrorAt, new Date(BASE_NOW_MS + 10_000).toISOString());

  const snoozed = applySnooze(errState, { hours: SNOOZE_DEFAULT_HOURS, nowMs: BASE_NOW_MS });
  assert.equal(snoozed.snoozeUntil, new Date(BASE_NOW_MS + SNOOZE_DEFAULT_HOURS * 3_600_000).toISOString());
  assert.throws(() => applySnooze(errState, { hours: 0, nowMs: BASE_NOW_MS }));
  assert.throws(() => applySnooze(errState, { hours: SNOOZE_MAX_HOURS + 1, nowMs: BASE_NOW_MS }));
  assert.throws(() => applySnooze(errState, { hours: 1.5, nowMs: BASE_NOW_MS }));

  const skipped = applySkipVersion(snoozed, "v1.5.0");
  assert.equal(skipped.snoozeUntil, null);
  assert.deepEqual(skipped.skippedVersions, ["1.5.0"]);
  assert.throws(() => applySkipVersion(skipped, "1.5.0-rc.1"));

  let capped = defaultUpdateState();
  for (let i = 0; i < MAX_SKIPPED_VERSIONS + 5; i += 1) {
    capped = applySkipVersion(capped, `1.0.${i}`);
  }
  assert.equal(capped.skippedVersions.length, MAX_SKIPPED_VERSIONS);
  assert.equal(capped.skippedVersions[0], "1.0.5");
  assert.equal(capped.skippedVersions[MAX_SKIPPED_VERSIONS - 1], `1.0.${MAX_SKIPPED_VERSIONS + 4}`);

  const deduped = applySkipVersion(capped, "1.0.10");
  assert.equal(deduped.skippedVersions.length, MAX_SKIPPED_VERSIONS);
  assert.equal(deduped.skippedVersions[MAX_SKIPPED_VERSIONS - 1], "1.0.10");
});

test("shouldNotifyUpdate evaluates enabled, env disable, semver order, snooze, and skipped versions", () => {
  const baseState = {
    ...defaultUpdateState(),
    latestVersion: "1.5.0",
  };

  assert.deepEqual(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.4.0", state: baseState, nowMs: BASE_NOW_MS }),
    {
      currentVersion: "1.4.0",
      latestVersion: "1.5.0",
      releaseUrl: "https://github.com/magalz/ignis-swarm/releases/tag/v1.5.0",
    }
  );

  assert.equal(
    shouldNotifyUpdate({ enabled: false, currentVersion: "1.4.0", state: baseState, nowMs: BASE_NOW_MS }),
    null
  );
  assert.equal(
    shouldNotifyUpdate({
      enabled: true,
      currentVersion: "1.4.0",
      state: baseState,
      nowMs: BASE_NOW_MS,
      disabledByEnv: true,
    }),
    null
  );
  assert.equal(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.5.0", state: baseState, nowMs: BASE_NOW_MS }),
    null
  );
  assert.equal(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.6.0", state: baseState, nowMs: BASE_NOW_MS }),
    null
  );

  const snoozed = { ...baseState, snoozeUntil: new Date(BASE_NOW_MS + 1000).toISOString() };
  assert.equal(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.4.0", state: snoozed, nowMs: BASE_NOW_MS }),
    null
  );

  const snoozeExpired = { ...baseState, snoozeUntil: new Date(BASE_NOW_MS).toISOString() };
  assert.ok(shouldNotifyUpdate({ enabled: true, currentVersion: "1.4.0", state: snoozeExpired, nowMs: BASE_NOW_MS }));

  const skipped = { ...baseState, skippedVersions: ["1.5.0"] };
  assert.equal(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.4.0", state: skipped, nowMs: BASE_NOW_MS }),
    null
  );

  const newerThanSkipped = { ...skipped, latestVersion: "1.6.0" };
  assert.deepEqual(
    shouldNotifyUpdate({ enabled: true, currentVersion: "1.4.0", state: newerThanSkipped, nowMs: BASE_NOW_MS }),
    {
      currentVersion: "1.4.0",
      latestVersion: "1.6.0",
      releaseUrl: "https://github.com/magalz/ignis-swarm/releases/tag/v1.6.0",
    }
  );

  assert.equal(SESSION_CHECK_TIMEOUT_MS, 1200);
});
