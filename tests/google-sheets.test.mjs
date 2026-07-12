import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSpreadsheetId,
  getAccessToken,
  appendJobRow,
  jobLinkExists,
  testConnection,
} from "../integrations/google-sheets.js";

test("extractSpreadsheetId parses a standard edit URL", () => {
  const url = "https://docs.google.com/spreadsheets/d/1AbC-XyZ_123/edit#gid=0";
  assert.equal(extractSpreadsheetId(url), "1AbC-XyZ_123");
});

test("extractSpreadsheetId parses a URL with no trailing segment", () => {
  assert.equal(extractSpreadsheetId("https://docs.google.com/spreadsheets/d/1AbC-XyZ_123"), "1AbC-XyZ_123");
});

test("extractSpreadsheetId accepts a bare spreadsheet ID", () => {
  assert.equal(extractSpreadsheetId("1AbC-XyZ_123"), "1AbC-XyZ_123");
});

test("extractSpreadsheetId returns null for empty/invalid input", () => {
  assert.equal(extractSpreadsheetId(""), null);
  assert.equal(extractSpreadsheetId(null), null);
  assert.equal(extractSpreadsheetId("not a url or id!"), null);
});

const REDIRECT_BASE = "https://fakeextensionid.chromiumapp.org/";

// In-memory fake of chrome.storage.session, good enough for the token-cache tests.
function fakeSessionStorage() {
  const store = new Map();
  return {
    get: async (key) => ({ [key]: store.get(key) }),
    set: async (obj) => {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
  };
}

// Stubs chrome.identity for launchWebAuthFlow-based auth (NOT getAuthToken,
// which is unsupported on Edge — see integrations/google-sheets.js's header
// comment). By default the non-interactive attempt succeeds immediately.
// Returns the launchWebAuthFlow call count so callers can assert caching behavior.
function stubIdentity({ accessToken = "fake-token", failNonInteractive = false, fragment, expiresIn } = {}) {
  const calls = { count: 0 };
  global.chrome = {
    identity: {
      getRedirectURL: () => REDIRECT_BASE,
      launchWebAuthFlow: (opts, callback) => {
        calls.count += 1;
        if (!opts.interactive && failNonInteractive) {
          global.chrome.runtime.lastError = { message: "Interactive sign-in required." };
          callback(undefined);
          return;
        }
        global.chrome.runtime.lastError = null;
        const frag =
          fragment ?? `access_token=${accessToken}&token_type=Bearer&expires_in=${expiresIn ?? 3600}`;
        callback(`${REDIRECT_BASE}#${frag}`);
      },
    },
    runtime: { lastError: null },
    storage: { session: fakeSessionStorage() },
  };
  return calls;
}

test("getAccessToken parses the token from the redirect URL fragment", async () => {
  stubIdentity({ accessToken: "abc123" });
  const token = await getAccessToken("client-id");
  assert.equal(token, "abc123");
});

test("getAccessToken falls back to an interactive prompt when the silent attempt fails", async () => {
  stubIdentity({ accessToken: "abc123", failNonInteractive: true });
  const token = await getAccessToken("client-id");
  assert.equal(token, "abc123");
});

test("getAccessToken rejects when the redirect contains an error", async () => {
  stubIdentity({ fragment: "error=access_denied" });
  await assert.rejects(() => getAccessToken("client-id"), /denied or failed: access_denied/);
});

test("getAccessToken rejects when no client ID is configured", async () => {
  stubIdentity();
  await assert.rejects(() => getAccessToken(""), /No Google OAuth Client ID configured/);
});

test("getAccessToken reuses a cached token instead of re-running the auth flow", async () => {
  const calls = stubIdentity({ accessToken: "abc123" });
  const first = await getAccessToken("client-id");
  const second = await getAccessToken("client-id");
  assert.equal(first, "abc123");
  assert.equal(second, "abc123");
  assert.equal(calls.count, 1, "launchWebAuthFlow should only run once, not once per call");
});

test("getAccessToken re-runs the auth flow once the cached token has expired", async () => {
  const calls = stubIdentity({ accessToken: "abc123", expiresIn: 1 }); // expires almost immediately
  await getAccessToken("client-id");
  // Directly age the cache past the expiry buffer instead of sleeping in a test.
  const { googleSheetsAccessToken } = await global.chrome.storage.session.get("googleSheetsAccessToken");
  await global.chrome.storage.session.set({
    googleSheetsAccessToken: { ...googleSheetsAccessToken, expiresAt: Date.now() - 1 },
  });
  await getAccessToken("client-id");
  assert.equal(calls.count, 2, "an expired cached token should trigger a fresh auth flow");
});

test("appendJobRow posts to the :append endpoint with USER_ENTERED and the right row", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async (url, init) => {
    assert.match(url, /^https:\/\/sheets\.googleapis\.com\/v4\/spreadsheets\/SHEET_ID\/values\//);
    assert.match(url, /:append\?valueInputOption=USER_ENTERED$/);
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer fake-token");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.values, [
      ["Acme Corp", "Senior Engineer", "Job description text", "2026-07-10", "Applied", "https://example.com/job/123"],
    ]);
    return { ok: true, json: async () => ({}) };
  });

  await appendJobRow("client-id", "SHEET_ID", "Applications", {
    company: "Acme Corp",
    role: "Senior Engineer",
    jd: "Job description text",
    appliedDate: "2026-07-10",
    status: "Applied",
    link: "https://example.com/job/123",
  });
});

test("appendJobRow quotes tab names containing spaces in the range", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async (url) => {
    const decoded = decodeURIComponent(url);
    assert.ok(decoded.includes("'My Applications'!A:F"), decoded);
    return { ok: true, json: async () => ({}) };
  });

  await appendJobRow("client-id", "SHEET_ID", "My Applications", { company: "C", role: "R", jd: "J", link: "L" });
});

test("appendJobRow surfaces the Sheets API error message on failure", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async () => ({
    ok: false,
    status: 400,
    statusText: "Bad Request",
    json: async () => ({ error: { message: "Unable to parse range: BadTab!A:F" } }),
  }));

  await assert.rejects(
    () => appendJobRow("client-id", "SHEET_ID", "BadTab", { company: "C", role: "R", jd: "J", link: "L" }),
    /Unable to parse range: BadTab!A:F/
  );
});

test("appendJobRow rejects with a clear error when sign-in is cancelled", async () => {
  global.chrome = {
    identity: {
      getRedirectURL: () => REDIRECT_BASE,
      launchWebAuthFlow: (opts, callback) => {
        global.chrome.runtime.lastError = { message: "The user did not approve access." };
        callback(undefined);
      },
    },
    runtime: { lastError: null },
    storage: { session: fakeSessionStorage() },
  };

  await assert.rejects(
    () => appendJobRow("client-id", "SHEET_ID", "Applications", { company: "C", role: "R", jd: "J", link: "L" }),
    /did not approve access/
  );
});

test("testConnection issues a GET request against the tab, not a write", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(init.method, "GET");
    assert.doesNotMatch(url, /:append/);
    return { ok: true, json: async () => ({}) };
  });

  await testConnection("client-id", "SHEET_ID", "Applications");
});

test("jobLinkExists returns true when the link is present in column F", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(init.method, "GET");
    const decoded = decodeURIComponent(url);
    assert.ok(decoded.includes("Applications!F:F"), decoded);
    return {
      ok: true,
      json: async () => ({
        values: [["Job Link"], ["https://example.com/job/1"], ["https://example.com/job/2"]],
      }),
    };
  });

  const exists = await jobLinkExists("client-id", "SHEET_ID", "Applications", "https://example.com/job/2");
  assert.equal(exists, true);
});

test("jobLinkExists returns false when the link isn't present", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async () => ({
    ok: true,
    json: async () => ({ values: [["Job Link"], ["https://example.com/job/1"]] }),
  }));

  const exists = await jobLinkExists("client-id", "SHEET_ID", "Applications", "https://example.com/job/9");
  assert.equal(exists, false);
});

test("jobLinkExists returns false without making a request when the link is empty", async (t) => {
  const fetchMock = t.mock.method(global, "fetch", async () => {
    throw new Error("should not be called");
  });
  const exists = await jobLinkExists("client-id", "SHEET_ID", "Applications", "");
  assert.equal(exists, false);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("jobLinkExists handles an empty sheet (no values yet)", async (t) => {
  stubIdentity();
  t.mock.method(global, "fetch", async () => ({ ok: true, json: async () => ({}) }));

  const exists = await jobLinkExists("client-id", "SHEET_ID", "Applications", "https://example.com/job/1");
  assert.equal(exists, false);
});
