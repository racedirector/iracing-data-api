const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const jwt = (exp) =>
  `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.fixture`;

async function fixture(t, token) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-local-auth-"));
  await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "credentials.json");
  if (token !== undefined) {
    await fs.writeFile(
      file,
      typeof token === "string" ? token : JSON.stringify(token),
      { mode: 0o600 },
    );
  }
  return file;
}

function metadata(file) {
  return {
    filePath: file,
    sessionKey: "fixture-owner",
    clientId: "fixture-client",
    scopes: [],
  };
}

test("local file provider refreshes once and observes external credential replacement per invocation", async (t) => {
  const { createLocalFileTokenProvider } =
    await import("../dist/local-access-token.js");
  const file = await fixture(t, {
    access_token: jwt(1),
    refresh_token: "original-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  });
  const issued = {
    access_token: jwt(Math.floor(Date.now() / 1000) + 3600),
    refresh_token: "rotated-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let refreshes = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.hostname, "oauth.iracing.com");
    refreshes++;
    const body = new URLSearchParams(init.body);
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "original-refresh");
    assert.equal(body.get("client_id"), "fixture-client");
    return Response.json(issued);
  };

  const token = createLocalFileTokenProvider(metadata(file));
  const concurrent = await Promise.all([token(), token(), token()]);
  assert.deepEqual(concurrent, [
    issued.access_token,
    issued.access_token,
    issued.access_token,
  ]);
  assert.equal(refreshes, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), issued);

  // A long-running connection must observe a subsequent external login.
  const replacement = {
    ...issued,
    access_token: jwt(Math.floor(Date.now() / 1000) + 7200),
    refresh_token: "replacement-refresh",
  };
  await fs.writeFile(file, JSON.stringify(replacement), { mode: 0o600 });
  globalThis.fetch = async () => {
    assert.fail("No network request is needed for a valid replacement session");
  };
  assert.equal(await token(), replacement.access_token);
  assert.equal(refreshes, 1);
});

test("local restoration failures are classified without exposing raw details to tools", async (t) => {
  const { createLocalFileTokenProvider } =
    await import("../dist/local-access-token.js");
  const { createFetchQueries } = await import("../dist/index.js");
  const { errorEnvelope, createRequestContext } =
    await import("@iracing-data/mcp");
  const file = await fixture(t);
  const diagnostics = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    diagnostics.push(String(chunk));
    return true;
  });
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () =>
    assert.fail("No network request is allowed without a usable session");

  const token = createLocalFileTokenProvider(metadata(file));
  const envelope = (error) =>
    errorEnvelope(error.failure ?? error, createRequestContext()).error;
  const query = () =>
    createFetchQueries(token).recentRaceQueries.getRecent({
      custId: 42,
      signal: new AbortController().signal,
    });

  await assert.rejects(token(), (error) => {
    assert.match(error.message, /No OAuth session found/);
    assert.ok(error.message.includes(file));
    assert.equal(envelope(error).code, "AUTHORIZATION_REQUIRED");
    assert.equal(envelope(error).reason, "missing_session");
    assert.ok(!envelope(error).message.includes(file));
    return true;
  });
  await assert.rejects(query(), (error) => {
    const failure = envelope(error);
    return (
      failure.code === "AUTHORIZATION_REQUIRED" &&
      failure.reason === "missing_session"
    );
  });

  await fs.writeFile(file, "not JSON", { mode: 0o600 });
  await assert.rejects(token(), (error) => {
    assert.match(error.message, /restoration failed/);
    assert.ok(error.message.includes(file));
    assert.ok(error.cause instanceof Error);
    assert.equal(envelope(error).code, "AUTHORIZATION_REQUIRED");
    assert.equal(envelope(error).reason, "invalid_session");
    return true;
  });
  await assert.rejects(query(), (error) => {
    const failure = envelope(error);
    return (
      failure.code === "AUTHORIZATION_REQUIRED" &&
      failure.reason === "invalid_session"
    );
  });

  const expired = jwt(1);
  await fs.writeFile(
    file,
    JSON.stringify({
      access_token: expired,
      token_type: "Bearer",
      expires_in: 3600,
    }),
    { mode: 0o600 },
  );
  await assert.rejects(token(), (error) => {
    assert.match(error.message, /Missing refresh token/);
    assert.ok(error.cause instanceof Error);
    assert.equal(envelope(error).code, "TOKEN_REFRESH_FAILED");
    return true;
  });
  await assert.rejects(query(), (error) => {
    return envelope(error).code === "TOKEN_REFRESH_FAILED";
  });

  // A corrected external login is observed by the same long-lived provider.
  const access = jwt(Math.floor(Date.now() / 1000) + 3600);
  await fs.writeFile(
    file,
    JSON.stringify({
      access_token: access,
      token_type: "Bearer",
      expires_in: 3600,
    }),
    { mode: 0o600 },
  );
  assert.equal(await token(), access);

  const text = diagnostics.join("");
  assert.ok(text.includes(file));
  assert.ok(text.includes("pnpm iracing-data auth login"));
  assert.ok(!text.includes(expired));
  assert.ok(!text.includes(access));
});

test("local provider preserves consumed-refresh guards and reports uncertain rotation", async (t) => {
  const { createLocalFileTokenProvider } =
    await import("../dist/local-access-token.js");
  const { errorEnvelope, createRequestContext } =
    await import("@iracing-data/mcp");
  const { OAuthTokenDocumentError, OAuthTokenDocumentSessionStore } =
    await import("@iracing-data/oauth-client");
  const file = await fixture(t, {
    access_token: jwt(1),
    refresh_token: "original-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  });
  const issued = {
    access_token: jwt(Math.floor(Date.now() / 1000) + 3600),
    refresh_token: "rotated-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let refreshes = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.hostname, "oauth.iracing.com");
    refreshes++;
    const body = new URLSearchParams(init.body);
    assert.equal(body.get("refresh_token"), "original-refresh");
    return Response.json(issued);
  };

  const originalSet = OAuthTokenDocumentSessionStore.prototype.set;
  let failWrites = true;
  t.mock.method(
    OAuthTokenDocumentSessionStore.prototype,
    "set",
    async function (key, value) {
      if (failWrites) {
        throw new OAuthTokenDocumentError(
          "io_error",
          "Fixture persistence failure",
        );
      }
      return originalSet.call(this, key, value);
    },
  );
  const diagnostics = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    diagnostics.push(String(chunk));
    return true;
  });
  const token = createLocalFileTokenProvider(metadata(file));
  const envelope = (error) =>
    errorEnvelope(error.failure ?? error, createRequestContext()).error;

  await assert.rejects(token(), (error) => {
    const failure = envelope(error);
    assert.equal(failure.code, "TOKEN_REFRESH_FAILED");
    assert.equal(failure.reason, "rotation_uncertain");
    assert.match(error.message, /SESSION_WRITE_FAILED/);
    assert.ok(error.cause instanceof OAuthTokenDocumentError);
    return true;
  });
  assert.equal(refreshes, 1);

  failWrites = false;
  await assert.rejects(token(), (error) => {
    const failure = envelope(error);
    assert.equal(failure.code, "TOKEN_REFRESH_FAILED");
    assert.equal(failure.reason, "rotation_uncertain");
    assert.match(error.message, /REFRESH_TOKEN_CONSUMED/);
    return true;
  });
  assert.equal(refreshes, 1);

  const replacement = {
    access_token: jwt(Math.floor(Date.now() / 1000) + 7200),
    refresh_token: "replacement-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  };
  await fs.writeFile(file, JSON.stringify(replacement), { mode: 0o600 });
  globalThis.fetch = async () => {
    assert.fail("No network request is needed for a valid replacement session");
  };
  assert.equal(await token(), replacement.access_token);
  assert.ok(!diagnostics.join("").includes("original-refresh"));
});

test("local diagnostics stay single-line and omit untrusted OAuth descriptions", async (t) => {
  const { createLocalFileTokenProvider } =
    await import("../dist/local-access-token.js");
  const { errorEnvelope, createRequestContext } =
    await import("@iracing-data/mcp");
  const file = await fixture(t);
  const diagnostics = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    diagnostics.push(String(chunk));
    return true;
  });
  const envelope = (error) =>
    errorEnvelope(error.failure ?? error, createRequestContext()).error;

  const wrappedPath = path.join(path.dirname(file), "line\nbreak.json");
  await assert.rejects(
    createLocalFileTokenProvider(metadata(wrappedPath))(),
    (error) => envelope(error).code === "AUTHORIZATION_REQUIRED",
  );
  const lines = diagnostics.join("").split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /line break\.json/);

  diagnostics.length = 0;
  await fs.writeFile(
    file,
    JSON.stringify({
      access_token: jwt(1),
      refresh_token: "synthetic-refresh-secret",
      token_type: "Bearer",
      expires_in: 3600,
    }),
    { mode: 0o600 },
  );
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () =>
    Response.json(
      {
        error: "invalid_grant",
        error_description: "UPSTREAM_SECRET_VALUE",
      },
      { status: 400 },
    );
  await assert.rejects(
    createLocalFileTokenProvider(metadata(file))(),
    (error) => envelope(error).code === "TOKEN_REFRESH_FAILED",
  );
  const text = diagnostics.join("");
  assert.ok(!text.includes("UPSTREAM_SECRET_VALUE"));
  assert.ok(!text.includes("synthetic-refresh-secret"));
});
