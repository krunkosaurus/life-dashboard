import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  agyUserAgentFromVersion,
  applyAgyStaleFallback,
  calculateRateLimitBackoff,
  credentialFingerprint,
  fetchAgyUsageWithToken,
  hasNewerUsableCredential,
  loadLastGoodFromDisk,
  normalizeAgyUsage,
  parseKeyringPayload,
  persistLastGood,
  resolveAgyBinary,
} from "../agy";

const lastGoodTestFile = path.join(os.tmpdir(), `life-dashboard-agy-last-good-${process.pid}.json`);

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(lastGoodTestFile, { force: true });
});

// Shape returned by `daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`.
const liveSummary = {
  groups: [
    {
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-11-30T12:09:44Z",
          description: "You have used some of your weekly limit, it will fully refresh in 6 days, 23 hours.",
          remainingFraction: 0.9954273,
        },
        {
          bucketId: "gemini-5h",
          displayName: "Five Hour Limit Remaining",
          window: "5h",
          resetTime: "2026-11-23T17:09:44Z",
          description: "You have used some of your 5-hour limit, it will fully refresh in 4 hours, 49 minutes.",
          remainingFraction: 0.98170924,
        },
      ],
      displayName: "Gemini Models",
      description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash",
    },
    {
      buckets: [
        {
          bucketId: "3p-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-11-30T12:19:56Z",
          remainingFraction: 1,
        },
        {
          bucketId: "3p-5h",
          displayName: "Five Hour Limit Remaining",
          window: "5h",
          resetTime: "2026-11-23T17:19:56Z",
          remainingFraction: 1,
        },
      ],
      displayName: "Claude and GPT models",
      description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
    },
  ],
};

describe("normalizeAgyUsage", () => {
  const nowMs = Date.parse("2026-11-23T12:19:56Z");

  it("maps groups into 5h-before-weekly windows and omits unused placeholder resets", () => {
    const result = normalizeAgyUsage(liveSummary, nowMs);
    if (!result.ok) throw new Error("expected ok");
    expect(result.windows).toEqual([
      {
        label: "Gemini · 5h",
        usedPercent: 1.83,
        resetAt: Math.floor(Date.parse("2026-11-23T17:09:44Z") / 1000),
        windowSecs: 18000,
        detail: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash",
      },
      {
        label: "Gemini · weekly",
        usedPercent: 0.46,
        resetAt: Math.floor(Date.parse("2026-11-30T12:09:44Z") / 1000),
        windowSecs: 604800,
        detail: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash",
      },
      {
        label: "Claude & GPT · 5h",
        usedPercent: 0,
        windowSecs: 18000,
        detail: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
      },
      {
        label: "Claude & GPT · weekly",
        usedPercent: 0,
        windowSecs: 604800,
        detail: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
      },
    ]);
  });

  it("treats proto3-omitted remainingFraction with a resetTime as 100% used", () => {
    const result = normalizeAgyUsage({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-5h",
              window: "5h",
              resetTime: "2026-11-23T15:00:00Z",
              description: "You have reached your 5-hour limit.",
            },
          ],
        },
      ],
    }, nowMs);
    expect(result).toEqual({
      ok: true,
      windows: [
        {
          label: "Gemini · 5h",
          usedPercent: 100,
          resetAt: Math.floor(Date.parse("2026-11-23T15:00:00Z") / 1000),
          windowSecs: 18000,
        },
      ],
    });
  });

  it("unwraps a nested response envelope and supports custom durations", () => {
    const result = normalizeAgyUsage({
      response: {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-24h", window: "24h", remainingFraction: 0.75, resetTime: "2026-11-24T00:00:00Z" },
            ],
          },
        ],
      },
    }, nowMs);
    expect(result).toEqual({
      ok: true,
      windows: [
        {
          label: "Gemini · 24h",
          usedPercent: 25,
          resetAt: Math.floor(Date.parse("2026-11-24T00:00:00Z") / 1000),
          windowSecs: 86400,
        },
      ],
    });
  });

  it("returns ok:false when groups or usable buckets are absent", () => {
    expect(normalizeAgyUsage(null).ok).toBe(false);
    expect(normalizeAgyUsage({}).ok).toBe(false);
    expect(normalizeAgyUsage({ groups: [] }).ok).toBe(false);
    expect(normalizeAgyUsage({ groups: [{ displayName: "Gemini", buckets: [{}] }] }).ok).toBe(false);
  });
});

describe("parseKeyringPayload", () => {
  const sampleJson = JSON.stringify({
    token: {
      access_token: "ya29.test-token",
      token_type: "Bearer",
      refresh_token: "1//test-refresh",
      expiry: "2026-11-23T20:50:43.232743+08:00",
      expires_in: 3599,
    },
    auth_method: "consumer",
    id_token_email: "user@example.com",
  });

  it("parses go-keyring-base64 payloads without exposing email", () => {
    const encoded = `go-keyring-base64:${Buffer.from(sampleJson, "utf8").toString("base64")}`;
    const cred = parseKeyringPayload(encoded);
    expect(cred).toEqual({
      accessToken: "ya29.test-token",
      refreshToken: "1//test-refresh",
      expiresAt: Date.parse("2026-11-23T20:50:43.232743+08:00"),
    });
    expect(JSON.stringify(cred)).not.toContain("user@example.com");
  });

  it("parses hex-wrapped go-keyring payloads and plain JSON", () => {
    const encoded = `go-keyring-base64:${Buffer.from(sampleJson, "utf8").toString("base64")}`;
    const hex = Buffer.from(encoded, "utf8").toString("hex");
    expect(parseKeyringPayload(hex)?.accessToken).toBe("ya29.test-token");
    expect(parseKeyringPayload(sampleJson)?.accessToken).toBe("ya29.test-token");
  });

  it("rejects malformed payloads or missing access tokens", () => {
    expect(parseKeyringPayload("not-json")).toBeNull();
    expect(parseKeyringPayload(JSON.stringify({ token: {} }))).toBeNull();
  });
});

describe("agyUserAgentFromVersion", () => {
  it("formats Go-style platform/arch and extracts semver", () => {
    expect(agyUserAgentFromVersion("1.5.15\n", "darwin", "arm64"))
      .toBe("antigravity/cli/1.5.15 darwin/arm64");
    expect(agyUserAgentFromVersion("agy 1.8.2", "linux", "x64"))
      .toBe("antigravity/cli/1.8.2 linux/amd64");
    expect(agyUserAgentFromVersion("dev build", "win32", "x64"))
      .toBe("antigravity/cli/1.5.15 windows/amd64");
  });
});

describe("resolveAgyBinary", () => {
  it("treats an explicit empty or missing ANTIGRAVITY_CLI_PATH as authoritative", () => {
    expect(resolveAgyBinary({ ANTIGRAVITY_CLI_PATH: "" })).toBeNull();
    expect(resolveAgyBinary({ ANTIGRAVITY_CLI_PATH: "/nonexistent/path/to/agy" })).toBeNull();
  });
});

describe("credential freshness and stale fallback", () => {
  it("detects a newer usable credential after a cached auth failure", () => {
    const oldCred = { accessToken: "old", expiresAt: 100_000 };
    const newCred = { accessToken: "new", expiresAt: 500_000 };
    const fp = credentialFingerprint(oldCred);
    expect(hasNewerUsableCredential(fp, oldCred, 50_000)).toBe(false);
    expect(hasNewerUsableCredential(fp, newCred, 50_000)).toBe(true);
    expect(hasNewerUsableCredential(fp, newCred, 450_000)).toBe(false);
  });

  it("persists and reloads last-good windows and applies stale fallback", () => {
    const windows = [{ label: "Gemini · 5h", usedPercent: 12, windowSecs: 18000, detail: "Gemini 4" }];
    persistLastGood({ atMs: 1_700_000_000_000, windows }, lastGoodTestFile);
    const loaded = loadLastGoodFromDisk(lastGoodTestFile);
    expect(loaded).toEqual({ atMs: 1_700_000_000_000, windows });

    const fallback = applyAgyStaleFallback(
      { result: { ok: false, error: "quota endpoint HTTP 503" }, ttl: 300_000 },
      loaded,
      1_700_000_060_000,
    );
    expect(fallback).toEqual({
      result: {
        ok: true,
        windows,
        snapshotAt: 1_700_000_000,
        staleReason: "quota endpoint HTTP 503",
      },
      ttl: 300_000,
    });
  });

  it("backs off progressively when Retry-After is absent", () => {
    expect(calculateRateLimitBackoff(45_000, 3)).toBe(45_000);
    expect(calculateRateLimitBackoff(null, 0)).toBe(15 * 60_000);
    expect(calculateRateLimitBackoff(null, 1)).toBe(30 * 60_000);
    expect(calculateRateLimitBackoff(null, 10)).toBe(4 * 60 * 60_000);
  });
});

describe("fetchAgyUsageWithToken", () => {
  it("recovers from a 401 by refreshing once and retrying", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(liveSummary), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const recover = vi.fn().mockResolvedValue({ token: "fresh-token", credFingerprint: "fp-new" });
    const res = await fetchAgyUsageWithToken("stale-token", true, {
      recoverToken: recover,
      project: "aicode-consumers",
    });

    expect(recover).toHaveBeenCalledWith("stale-token");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.result.ok).toBe(true);
    if (res.result.ok) {
      expect(res.result.windows.map((w) => w.label)).toEqual([
        "Gemini · 5h",
        "Gemini · weekly",
        "Claude & GPT · 5h",
        "Claude & GPT · weekly",
      ]);
    }
  });

  it("honors Retry-After on HTTP 429", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response("rate limited", { status: 429, headers: { "Retry-After": "120" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchAgyUsageWithToken("tok", true, { project: "aicode-consumers" });
    expect(res.result.ok).toBe(false);
    expect(res.ttl).toBe(120_000);
  });
});
