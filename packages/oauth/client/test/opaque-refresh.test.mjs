import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import * as runtime from "../dist/index.js";
import * as utils from "../dist/utils.js";

const {
  OAuthClient,
  OAuthClientOptionsSchema,
  InMemoryStore,
  OAuthRefreshError,
} = runtime;
const { isRefreshTokenExpired } = utils;
const originalFetch = globalThis.fetch;
const jwt = (exp) =>
  `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.fixture`;
const future = () => Math.floor(Date.now() / 1000) + 3600;
const opaqueRefreshToken = "opaque.part-two.part-three.part-four.part-five";
const token = (overrides = {}) => ({
  access_token: jwt(future()),
  token_type: "Bearer",
  expires_in: 3600,
  ...overrides,
});
const json = (body, status = 200) => Response.json(body, { status });

function setup(sessionStore = new InMemoryStore(), options = {}) {
  const client = new OAuthClient({
    ...options,
    clientMetadata: {
      clientId: "fixture-client",
      redirectUri: "https://client.example/callback",
      scopes: ["iracing.auth"],
    },
    stateStore: new InMemoryStore(),
    sessionStore,
  });
  return { client, sessionStore };
}

function deferred() {
  return Promise.withResolvers();
}

function mockFetch(
  handler = () => {
    throw new Error("Unexpected network request");
  },
) {
  globalThis.fetch = handler;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => mockFetch());

test("restoration exchanges an opaque refresh credential once and persists omissions", async () => {
  const backing = new InMemoryStore();
  const writeStarted = deferred();
  const allowWrite = deferred();
  let writes = 0;
  const { client } = setup({
    get: (id) => backing.get(id),
    del: (id) => backing.del(id),
    async set(id, session) {
      writes++;
      writeStarted.resolve();
      await allowWrite.promise;
      backing.set(id, session);
    },
  });
  const stored = token({
    access_token: jwt(1),
    refresh_token: opaqueRefreshToken,
    refresh_token_expires_in: 7200,
    scope: "iracing.auth",
  });
  const issued = token();
  backing.set("session", stored);

  const requestStarted = deferred();
  const response = deferred();
  const refreshTokens = [];
  mockFetch(async (url, options) => {
    assert.equal(String(url), "https://oauth.iracing.com/oauth2/token");
    const body = new URLSearchParams(options.body);
    assert.equal(body.get("grant_type"), "refresh_token");
    refreshTokens.push(body.get("refresh_token"));
    requestStarted.resolve();
    return response.promise;
  });

  let completed = 0;
  const restore = () =>
    client.restoreSessionForId("session").then((session) => {
      completed++;
      assert.deepEqual(backing.get("session"), session);
      return session;
    });

  const callers = Array.from({ length: 4 }, restore);
  await requestStarted.promise;
  assert.deepEqual(refreshTokens, [opaqueRefreshToken]);

  response.resolve(json(issued));
  await writeStarted.promise;
  assert.equal(completed, 0);
  assert.deepEqual(backing.get("session"), stored);

  callers.push(restore());
  allowWrite.resolve();
  const results = await Promise.all(callers);
  for (const session of results) assert.deepEqual(session, issued);
  assert.equal(writes, 1);
  assert.deepEqual(backing.get("session"), issued);
  assert.deepEqual(refreshTokens, [opaqueRefreshToken]);
});

test("rotation uses the new credential and preserves only returned scope and lifetimes", async (t) => {
  const now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { client, sessionStore } = setup(new InMemoryStore(), {
    earlyRefreshWindowMs: 1500,
  });
  sessionStore.set(
    "session",
    token({
      access_token: jwt(1),
      refresh_token: opaqueRefreshToken,
      refresh_token_expires_in: 7200,
      scope: "iracing.auth iracing.profile",
    }),
  );
  const rotated = token({
    access_token: jwt(now / 1000 + 1),
    expires_in: 1,
    refresh_token: "replacement.opaque.token",
    scope: "iracing.auth",
  });
  const final = token({
    refresh_token: "final.opaque.token",
    refresh_token_expires_in: 600,
    expires_in: 1800,
  });
  const exchanges = [
    [opaqueRefreshToken, rotated],
    [rotated.refresh_token, final],
  ];
  mockFetch(async (_url, options) => {
    const [expected, issued] = exchanges.shift();
    assert.equal(
      new URLSearchParams(options.body).get("refresh_token"),
      expected,
    );
    return json(issued);
  });

  assert.deepEqual(await client.restoreSessionForId("session"), rotated);
  assert.deepEqual(sessionStore.get("session"), rotated);
  assert.deepEqual(await client.restoreSessionForId("session"), final);
  assert.deepEqual(sessionStore.get("session"), final);
  assert.equal(exchanges.length, 0);
});

test("a refreshed access-only grant authorizes requests through its actual expiry", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { client, sessionStore } = setup(new InMemoryStore(), {
    earlyRefreshWindowMs: 1500,
  });
  sessionStore.set(
    "session",
    token({
      access_token: jwt(1),
      refresh_token: opaqueRefreshToken,
    }),
  );
  const issued = token({ access_token: jwt(now / 1000 + 1), expires_in: 1 });
  mockFetch(async (_url, options) => {
    assert.equal(
      new URLSearchParams(options.body).get("refresh_token"),
      opaqueRefreshToken,
    );
    return json(issued);
  });
  assert.deepEqual(await client.restoreSessionForId("session"), issued);

  let requests = 0;
  mockFetch(async (url, options) => {
    requests++;
    assert.equal(String(url), "https://members-ng.iracing.com/data/example");
    assert.equal(
      new Headers(options.headers).get("authorization"),
      `Bearer ${issued.access_token}`,
    );
    return json({ ok: true });
  });
  assert.deepEqual(
    await (
      await client.makeProtectedRequest("session", "GET", "/data/example")
    ).json(),
    { ok: true },
  );
  now += 1000;
  assert.deepEqual(await client.restoreSessionForId("session"), issued);

  now++;
  await assert.rejects(
    client.makeProtectedRequest("session", "GET", "/data/example"),
    (error) =>
      error instanceof OAuthRefreshError &&
      error.code === "MISSING_REFRESH_TOKEN",
  );
  assert.equal(requests, 1);
  assert.deepEqual(sessionStore.get("session"), issued);
});

for (const [label, overrides, rejectedEarlier] of [
  ["a blank access token", { access_token: " " }],
  ["a zero access lifetime", { expires_in: 0 }],
  ["a lifetime without a token", { refresh_token_expires_in: 60 }],
  ["an empty replacement", { refresh_token: "" }, true],
  ["a whitespace-only replacement", { refresh_token: "  " }],
  ["a null replacement", { refresh_token: null }, true],
  ["a zero lifetime", { refresh_token: "new", refresh_token_expires_in: 0 }],
  [
    "a negative lifetime",
    { refresh_token: "new", refresh_token_expires_in: -1 },
  ],
  [
    "a nonfinite lifetime",
    { refresh_token: "new", refresh_token_expires_in: Infinity },
    true,
  ],
  [
    "a string lifetime",
    { refresh_token: "new", refresh_token_expires_in: "60" },
    true,
  ],
  ["the consumed credential", { refresh_token: opaqueRefreshToken }],
]) {
  test(`refresh rejects ${label} without storing the response`, async () => {
    const { client, sessionStore } = setup();
    const stored = token({
      access_token: jwt(1),
      refresh_token: opaqueRefreshToken,
    });
    sessionStore.set("session", stored);
    // JSON.stringify maps Infinity to null. Replace the fixture's value with a
    // JSON number that overflows when the response is parsed.
    const body = JSON.stringify(token(overrides)).replace(
      '"refresh_token_expires_in":null',
      '"refresh_token_expires_in":1e309',
    );
    let requests = 0;
    mockFetch(async () => {
      requests++;
      return new Response(body, {
        headers: { "content-type": "application/json" },
      });
    });

    await assert.rejects(
      client.restoreSessionForId("session"),
      (error) =>
        error instanceof Error &&
        !error.message.includes(opaqueRefreshToken) &&
        (rejectedEarlier
          ? error instanceof OAuthRefreshError &&
            error.code === "REFRESH_RESPONSE_INVALID"
          : error instanceof OAuthRefreshError &&
            error.code === "INVALID_REFRESH_GRANT_RESPONSE"),
    );
    assert.equal(requests, 1);
    assert.deepEqual(sessionStore.get("session"), stored);
  });
}

test("restoration waits for the write even if the store exposes its candidate early", async () => {
  const backing = new InMemoryStore();
  const writeStarted = deferred();
  const allowWrite = deferred();
  const candidateRead = deferred();
  const issued = token();
  const { client } = setup({
    get(id) {
      const session = backing.get(id);
      if (session?.access_token === issued.access_token) {
        candidateRead.resolve();
      }
      return session;
    },
    del: (id) => backing.del(id),
    async set(id, session) {
      backing.set(id, session);
      writeStarted.resolve();
      await allowWrite.promise;
    },
  });
  backing.set(
    "session",
    token({ access_token: jwt(1), refresh_token: opaqueRefreshToken }),
  );
  mockFetch(async () => json(issued));

  const first = client.restoreSessionForId("session");
  await writeStarted.promise;
  let completed = false;
  const late = client.restoreSessionForId("session").then((session) => {
    completed = true;
    return session;
  });
  await candidateRead.promise;
  await new Promise(setImmediate);
  assert.equal(completed, false);
  allowWrite.resolve();
  assert.deepEqual(await Promise.all([first, late]), [issued, issued]);
});

test("issuer invalid_grant decides opaque refresh-token validity", async () => {
  const { client, sessionStore } = setup();
  const stored = token({
    access_token: jwt(1),
    refresh_token: opaqueRefreshToken,
  });
  sessionStore.set("session", stored);
  let requests = 0;
  mockFetch(async (_url, options) => {
    requests++;
    assert.equal(
      new URLSearchParams(options.body).get("refresh_token"),
      opaqueRefreshToken,
    );
    return json(
      { error: "invalid_grant", error_description: "Fixture refresh rejected" },
      400,
    );
  });

  await assert.rejects(
    client.restoreSessionForId("session"),
    (error) =>
      error instanceof OAuthRefreshError &&
      error.description === "Fixture refresh rejected",
  );
  assert.equal(requests, 1);
  assert.deepEqual(sessionStore.get("session"), stored);
});

test("an expired session without a refresh credential still fails before network", async () => {
  const { client, sessionStore } = setup();
  const stored = token({ access_token: jwt(1) });
  sessionStore.set("session", stored);

  await assert.rejects(
    client.restoreSessionForId("session"),
    (error) =>
      error instanceof OAuthRefreshError &&
      error.code === "MISSING_REFRESH_TOKEN",
  );
  assert.deepEqual(sessionStore.get("session"), stored);
});

for (const refreshToken of [undefined, "failed-candidate.opaque"]) {
  test(`rejects a visible failed ${refreshToken ? "renewable" : "access-only"} grant on both restoration reads`, async (t) => {
    let now = 2_000_000_000_000;
    t.mock.method(Date, "now", () => now);
    const old = token({
      access_token: jwt(1),
      refresh_token: opaqueRefreshToken,
    });
    const candidate = token({
      access_token: jwt(now / 1000 + 1),
      ...(refreshToken && { refresh_token: refreshToken }),
    });
    const failure = new Error("Fixture write failed after updating memory");
    let visible = old;
    let staleRead;
    let failWrite = true;
    const { client } = setup({
      get() {
        const value = staleRead ?? visible;
        staleRead = undefined;
        return structuredClone(value);
      },
      set(_id, session) {
        visible = session;
        if (failWrite) throw failure;
      },
      del() {},
    });
    let requests = 0;
    const newer = { ...old, refresh_token: "independently-issued.opaque" };
    const issued = token({ refresh_token: "confirmed.opaque" });
    mockFetch(async (_url, options) => {
      const credential = new URLSearchParams(options.body).get("refresh_token");
      requests++;
      assert.equal(
        credential,
        requests === 1 ? old.refresh_token : newer.refresh_token,
      );
      return json(requests === 1 ? candidate : issued);
    });

    await assert.rejects(client.restoreSessionForId("session"), {
      code: "SESSION_WRITE_FAILED",
    });
    assert.deepEqual(visible, candidate);
    await assert.rejects(
      client.restoreSessionForId("session"),
      (error) =>
        error instanceof OAuthRefreshError &&
        error.code === "UNPERSISTED_REFRESH_GRANT",
    );

    // The first read looks eligible for a refresh. The reread sees the failed
    // candidate, which would otherwise be returned while its access is valid.
    staleRead = newer;
    await assert.rejects(
      client.restoreSessionForId("session"),
      (error) =>
        error instanceof OAuthRefreshError &&
        error.code === "UNPERSISTED_REFRESH_GRANT",
    );
    now += 1001;
    staleRead = newer;
    await assert.rejects(
      client.restoreSessionForId("session"),
      (error) =>
        error instanceof OAuthRefreshError &&
        error.code === "UNPERSISTED_REFRESH_GRANT",
    );
    assert.equal(requests, 1);

    failWrite = false;
    visible = newer;
    assert.deepEqual(await client.restoreSessionForId("session"), issued);
    assert.deepEqual(visible, issued);
    assert.equal(requests, 2);
  });
}

test("failed writes reject coalesced callers and retain each consumed session credential", async () => {
  const backing = new InMemoryStore();
  const failure = new Error("Fixture persistence failure");
  const writeStarted = deferred();
  const allowFailure = deferred();
  let failWrite = true;
  const { client } = setup({
    get: (id) => backing.get(id),
    del: (id) => backing.del(id),
    async set(id, session) {
      if (id === "session" && failWrite) {
        writeStarted.resolve();
        await allowFailure.promise;
        throw failure;
      }
      backing.set(id, session);
    },
  });
  const stored = token({
    access_token: jwt(1),
    refresh_token: opaqueRefreshToken,
  });
  backing.set("session", stored);
  backing.set(
    "independent",
    token({ access_token: jwt(1), refresh_token: "independent.opaque" }),
  );
  const independent = token({ refresh_token: "independent.rotated.opaque" });
  const rotated = token({ refresh_token: "replacement.opaque.token.two" });
  const newer = "independently.issued.opaque";
  const newest = "another.independently.issued.opaque";
  const exchanges = new Map([
    [opaqueRefreshToken, token({ refresh_token: "replacement.opaque.token" })],
    ["independent.opaque", independent],
    [newer, token({ refresh_token: "second.failed.opaque" })],
    [newest, rotated],
  ]);
  const requests = [];
  mockFetch(async (_url, options) => {
    const credential = new URLSearchParams(options.body).get("refresh_token");
    requests.push(credential);
    assert.ok(exchanges.has(credential), "unexpected or repeated credential");
    const issued = exchanges.get(credential);
    exchanges.delete(credential);
    return json(issued);
  });

  const results = Promise.allSettled(
    Array.from({ length: 4 }, () => client.restoreSessionForId("session")),
  );
  await writeStarted.promise;
  assert.deepEqual(
    await client.restoreSessionForId("independent"),
    independent,
  );
  assert.deepEqual(backing.get("session"), stored);
  allowFailure.resolve();
  const outcomes = await results;
  for (const result of outcomes) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, outcomes[0].reason);
    assert.ok(result.reason instanceof OAuthRefreshError);
    assert.equal(result.reason.code, "SESSION_WRITE_FAILED");
    assert.equal(result.reason.cause, undefined);
  }
  assert.deepEqual(backing.get("session"), stored);

  failWrite = false;
  await assert.rejects(client.restoreSessionForId("session"), {
    code: "REFRESH_TOKEN_CONSUMED",
  });
  assert.deepEqual(requests, [opaqueRefreshToken, "independent.opaque"]);
  failWrite = true;
  backing.set("session", { ...stored, refresh_token: newer });
  await assert.rejects(client.restoreSessionForId("session"), {
    code: "SESSION_WRITE_FAILED",
  });
  for (const consumed of [opaqueRefreshToken, newer]) {
    backing.set("session", { ...stored, refresh_token: consumed });
    await assert.rejects(client.restoreSessionForId("session"), {
      code: "REFRESH_TOKEN_CONSUMED",
    });
  }
  assert.deepEqual(requests, [opaqueRefreshToken, "independent.opaque", newer]);

  failWrite = false;
  backing.set("session", { ...stored, refresh_token: newest });
  assert.deepEqual(await client.restoreSessionForId("session"), rotated);
  assert.deepEqual(backing.get("session"), rotated);
  assert.deepEqual(requests, [
    opaqueRefreshToken,
    "independent.opaque",
    newer,
    newest,
  ]);
});

test("JWT refresh-token convenience helper remains JWT-only", () => {
  assert.equal(isRefreshTokenExpired(jwt(1)), true);
  assert.throws(() => isRefreshTokenExpired(opaqueRefreshToken));
});

test("early refresh policy preserves exact expiry by default and honors millisecond boundaries", async (t) => {
  const now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  for (const [options, remaining, refresh] of [
    [{}, 1, false],
    [{}, 0, false],
    [{}, -1, true],
    [{ earlyRefreshWindowMs: 0 }, 0, false],
    [{ earlyRefreshWindowMs: 1500 }, 2000, false],
    [{ earlyRefreshWindowMs: 1500 }, 1000, true],
    [{ earlyRefreshWindowMs: 1500 }, 1500, true],
    [{ earlyRefreshWindowMs: 1500 }, 1501, false],
    [{ earlyRefreshWindowMs: 1500 }, -1000, true],
  ]) {
    const { client, sessionStore } = setup(new InMemoryStore(), options);
    const stored = token({
      access_token: jwt((now + remaining) / 1000),
      refresh_token: opaqueRefreshToken,
    });
    const issued = token({ refresh_token: "rotated.opaque" });
    sessionStore.set("session", stored);
    let requests = 0;
    mockFetch(async () => {
      requests++;
      return json(issued);
    });
    assert.deepEqual(
      await client.restoreSessionForId("session"),
      refresh ? issued : stored,
    );
    assert.equal(requests, refresh ? 1 : 0);
    assert.deepEqual(sessionStore.get("session"), refresh ? issued : stored);
  }
});

test("early refresh rejects invalid configuration", () => {
  for (const value of [-1, NaN, Infinity, -Infinity, "1000", null]) {
    assert.throws(
      () => setup(new InMemoryStore(), { earlyRefreshWindowMs: value }),
      (error) =>
        error.issues.some((issue) => issue.path[0] === "earlyRefreshWindowMs"),
    );
  }
});

test("options schema validates all composition inputs before any dependency is used", () => {
  let calls = 0;
  const store = {
    get() {
      calls++;
    },
    set() {
      calls++;
    },
    del() {
      calls++;
    },
  };
  const factory = () => {
    calls++;
  };
  const options = {
    clientMetadata: {
      clientId: "fixture-client",
      redirectUri: "https://client.example/callback",
      scopes: ["iracing.auth"],
    },
    stateStore: store,
    sessionStore: store,
    createOAuthApi: factory,
  };
  const parsed = OAuthClientOptionsSchema.parse(options);
  assert.equal(parsed.earlyRefreshWindowMs, 0);
  assert.equal(
    parsed.clientMetadata.tokenUrl,
    "https://oauth.iracing.com/oauth2/token",
  );
  assert.equal(parsed.stateStore, store);
  assert.equal(parsed.sessionStore, store);
  assert.equal(parsed.createOAuthApi, factory);
  for (const [field, value] of [
    ["clientMetadata", {}],
    ["stateStore", null],
    ["sessionStore", { get() {}, set() {} }],
    ["createOAuthApi", {}],
    ["earlyRefreshWindowMs", -1],
  ]) {
    assert.throws(
      () => new OAuthClient({ ...options, [field]: value }),
      (error) => error.issues.some((issue) => issue.path[0] === field),
    );
  }
  const invalid = OAuthClientOptionsSchema.safeParse({
    ...options,
    clientMetadata: {},
    earlyRefreshWindowMs: -1,
  });
  assert.equal(invalid.success, false);
  assert.ok(
    invalid.error.issues.some((issue) => issue.path[0] === "clientMetadata"),
  );
  assert.ok(
    invalid.error.issues.some(
      (issue) => issue.path[0] === "earlyRefreshWindowMs",
    ),
  );
  assert.equal(calls, 0);
});

test("shared access-token expiry helper supports millisecond windows without changing JWT refresh helpers", (t) => {
  const now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  assert.equal(utils.isAccessTokenExpired(jwt(now / 1000)), false);
  assert.equal(
    utils.isAccessTokenExpired(jwt((now + 1500) / 1000), 1500),
    true,
  );
  assert.equal(
    utils.isAccessTokenExpired(jwt((now + 1501) / 1000), 1500),
    false,
  );
  assert.equal(utils.isAccessTokenValid(jwt(now / 1000)), true);
  assert.equal(utils.isRefreshTokenExpired(jwt(now / 1000)), false);
  for (const value of [-1, NaN, Infinity, "1000", null]) {
    assert.throws(
      () => utils.isAccessTokenExpired(jwt(now / 1000), value),
      RangeError,
    );
  }
});

test("early refresh shares rotated credentials through persistence and rechecks delayed readers", async (t) => {
  const now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const backing = new InMemoryStore();
  const writeStarted = deferred();
  const allowWrite = deferred();
  const delayedRead = deferred();
  const allowRead = deferred();
  let reads = 0;
  let writes = 0;
  const stored = token({
    access_token: jwt((now + 1000) / 1000),
    refresh_token: opaqueRefreshToken,
  });
  backing.set("session", stored);
  const { client } = setup(
    {
      async get(id) {
        const session = backing.get(id);
        if (++reads === 1) {
          delayedRead.resolve();
          await allowRead.promise;
        }
        return session;
      },
      del: (id) => backing.del(id),
      async set(id, session) {
        writes++;
        writeStarted.resolve();
        await allowWrite.promise;
        backing.set(id, session);
      },
    },
    { earlyRefreshWindowMs: 1500 },
  );
  const issued = token({ refresh_token: "rotated.opaque" });
  let requests = 0;
  mockFetch(async (_url, options) => {
    requests++;
    assert.equal(
      new URLSearchParams(options.body).get("refresh_token"),
      opaqueRefreshToken,
    );
    return json(issued);
  });
  const delayed = client.restoreSessionForId("session");
  await delayedRead.promise;
  const callers = Array.from({ length: 4 }, () =>
    client.restoreSessionForId("session"),
  );
  await writeStarted.promise;
  assert.deepEqual(backing.get("session"), stored);
  allowWrite.resolve();
  for (const result of await Promise.all(callers))
    assert.deepEqual(result, issued);
  allowRead.resolve();
  assert.deepEqual(await delayed, issued);
  assert.equal(requests, 1);
  assert.equal(writes, 1);
});
