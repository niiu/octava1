#!/usr/bin/env node
/**
 * Check GitHub for a newer yt-dlp zipapp and replace bin/yt-dlp if so.
 * Failures must never crash the server: they log a warning and keep the
 * current binary. Designed to run in the background after Octava starts
 * listening. Disable with OCTAVA_YTDLP_AUTOUPDATE=0.
 *
 *   node scripts/ytdlp-autoupdate.mjs [--root DIR] [--timeout MS]
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_TIMEOUT_MS = 45_000;
export const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RELEASES_API = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
export const USER_AGENT = "octava-ytdlp-autoupdate";

const SCRIPT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export function isEnabled(env = process.env) {
  const value = String(env.OCTAVA_YTDLP_AUTOUPDATE ?? "1").trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
}

export function assetUrl(tag, filename = "yt-dlp") {
  return `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/${filename}`;
}

export function sumsUrl(tag) {
  return `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/SHA2-256SUMS`;
}

export function parseVersionParts(value) {
  const text = String(value ?? "").trim();
  const match = text.match(/\d+(?:\.\d+)*/);
  if (!match) return null;
  return match[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
}

/** @returns {number} negative if a < b, 0 if equal, positive if a > b */
export function compareVersions(a, b) {
  const left = parseVersionParts(a);
  const right = parseVersionParts(b);
  if (!left || !right) return null;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isNewer(latest, current) {
  const cmp = compareVersions(latest, current);
  return cmp != null && cmp > 0;
}

export function parseLatestTag(payload) {
  const tag = String(payload?.tag_name ?? payload?.name ?? "").trim();
  return tag || null;
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const match = line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/i);
    if (match) map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

/**
 * Same resolution as scripts/octava-serve.mjs, with the fallbacks from
 * src/lib/python.server.ts so a machine without .runtime/python still works.
 */
export function resolvePython(root, env = process.env, { exists = existsSync } = {}) {
  const win = process.platform === "win32";
  const local = env.LOCALAPPDATA ?? "";
  const candidates = [
    env.OCTAVA_PYTHON,
    path.join(root, ".runtime", "python", win ? "python.exe" : "python"),
    path.join(root, ".runtime", "python", win ? "python.exe" : "bin/python3"),
    path.join(root, ".runtime", "python"),
    win ? path.join(local, "Programs", "Python", "Python313", "python.exe") : "",
    win ? path.join(local, "Programs", "Python", "Python312", "python.exe") : "",
    win ? path.join(local, "Programs", "Python", "Python311", "python.exe") : "",
    "/usr/bin/python3.14",
    "/usr/bin/python3.13",
    "/usr/bin/python3.12",
    "/usr/bin/python3.11",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    win ? "python" : "python3",
    "python",
  ].filter((bin) => Boolean(bin));

  for (const bin of candidates) {
    const looksPath = bin.includes("/") || bin.includes("\\") || bin.startsWith(".");
    if (looksPath && !exists(bin)) continue;
    return bin;
  }
  return win ? "python" : "python3";
}

export function resolveYtdlp(root, env = process.env, { exists = existsSync } = {}) {
  const win = process.platform === "win32";
  const fromEnv = env.YT_DLP_PATH;
  if (fromEnv && exists(fromEnv)) return fromEnv;
  const exe = path.join(root, "bin", "yt-dlp.exe");
  if (win && exists(exe)) return exe;
  return path.join(root, "bin", "yt-dlp");
}

export function defaultLog(message) {
  const line = `${new Date().toISOString()} [yt-dlp-autoupdate] ${message}\n`;
  try {
    process.stdout.write(line);
  } catch {
    /* ignore */
  }
}

export function runYtDlpVersion(python, ytdlp, { timeoutMs = 10_000, spawnImpl = spawn } = {}) {
  const useFrozen = /\.exe$/i.test(ytdlp);
  const command = useFrozen ? ytdlp : python;
  const args = useFrozen ? ["--version"] : [ytdlp, "--version"];
  return new Promise((resolve, reject) => {
    if (!useFrozen && !python) {
      reject(new Error("python for yt-dlp is not set"));
      return;
    }
    const child = spawnImpl(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`yt-dlp --version timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = (stdout || stderr).trim();
      if (code !== 0) {
        reject(new Error(`yt-dlp --version exited ${code}: ${text || "no output"}`));
        return;
      }
      const match = text.match(/\d+(?:\.\d+)*/);
      if (!match) {
        reject(new Error(`could not parse yt-dlp --version output: ${text}`));
        return;
      }
      resolve(match[0]);
    });
  });
}

async function fetchText(url, { fetchImpl, signal, headers } = {}) {
  const res = await fetchImpl(url, {
    signal,
    headers: { "User-Agent": USER_AGENT, Accept: "application/octet-stream, application/json, text/plain, */*", ...headers },
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`GET ${url} → ${res.status} ${res.statusText || ""}`.trim());
  }
  return res;
}

function remainingMs(deadline) {
  return Math.max(1, deadline - Date.now());
}

export async function updateYtdlp({
  root = SCRIPT_ROOT,
  env = process.env,
  log = defaultLog,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  now = Date.now,
  python,
  ytdlp,
} = {}) {
  if (!isEnabled(env)) {
    log("disabled (OCTAVA_YTDLP_AUTOUPDATE=0)");
    return { status: "disabled" };
  }

  const deadline = now() + timeoutMs;
  const ac = new AbortController();
  const kill = setTimeout(() => ac.abort(), timeoutMs);
  const binDir = path.join(root, "bin");
  const dest = ytdlp || resolveYtdlp(root, env);
  const py = python || resolvePython(root, env);
  const assetName = /\.exe$/i.test(dest) ? "yt-dlp.exe" : "yt-dlp";
  const tmp = path.join(binDir, `${path.basename(dest)}.${process.pid}.${now()}.tmp`);
  const prev = path.join(path.dirname(dest), `${path.basename(dest)}.prev`);

  const cleanupTmp = () => {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  };

  try {
    if (ac.signal.aborted) throw new Error("timed out");

    let current = null;
    if (existsSync(dest)) {
      current = await runYtDlpVersion(py, dest, {
        timeoutMs: Math.min(10_000, remainingMs(deadline)),
        spawnImpl,
      });
      log(`current ${current} (${dest})`);
    } else {
      log(`no yt-dlp at ${dest}, will try to install`);
    }

    const apiUrl = env.OCTAVA_YTDLP_RELEASES_API || RELEASES_API;
    const apiRes = await fetchText(apiUrl, { fetchImpl, signal: ac.signal });
    const release = await apiRes.json();
    const tag = parseLatestTag(release);
    if (!tag) throw new Error("latest release has no tag_name");
    log(`latest on GitHub is ${tag}`);

    if (current && !isNewer(tag, current)) {
      log(`up to date (${current})`);
      return { status: "up-to-date", current, latest: tag };
    }

    const url = env.OCTAVA_YTDLP_ASSET_URL || assetUrl(tag, assetName);
    log(`downloading ${url}`);
    const binRes = await fetchText(url, { fetchImpl, signal: ac.signal });
    const buffer = Buffer.from(await binRes.arrayBuffer());
    if (buffer.length < 1024) {
      throw new Error(`downloaded ${assetName} is too small (${buffer.length} bytes)`);
    }

    let expectedSha = null;
    try {
      const sumsRes = await fetchText(sumsUrl(tag), { fetchImpl, signal: ac.signal });
      const sums = parseSha256Sums(await sumsRes.text());
      expectedSha = sums.get(assetName) ?? null;
      if (!expectedSha) log(`SHA2-256SUMS has no entry for ${assetName}, skipping hash check`);
    } catch (err) {
      log(`SHA2-256SUMS unavailable (${err && err.message ? err.message : err}), skipping hash check`);
    }

    if (expectedSha) {
      const actualSha = createHash("sha256").update(buffer).digest("hex");
      if (actualSha !== expectedSha) {
        throw new Error(`sha256 mismatch for ${assetName}: got ${actualSha}, expected ${expectedSha}`);
      }
      log(`sha256 ok ${actualSha}`);
    }

    writeFileSync(tmp, buffer, { mode: 0o755 });
    try {
      chmodSync(tmp, 0o755);
    } catch {
      /* ignore */
    }

    const downloadedVersion = await runYtDlpVersion(py, tmp, {
      timeoutMs: Math.min(10_000, remainingMs(deadline)),
      spawnImpl,
    });
    const tagVersion = parseVersionParts(tag)?.join(".");
    if (tagVersion && downloadedVersion !== tagVersion && compareVersions(downloadedVersion, tag) !== 0) {
      throw new Error(`downloaded --version is ${downloadedVersion}, expected ${tag}`);
    }
    log(`verified --version ${downloadedVersion}`);

    if (existsSync(dest)) {
      try {
        if (existsSync(prev)) unlinkSync(prev);
      } catch {
        /* ignore */
      }
      renameSync(dest, prev);
      log(`kept previous as ${prev}`);
    }
    try {
      renameSync(tmp, dest);
    } catch (err) {
      if (existsSync(prev) && !existsSync(dest)) {
        try {
          renameSync(prev, dest);
          log("restore of previous binary after failed rename");
        } catch (restoreErr) {
          log(`failed to restore previous binary: ${restoreErr && restoreErr.message ? restoreErr.message : restoreErr}`);
        }
      }
      throw err;
    }

    log(`updated ${current ?? "none"} → ${downloadedVersion}`);
    return { status: "updated", current, latest: tag, version: downloadedVersion, dest, prev: existsSync(prev) ? prev : null };
  } catch (err) {
    cleanupTmp();
    const message = err && err.name === "AbortError" ? `timed out after ${timeoutMs}ms` : (err && err.message ? err.message : String(err));
    log(`warning: ${message}; keeping existing binary`);
    return { status: "error", error: message };
  } finally {
    clearTimeout(kill);
    cleanupTmp();
  }
}

export function startYtdlpAutoupdate({
  root = SCRIPT_ROOT,
  env = process.env,
  log = defaultLog,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  fetchImpl,
  spawnImpl,
  python,
  ytdlp,
} = {}) {
  if (!isEnabled(env)) {
    log("disabled (OCTAVA_YTDLP_AUTOUPDATE=0)");
    return { timer: null, promise: Promise.resolve({ status: "disabled" }) };
  }

  const run = () =>
    updateYtdlp({ root, env, log, timeoutMs, fetchImpl, spawnImpl, python, ytdlp }).catch((err) => {
      const message = err && err.message ? err.message : String(err);
      log(`warning: ${message}; keeping existing binary`);
      return { status: "error", error: message };
    });

  const promise = run();
  const timer =
    intervalMs > 0
      ? setInterval(() => {
          run();
        }, intervalMs)
      : null;
  if (timer && typeof timer.unref === "function") timer.unref();
  return { timer, promise };
}

function parseCli(argv) {
  const opts = { root: SCRIPT_ROOT, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") opts.root = path.resolve(argv[++i] ?? "");
    else if (arg === "--timeout") opts.timeoutMs = Number.parseInt(argv[++i] ?? "", 10) || DEFAULT_TIMEOUT_MS;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseCli(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write("usage: node scripts/ytdlp-autoupdate.mjs [--root DIR] [--timeout MS]\n");
      process.exit(0);
    }
    const result = await updateYtdlp({ root: opts.root, timeoutMs: opts.timeoutMs });
    process.exit(result.status === "error" ? 1 : 0);
  } catch (err) {
    defaultLog(`warning: ${err && err.message ? err.message : err}; keeping existing binary`);
    process.exit(1);
  }
}
