import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { recordFailure } from "./failures";
import type { UsageFailure, UsageResult, UsageWindow } from "./types";

// Google Antigravity CLI (`agy`) stores its consumer OAuth credential in the OS
// keyring (service "gemini", account "antigravity", encoded with go-keyring's
// base64 prefix) and talks to Cloud Code's internal daily endpoint.
const DEFAULT_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const KEYRING_SERVICE = "gemini";
const KEYRING_ACCOUNT = "antigravity";
const GO_KEYRING_B64_PREFIX = "go-keyring-base64:";
const FALLBACK_CLI_VERSION = "1.5.15";

const REFRESH_SKEW_MS = 60_000;
const CLI_REFRESH_TIMEOUT_MS = 15_000;
const PROJECT_TTL_MS = 6 * 60 * 60_000;

const SUCCESS_TTL_MS = 60_000;
const ERROR_TTL_MS = 5 * 60_000;
const AUTH_RECOVERY_TTL_MS = 15_000;
const RATELIMIT_TTL_MS = 15 * 60_000;
const MAX_RATELIMIT_TTL_MS = 4 * 60 * 60_000;
const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;

// Untouched Antigravity buckets report remainingFraction: 1 with resetTime set
// to `now + windowSecs` and no `description`. Treat a reset within this margin
// of a full window as "no reset scheduled" so an unused pool doesn't display a
// rolling 5h/7d timer that jumps back on every poll.
const UNUSED_RESET_SLACK_SECS = 120;

export type StoredAgyCredential = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // unix ms; 0 when unknown
};

export type LastGoodAgy = { atMs: number; windows: UsageWindow[] };
export type AgyFetchResult = { result: UsageResult; ttl: number };

const CACHE_DIR = process.env.AGY_CACHE_DIR || path.join(process.cwd(), ".cache");
const LAST_GOOD_PATH = path.join(CACHE_DIR, "agy-last-good.json");

let cachedUserAgent: string | null = null;
let cachedProject: { value: string | null; at: number; credFingerprint: string | null } | null = null;
let inFlight: Promise<UsageResult> | null = null;
let cache: {
  at: number;
  ttl: number;
  result: UsageResult;
  credentialFingerprint: string | null;
} | null = null;
let lastGood: LastGoodAgy | null = null;
let failureLog: UsageFailure[] = [];
let rateLimitStreak = 0;

function endpointBase(): string {
  const configured = process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT?.trim();
  return (configured || DEFAULT_ENDPOINT).replace(/\/+$/, "");
}

function goPlatform(platform: NodeJS.Platform): string {
  if (platform === "win32") return "windows";
  return platform;
}

function goArch(arch: string): string {
  if (arch === "x64") return "amd64";
  if (arch === "ia32") return "386";
  return arch;
}

// Antigravity's Cloud Code backend gates quota groups on the client User-Agent
// (generic or outdated strings omit the Gemini Models group). Mirror the
// installed `agy` CLI's version and platform.
export function agyUserAgentFromVersion(
  versionOutput: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const version = versionOutput.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0] ?? FALLBACK_CLI_VERSION;
  return `antigravity/cli/${version} ${goPlatform(platform)}/${goArch(arch)}`;
}

// Resolve `agy` on PATH or common user install paths (pm2 often runs with a
// narrower PATH that omits ~/.local/bin). An explicit ANTIGRAVITY_CLI_PATH is
// authoritative.
export function resolveAgyBinary(
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
): string | null {
  if ("ANTIGRAVITY_CLI_PATH" in env) {
    const explicit = env.ANTIGRAVITY_CLI_PATH?.trim();
    if (!explicit) return null;
    try {
      fs.accessSync(explicit, fs.constants.X_OK);
      return explicit;
    } catch {
      return null;
    }
  }

  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, "agy")),
    path.join(homeDir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* try next */ }
  }
  return null;
}

function getAgyUserAgent(): string {
  if (cachedUserAgent) return cachedUserAgent;
  const bin = resolveAgyBinary();
  if (bin) {
    try {
      const version = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      });
      cachedUserAgent = agyUserAgentFromVersion(version);
      return cachedUserAgent;
    } catch { /* fall through to default */ }
  }
  cachedUserAgent = agyUserAgentFromVersion("");
  return cachedUserAgent;
}

function decodeMaybeHex(raw: string): string {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 2) {
    const decoded = Buffer.from(trimmed, "hex").toString("utf8");
    if (decoded.startsWith(GO_KEYRING_B64_PREFIX) || decoded.startsWith("{")) {
      return decoded;
    }
  }
  return trimmed;
}

// Parse the keyring secret written by `agy` (via go-keyring): either
// `go-keyring-base64:<base64(json)>`, hex-wrapped, or plain JSON.
export function parseKeyringPayload(raw: string): StoredAgyCredential | null {
  const decoded = decodeMaybeHex(raw);
  let jsonStr = decoded;
  if (decoded.startsWith(GO_KEYRING_B64_PREFIX)) {
    try {
      jsonStr = Buffer.from(decoded.slice(GO_KEYRING_B64_PREFIX.length), "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const tokenObj = (root.token && typeof root.token === "object" ? root.token : root) as Record<string, unknown>;
  const accessToken = typeof tokenObj.access_token === "string"
    ? tokenObj.access_token
    : typeof tokenObj.accessToken === "string"
      ? tokenObj.accessToken
      : "";
  if (!accessToken) return null;

  const refreshToken = typeof tokenObj.refresh_token === "string" && tokenObj.refresh_token.length > 0
    ? tokenObj.refresh_token
    : typeof tokenObj.refreshToken === "string" && tokenObj.refreshToken.length > 0
      ? tokenObj.refreshToken
      : undefined;

  let expiresAt = 0;
  if (typeof tokenObj.expiry === "string") {
    const t = Date.parse(tokenObj.expiry);
    if (Number.isFinite(t)) expiresAt = t;
  } else if (typeof tokenObj.expiry_date === "number" && Number.isFinite(tokenObj.expiry_date)) {
    expiresAt = tokenObj.expiry_date > 1e12 ? tokenObj.expiry_date : tokenObj.expiry_date * 1000;
  } else if (typeof tokenObj.expiresAt === "number" && Number.isFinite(tokenObj.expiresAt)) {
    expiresAt = tokenObj.expiresAt > 1e12 ? tokenObj.expiresAt : tokenObj.expiresAt * 1000;
  }

  return { accessToken, ...(refreshToken ? { refreshToken } : {}), expiresAt };
}

function readKeyringRaw(): string | null {
  if (process.platform === "darwin") {
    try {
      return execFileSync(
        "security",
        ["find-generic-password", "-s", KEYRING_SERVICE, "-a", KEYRING_ACCOUNT, "-w"],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      return null;
    }
  }
  if (process.platform === "linux") {
    try {
      return execFileSync(
        "secret-tool",
        ["lookup", "service", KEYRING_SERVICE, "username", KEYRING_ACCOUNT],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      return null;
    }
  }
  return null;
}

function loadStoredCreds(): StoredAgyCredential | null {
  const raw = readKeyringRaw();
  return raw === null ? null : parseKeyringPayload(raw);
}

export function credentialFingerprint(credential: StoredAgyCredential | null): string | null {
  if (!credential) return null;
  return createHash("sha256")
    .update(`${credential.expiresAt}\0${credential.accessToken}`)
    .digest("base64url")
    .slice(0, 16);
}

export function hasNewerUsableCredential(
  cachedFingerprint: string | null,
  current: StoredAgyCredential | null,
  nowMs: number,
): boolean {
  return current != null
    && (current.expiresAt === 0 || nowMs < current.expiresAt - REFRESH_SKEW_MS)
    && credentialFingerprint(current) !== cachedFingerprint;
}

function isUsageWindow(w: unknown): w is UsageWindow {
  if (!w || typeof w !== "object") return false;
  const x = w as Record<string, unknown>;
  return typeof x.label === "string"
    && typeof x.usedPercent === "number" && Number.isFinite(x.usedPercent)
    && (x.resetAt === undefined
      || (typeof x.resetAt === "number" && Number.isFinite(x.resetAt)))
    && (x.windowSecs === undefined
      || (typeof x.windowSecs === "number" && Number.isFinite(x.windowSecs)))
    && (x.detail === undefined || typeof x.detail === "string");
}

export function persistLastGood(lg: LastGoodAgy, file: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(lg));
  } catch { /* best-effort cache */ }
}

export function loadLastGoodFromDisk(file: string): LastGoodAgy | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as Record<string, unknown>;
    if (typeof p.atMs !== "number" || !Number.isFinite(p.atMs)) return null;
    if (!Array.isArray(p.windows) || !p.windows.every(isUsageWindow)) return null;
    return { atMs: p.atMs, windows: p.windows as UsageWindow[] };
  } catch {
    return null;
  }
}

export function applyAgyStaleFallback(
  fresh: AgyFetchResult,
  lg: LastGoodAgy | null,
  nowMs: number,
): AgyFetchResult {
  if (fresh.result.ok) return fresh;
  if (!lg || nowMs - lg.atMs >= MAX_STALE_MS) return fresh;
  return {
    result: {
      ok: true,
      windows: lg.windows,
      snapshotAt: Math.floor(lg.atMs / 1000),
      staleReason: fresh.result.error,
    },
    ttl: fresh.ttl,
  };
}

export function calculateRateLimitBackoff(retryAfterMs: number | null, streak: number): number {
  if (retryAfterMs != null && retryAfterMs > 0) return retryAfterMs;
  const exponent = Math.max(0, Math.min(streak, 4));
  return Math.min(RATELIMIT_TTL_MS * (2 ** exponent), MAX_RATELIMIT_TTL_MS);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs > 0) return secs * 1000;
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function describeError(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  if (b.error && typeof b.error === "object") {
    const e = b.error as Record<string, unknown>;
    const status = typeof e.status === "string" ? e.status : "";
    const message = typeof e.message === "string" ? e.message : "";
    const parts = [status, message].filter(Boolean).join(": ");
    return parts ? ` (${parts})` : "";
  }
  if (typeof b.error === "string") {
    const desc = typeof b.error_description === "string" ? `: ${b.error_description}` : "";
    return ` (${b.error}${desc})`;
  }
  return "";
}

type RawQuotaBucket = {
  bucketId?: unknown;
  displayName?: unknown;
  window?: unknown;
  resetTime?: unknown;
  description?: unknown;
  remainingFraction?: unknown;
};

type RawQuotaGroup = {
  displayName?: unknown;
  description?: unknown;
  buckets?: unknown;
};

function shortGroupLabel(displayName: string): string {
  const cleaned = displayName.trim().replace(/\s+models$/i, "").replace(/\s+and\s+/gi, " & ");
  return cleaned || displayName.trim();
}

function parseWindowSpec(bucket: RawQuotaBucket): { label: string; windowSecs?: number } | null {
  const rawWindow = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
  const rawId = typeof bucket.bucketId === "string" ? bucket.bucketId.trim().toLowerCase() : "";
  const candidate = rawWindow || rawId.split("-").at(-1) || "";

  if (candidate === "5h" || candidate === "5_hour" || candidate === "5hr") {
    return { label: "5h", windowSecs: 5 * 3600 };
  }
  if (candidate === "weekly" || candidate === "7d" || candidate === "1w" || candidate === "week") {
    return { label: "weekly", windowSecs: 7 * 24 * 3600 };
  }
  const match = candidate.match(/^(\d+)([mhdw])$/);
  if (match) {
    const n = Number(match[1]);
    const unit = match[2];
    if (Number.isFinite(n) && n > 0) {
      if (unit === "w" && n === 1) return { label: "weekly", windowSecs: 7 * 24 * 3600 };
      if (unit === "d" && n === 7) return { label: "weekly", windowSecs: 7 * 24 * 3600 };
      const mult = unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 7 * 86400;
      return { label: `${n}${unit}`, windowSecs: n * mult };
    }
  }
  if (typeof bucket.displayName === "string" && bucket.displayName.trim()) {
    return { label: bucket.displayName.trim() };
  }
  return candidate ? { label: candidate } : null;
}

function parseResetSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  return null;
}

// Pure mapping from `v1internal:retrieveUserQuotaSummary` onto UsageResult.
// Groups stay in API order (Gemini first, Claude & GPT second); within each
// group, shorter windows (5h) sort ahead of longer ones (weekly) to match the
// Claude and Codex gauges.
export function normalizeAgyUsage(raw: unknown, nowMs = Date.now()): UsageResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "response is not an object" };
  }
  const root = raw as Record<string, unknown>;
  const payload = (root.response && typeof root.response === "object" ? root.response : root) as Record<string, unknown>;
  if (!Array.isArray(payload.groups) || payload.groups.length === 0) {
    return { ok: false, error: "no quota groups in response" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const windows: UsageWindow[] = [];
  const seenLabels = new Set<string>();

  for (const rawGroup of payload.groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const group = rawGroup as RawQuotaGroup;
    if (!Array.isArray(group.buckets)) continue;
    const groupName = typeof group.displayName === "string" && group.displayName.trim()
      ? shortGroupLabel(group.displayName)
      : "";
    const groupDesc = typeof group.description === "string" && group.description.trim()
      ? group.description.trim()
      : undefined;

    const groupWindows: UsageWindow[] = [];
    for (const rawBucket of group.buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const bucket = rawBucket as RawQuotaBucket;
      const spec = parseWindowSpec(bucket);
      if (!spec) continue;

      const resetSec = parseResetSeconds(bucket.resetTime);
      const bucketDesc = typeof bucket.description === "string" && bucket.description.trim()
        ? bucket.description.trim()
        : undefined;

      // Proto3 JSON omits zero-valued floats, so a bucket with a reset time or
      // description and an omitted remainingFraction means 0 remaining (100% used).
      let remainingFraction: number;
      if (typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)) {
        remainingFraction = bucket.remainingFraction;
      } else if (bucket.remainingFraction === undefined && (resetSec != null || bucketDesc != null)) {
        remainingFraction = 0;
      } else {
        continue;
      }

      const clampedRemaining = Math.min(1, Math.max(0, remainingFraction));
      const usedPercent = Math.round((1 - clampedRemaining) * 10000) / 100;

      const isUnusedPlaceholderReset = clampedRemaining >= 1
        && bucketDesc == null
        && spec.windowSecs != null
        && resetSec != null
        && resetSec - nowSec >= spec.windowSecs - UNUSED_RESET_SLACK_SECS;

      let label = groupName ? `${groupName} · ${spec.label}` : spec.label;
      if (seenLabels.has(label) && typeof bucket.bucketId === "string" && bucket.bucketId.trim()) {
        label = bucket.bucketId.trim();
      }
      if (seenLabels.has(label)) continue;
      seenLabels.add(label);

      const win: UsageWindow = { label, usedPercent };
      if (resetSec != null && !isUnusedPlaceholderReset) win.resetAt = resetSec;
      if (spec.windowSecs != null) win.windowSecs = spec.windowSecs;
      if (groupDesc) win.detail = groupDesc;
      groupWindows.push(win);
    }

    groupWindows.sort((a, b) => (a.windowSecs ?? Infinity) - (b.windowSecs ?? Infinity));
    windows.push(...groupWindows);
  }

  if (windows.length === 0) {
    return { ok: false, error: "no usable quota windows in response" };
  }
  return { ok: true, windows };
}

// Refresh an expired or rejected access token by asking the installed `agy` CLI
// to run a lightweight authenticated command (`agy models`). That keeps Google's
// OAuth client credentials inside `agy` and keeps the OS keyring in sync.
function refreshViaAgyCli(): Promise<{ ok: true } | { ok: false; error: string }> {
  const bin = resolveAgyBinary();
  if (!bin) {
    return Promise.resolve({ ok: false, error: "agy binary not found to refresh expired token (run `agy` to sign in)" });
  }
  return new Promise((resolve) => {
    execFile(
      bin,
      ["models"],
      {
        timeout: CLI_REFRESH_TIMEOUT_MS,
        killSignal: "SIGKILL",
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      },
      (err) => {
        if (err) {
          resolve({ ok: false, error: `agy token refresh failed: ${err.message}` });
          return;
        }
        resolve({ ok: true });
      },
    );
  });
}

type TokenResult = { token: string; credFingerprint: string | null } | { error: string };

async function getValidToken(rejectedAccessToken?: string): Promise<TokenResult> {
  const stored = loadStoredCreds();
  if (!stored) {
    return { error: "cannot read Antigravity credentials from keyring (run `agy` to sign in)" };
  }
  const now = Date.now();
  const isFresh = (stored.expiresAt === 0 || now < stored.expiresAt - REFRESH_SKEW_MS)
    && stored.accessToken !== rejectedAccessToken;
  if (isFresh) {
    return { token: stored.accessToken, credFingerprint: credentialFingerprint(stored) };
  }

  // Only invoke `agy` when a refresh token already exists so a logged-out
  // machine never triggers an interactive OAuth browser prompt in the background.
  if (!stored.refreshToken) {
    return { error: "Antigravity token expired and no refresh token found (run `agy` to sign in)" };
  }

  const refreshed = await refreshViaAgyCli();
  if (!refreshed.ok) return { error: refreshed.error };

  const reloaded = loadStoredCreds();
  if (!reloaded || reloaded.accessToken === rejectedAccessToken) {
    return { error: "Antigravity credentials were not refreshed (run `agy` to sign in)" };
  }
  if (reloaded.expiresAt > 0 && Date.now() >= reloaded.expiresAt - REFRESH_SKEW_MS) {
    return { error: "Antigravity token remained expired after refresh (run `agy` to sign in)" };
  }
  return { token: reloaded.accessToken, credFingerprint: credentialFingerprint(reloaded) };
}

async function discoverProject(token: string, credFingerprint: string | null): Promise<string | null> {
  const now = Date.now();
  if (
    cachedProject
    && cachedProject.credFingerprint === credFingerprint
    && now - cachedProject.at < PROJECT_TTL_MS
  ) {
    return cachedProject.value;
  }
  try {
    const res = await fetch(`${endpointBase()}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": getAgyUserAgent(),
      },
      body: JSON.stringify({
        metadata: { ideType: "ANTIGRAVITY", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { cloudaicompanionProject?: string | { id?: string } | null };
    const project = typeof body?.cloudaicompanionProject === "string"
      ? body.cloudaicompanionProject.trim() || null
      : typeof body?.cloudaicompanionProject?.id === "string"
        ? body.cloudaicompanionProject.id.trim() || null
        : null;
    cachedProject = { value: project, at: now, credFingerprint };
    return project;
  } catch {
    return null;
  }
}

export async function fetchAgyUsageWithToken(
  token: string,
  allowAuthRecovery: boolean,
  {
    credFingerprint = null,
    recoverToken = getValidToken,
    project,
  }: {
    credFingerprint?: string | null;
    recoverToken?: (rejectedAccessToken?: string) => Promise<TokenResult>;
    project?: string | null;
  } = {},
): Promise<AgyFetchResult> {
  try {
    const resolvedProject = project !== undefined ? project : await discoverProject(token, credFingerprint);
    const res = await fetch(`${endpointBase()}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": getAgyUserAgent(),
      },
      body: JSON.stringify(resolvedProject ? { project: resolvedProject } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

    if (res.status === 429) {
      const retryAfterMs = calculateRateLimitBackoff(
        parseRetryAfter(res.headers.get("Retry-After")),
        rateLimitStreak,
      );
      rateLimitStreak += 1;
      const retryAt = new Date(Date.now() + retryAfterMs).toLocaleTimeString();
      return {
        result: { ok: false, error: `rate limited — retrying after ${retryAt}` },
        ttl: retryAfterMs,
      };
    }

    if (res.status === 401) {
      if (allowAuthRecovery) {
        try { await res.body?.cancel(); } catch { /* best effort */ }
        const recovered = await recoverToken(token);
        if ("token" in recovered) {
          return fetchAgyUsageWithToken(recovered.token, false, {
            credFingerprint: recovered.credFingerprint,
            recoverToken,
            ...(project !== undefined ? { project } : {}),
          });
        }
        return {
          result: { ok: false, error: `automatic token recovery failed: ${recovered.error}` },
          ttl: AUTH_RECOVERY_TTL_MS,
        };
      }
    }

    if (!res.ok) {
      let detail = "";
      try { detail = describeError(await res.json()); } catch { /* not JSON */ }
      return {
        result: { ok: false, error: `quota endpoint HTTP ${res.status}${detail}` },
        ttl: res.status === 401 ? AUTH_RECOVERY_TTL_MS : ERROR_TTL_MS,
      };
    }

    rateLimitStreak = 0;
    return { result: normalizeAgyUsage(await res.json()), ttl: SUCCESS_TTL_MS };
  } catch (e) {
    return {
      result: { ok: false, error: `quota endpoint fetch failed: ${(e as Error).message}` },
      ttl: ERROR_TTL_MS,
    };
  }
}

async function fetchFresh(): Promise<AgyFetchResult> {
  const t = await getValidToken();
  if ("error" in t) return { result: { ok: false, error: t.error }, ttl: AUTH_RECOVERY_TTL_MS };
  return fetchAgyUsageWithToken(t.token, true, { credFingerprint: t.credFingerprint });
}

function withFailures(fetchResult: AgyFetchResult): AgyFetchResult {
  if (failureLog.length === 0) return fetchResult;
  return { ...fetchResult, result: { ...fetchResult.result, failures: failureLog } };
}

async function doFetchAgyUsage(): Promise<AgyFetchResult> {
  const fresh = await fetchFresh();
  if (fresh.result.ok) {
    lastGood = { atMs: Date.now(), windows: fresh.result.windows };
    persistLastGood(lastGood, LAST_GOOD_PATH);
    return withFailures(fresh);
  }

  console.error(`[agy-usage] fetch failed: ${fresh.result.error}`);
  failureLog = recordFailure(failureLog, fresh.result.error, Math.floor(Date.now() / 1000));

  if (!lastGood) lastGood = loadLastGoodFromDisk(LAST_GOOD_PATH);
  return withFailures(applyAgyStaleFallback(fresh, lastGood, Date.now()));
}

export async function fetchAgyUsage(): Promise<UsageResult> {
  if (inFlight) return inFlight;
  const now = Date.now();
  if (cache && now - cache.at < cache.ttl) {
    const cachedFetchFailed = !cache.result.ok || cache.result.staleReason != null;
    if (!cachedFetchFailed) return cache.result;
    if (!hasNewerUsableCredential(cache.credentialFingerprint, loadStoredCreds(), now)) {
      return cache.result;
    }
  }

  const fingerprintAtStart = credentialFingerprint(loadStoredCreds());
  const request = doFetchAgyUsage().then((fresh) => {
    cache = {
      at: Date.now(),
      ttl: fresh.ttl,
      result: fresh.result,
      credentialFingerprint: fingerprintAtStart,
    };
    return fresh.result;
  });
  inFlight = request;
  try {
    return await request;
  } finally {
    if (inFlight === request) inFlight = null;
  }
}
