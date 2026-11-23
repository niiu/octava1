import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  assetUrl,
  compareVersions,
  isEnabled,
  isNewer,
  parseLatestTag,
  parseSha256Sums,
  parseVersionParts,
  resolvePython,
  resolveYtdlp,
  startYtdlpAutoupdate,
  sumsUrl,
  updateYtdlp,
} from "./ytdlp-autoupdate.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts/ytdlp-autoupdate.mjs");
const OLD_YTDLP = join(REPO_ROOT, ".git/ytdlp-2026.08.19.bin");

function extractOldZipapp() {
  if (existsSync(OLD_YTDLP)) return OLD_YTDLP;
  const result = spawnSync("git", ["show", "main:bin/yt-dlp"], {
    cwd: REPO_ROOT,
    encoding: "buffer",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git show main:bin/yt-dlp failed: ${result.stderr}`);
  }
  writeFileSync(OLD_YTDLP, result.stdout);
  chmodSync(OLD_YTDLP, 0o755);
  return OLD_YTDLP;
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "ytdlp-auto-"));
  mkdirSync(join(root, "bin"), { recursive: true });
  return root;
}

test("isEnabled is on by default and off for 0/false/off/no", () => {
  assert.equal(isEnabled({}), true);
  assert.equal(isEnabled({ OCTAVA_YTDLP_AUTOUPDATE: "1" }), true);
  assert.equal(isEnabled({ OCTAVA_YTDLP_AUTOUPDATE: "0" }), false);
  assert.equal(isEnabled({ OCTAVA_YTDLP_AUTOUPDATE: "false" }), false);
  assert.equal(isEnabled({ OCTAVA_YTDLP_AUTOUPDATE: "OFF" }), false);
  assert.equal(isEnabled({ OCTAVA_YTDLP_AUTOUPDATE: "No" }), false);
});

test("version compare treats YYYY.MM.DD tags as numbers", () => {
  assert.deepEqual(parseVersionParts("2026.10.26\n"), [2026, 10, 26]);
  assert.equal(compareVersions("2026.10.26", "2026.08.19") > 0, true);
  assert.equal(isNewer("2026.10.26", "2026.08.19"), true);
  assert.equal(isNewer("2026.08.19", "2026.10.26"), false);
  assert.equal(isNewer("2026.10.26", "2026.10.26"), false);
  assert.equal(isNewer("2026.10.26.1", "2026.10.26"), true);
});

test("parseLatestTag and SHA2-256SUMS", () => {
  assert.equal(parseLatestTag({ tag_name: "2026.10.26" }), "2026.10.26");
  assert.equal(parseLatestTag({}), null);
  const sums = parseSha256Sums(
    "e51e69e89489f199530f13d32a4342da3ddb2cf34842f364603a066db05afbf3  yt-dlp\n"
      + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  yt-dlp.exe\n",
  );
  assert.equal(sums.get("yt-dlp"), "e51e69e89489f199530f13d32a4342da3ddb2cf34842f364603a066db05afbf3");
  assert.equal(assetUrl("2026.10.26"), "https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp");
  assert.equal(sumsUrl("2026.10.26"), "https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/SHA2-256SUMS");
});

test("resolvePython prefers OCTAVA_PYTHON then .runtime, then system python", () => {
  const root = makeRoot();
  const custom = join(root, "custom-python");
  writeFileSync(custom, "");
  assert.equal(resolvePython(root, { OCTAVA_PYTHON: custom }), custom);
  const runtime = join(root, ".runtime", "python", "python");
  mkdirSync(dirname(runtime), { recursive: true });
  writeFileSync(runtime, "");
  assert.equal(resolvePython(root, {}), runtime);
  const empty = makeRoot();
  const fallback = resolvePython(empty, {});
  assert.ok(fallback === "python3" || fallback.includes("python"));
});

test("resolveYtdlp uses YT_DLP_PATH when the file exists", () => {
  const root = makeRoot();
  const dest = join(root, "bin", "yt-dlp");
  writeFileSync(dest, "x");
  assert.equal(resolveYtdlp(root, { YT_DLP_PATH: dest }), dest);
  assert.equal(resolveYtdlp(root, {}), dest);
});

test("disabled env skips the update and does not throw", async () => {
  const logs = [];
  const result = await updateYtdlp({
    root: makeRoot(),
    env: { OCTAVA_YTDLP_AUTOUPDATE: "0" },
    log: (m) => logs.push(m),
    fetchImpl: async () => {
      throw new Error("should not fetch");
    },
  });
  assert.equal(result.status, "disabled");
  assert.match(logs.join("\n"), /disabled/);
});

test("network / bad URL failure logs a warning and keeps the existing binary", async () => {
  const root = makeRoot();
  const dest = join(root, "bin", "yt-dlp");
  const before = readFileSync(extractOldZipapp());
  copyFileSync(extractOldZipapp(), dest);
  chmodSync(dest, 0o755);
  const logs = [];
  const result = await updateYtdlp({
    root,
    env: { OCTAVA_PYTHON: "python3", OCTAVA_YTDLP_RELEASES_API: "https://127.0.0.1:1/releases/latest" },
    python: "python3",
    ytdlp: dest,
    log: (m) => logs.push(m),
    timeoutMs: 3_000,
    fetchImpl: async () => {
      throw new Error("GET https://127.0.0.1:1/releases/latest → failed");
    },
  });
  assert.equal(result.status, "error");
  assert.match(result.error, /failed|timed out|fetch|ECONNREFUSED/i);
  assert.match(logs.join("\n"), /warning:/);
  assert.deepEqual(readFileSync(dest), before);
  assert.equal(existsSync(join(root, "bin", "yt-dlp.prev")), false);
});

test("mocked update writes the new zipapp and keeps .prev", async () => {
  const root = makeRoot();
  const dest = join(root, "bin", "yt-dlp");
  const oldBin = extractOldZipapp();
  const newBin = join(REPO_ROOT, "bin", "yt-dlp");
  copyFileSync(oldBin, dest);
  chmodSync(dest, 0o755);
  const newBytes = readFileSync(newBin);
  const logs = [];

  const fetchImpl = async (url) => {
    if (String(url).includes("/releases/latest")) {
      return {
        ok: true,
        json: async () => ({ tag_name: "2026.10.26" }),
      };
    }
    if (String(url).endsWith("/SHA2-256SUMS")) {
      return {
        ok: true,
        text: async () =>
          "e51e69e89489f199530f13d32a4342da3ddb2cf34842f364603a066db05afbf3  yt-dlp\n",
      };
    }
    if (String(url).endsWith("/yt-dlp")) {
      return {
        ok: true,
        arrayBuffer: async () => newBytes.buffer.slice(newBytes.byteOffset, newBytes.byteOffset + newBytes.byteLength),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const result = await updateYtdlp({
    root,
    env: { OCTAVA_PYTHON: "python3" },
    python: "python3",
    ytdlp: dest,
    log: (m) => logs.push(m),
    fetchImpl,
    timeoutMs: 30_000,
  });

  assert.equal(result.status, "updated");
  assert.equal(result.version, "2026.10.26");
  assert.equal(existsSync(join(root, "bin", "yt-dlp.prev")), true);
  const ver = spawnSync("python3", [dest, "--version"], { encoding: "utf8" });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), "2026.10.26");
  const prevVer = spawnSync("python3", [join(root, "bin", "yt-dlp.prev"), "--version"], { encoding: "utf8" });
  assert.equal(prevVer.status, 0);
  assert.equal(prevVer.stdout.trim(), "2026.08.19");
  assert.match(logs.join("\n"), /updated 2026\.08\.19 → 2026\.10\.26/);
});

test("startYtdlpAutoupdate with interval 0 does not throw on fetch failure", async () => {
  const { promise, timer } = startYtdlpAutoupdate({
    root: makeRoot(),
    env: { OCTAVA_PYTHON: "python3" },
    intervalMs: 0,
    timeoutMs: 1_000,
    log: () => {},
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(timer, null);
  const result = await promise;
  assert.equal(result.status, "error");
});

test("CLI with a bad API URL exits 1 and leaves the old zipapp in place", () => {
  const root = makeRoot();
  const dest = join(root, "bin", "yt-dlp");
  const before = readFileSync(extractOldZipapp());
  copyFileSync(extractOldZipapp(), dest);
  chmodSync(dest, 0o755);
  const result = spawnSync(process.execPath, [SCRIPT, "--root", root, "--timeout", "4000"], {
    encoding: "utf8",
    env: {
      ...process.env,
      OCTAVA_PYTHON: "python3",
      OCTAVA_YTDLP_RELEASES_API: "https://127.0.0.1:1/releases/latest",
    },
  });
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /warning:/);
  assert.deepEqual(readFileSync(dest), before);
  assert.equal(existsSync(join(root, "bin", "yt-dlp.prev")), false);
});

test("CLI upgrades a 2026.08.19 zipapp from GitHub and keeps .prev", () => {
  const root = makeRoot();
  const dest = join(root, "bin", "yt-dlp");
  copyFileSync(extractOldZipapp(), dest);
  chmodSync(dest, 0o755);
  const before = spawnSync("python3", [dest, "--version"], { encoding: "utf8" });
  assert.equal(before.stdout.trim(), "2026.08.19");
  const result = spawnSync(process.execPath, [SCRIPT, "--root", root, "--timeout", "45000"], {
    encoding: "utf8",
    env: { ...process.env, OCTAVA_PYTHON: "python3" },
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /updated 2026\.08\.19 → 2026\.10\.26/);
  const after = spawnSync("python3", [dest, "--version"], { encoding: "utf8" });
  assert.equal(after.stdout.trim(), "2026.10.26");
  const prev = spawnSync("python3", [join(root, "bin", "yt-dlp.prev"), "--version"], { encoding: "utf8" });
  assert.equal(prev.stdout.trim(), "2026.08.19");
});
