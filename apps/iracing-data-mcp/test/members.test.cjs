const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const test = require("node:test");

const first = 91000001;
const second = 91000002;
const missing = 91000003;
const signedLink = "https://signed.example.test/member?signature=fixture";
const license = {
  category_id: 31,
  category_name: "Fixture A",
  license_level: 8,
  safety_rating: 3.21,
};
const row = (cust_id, licenses) => ({
  cust_id,
  display_name: "Fixture Driver",
  helmet: { pattern: 7 },
  licenses,
});
const batch = (
  members,
  cust_ids = members.map((member) => member.cust_id),
) => ({
  success: true,
  cust_ids,
  members,
});

const unexpected = () => assert.fail("Unrelated capability selected");

const names = async ({ client }) =>
  (await client.listTools()).tools.map(({ name }) => name);

async function connect(t, fetchApi) {
  const { createIracingMcpServer } = await import("@iracing-data/mcp");
  const { Client } = await import("@modelcontextprotocol/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/server");
  const services = {
    getRecentRaceQueries: unexpected,
    getRaceSearchQueries: unexpected,
  };
  let selections = 0;
  if (fetchApi) {
    const { Configuration } = await import("@iracing-data/api-client-fetch");
    const { createMemberQueries } = await import("../dist/index.js");
    const queries = createMemberQueries(
      new Configuration({ accessToken: "fixture-token", fetchApi }),
    );
    services.getMemberQueries = () => {
      selections += 1;
      return queries;
    };
  }
  const server = createIracingMcpServer({
    serverInfo: { name: "member-fixture", version: "1" },
    services,
  });
  const client = new Client({ name: "member-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(left);
  await client.connect(right);

  return {
    client,
    selections: () => selections,
    call: (args, options) =>
      client.callTool({ name: "get_members", arguments: args }, options),
  };
}

async function fixture(t) {
  const requests = [];
  const state = {
    apiStatus: 200,
    linked: () => Response.json(state.body),
  };
  const wire = await connect(t, async (url, init) => {
    const target = new URL(url);
    requests.push({ target, init });
    if (target.href === signedLink) {
      return state.linked(init);
    }
    assert.equal(target.pathname, "/data/member/get");
    if (state.apiStatus !== 200) {
      return new Response("private provider failure", {
        status: state.apiStatus,
        headers: { "retry-after": "19" },
      });
    }
    return Response.json({
      link: signedLink,
      expires: new Date(Date.now() + 120000).toISOString(),
    });
  });

  return { ...wire, requests, state };
}

function errorCode(result) {
  assert.equal(result.isError, true);
  assert.doesNotMatch(
    JSON.stringify(result),
    /fixture-token|signature=|private provider failure/,
  );
  return result.structuredContent.error.code;
}

function resultRows(result) {
  assert.notEqual(result.isError, true);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /helmet|cpi|fixture-token|signature=/,
  );
  return result.structuredContent.results;
}

test("get_members is advertised only with an explicit capability", async (t) => {
  const absent = await connect(t);
  const present = await fixture(t);
  assert.deepEqual(await names(absent), [
    "get_recent_races",
    "search_race_results",
  ]);
  assert.deepEqual(await names(present), [
    "get_recent_races",
    "search_race_results",
    "get_members",
  ]);
  assert.equal(present.selections(), 0);
  assert.equal(present.requests.length, 0);
});

test("get_members projects names and licenses, preserves order and performs one credentialless signed hop", async (t) => {
  const { call, requests, state } = await fixture(t);
  state.body = batch([
    row(second, [{ ...license, cpi: 42.6 }]),
    row(first, [{ ...license, irating: 1532, cpi: 42.6 }]),
  ]);
  const confirmedFirst = {
    status: "confirmed",
    cust_id: first,
    display_name: "Fixture Driver",
    licenses: [{ ...license, irating: 1532 }],
  };
  assert.deepEqual(
    resultRows(
      await call({
        cust_ids: [first, missing, second, first],
        include_licenses: true,
      }),
    ),
    [
      confirmedFirst,
      { status: "unconfirmed", cust_id: missing },
      {
        status: "confirmed",
        cust_id: second,
        display_name: "Fixture Driver",
        licenses: [license],
      },
      confirmedFirst,
    ],
  );
  assert.equal(requests.length, 2);
  const [api, linked] = requests;
  assert.equal(
    api.target.searchParams.get("cust_ids"),
    [first, missing, second].join(","),
  );
  assert.equal(api.target.searchParams.get("include_licenses"), "true");
  assert.equal(
    new Headers(api.init.headers).get("authorization"),
    "Bearer fixture-token",
  );
  assert.equal(linked.target.href, signedLink);
  assert.equal(linked.init.redirect, "error");
  assert.deepEqual([...new Headers(linked.init.headers)], []);

  state.body = batch([]);
  assert.deepEqual(
    resultRows(await call({ cust_ids: [first, second, first] })),
    [
      { status: "unconfirmed", cust_id: first },
      { status: "unconfirmed", cust_id: second },
      { status: "unconfirmed", cust_id: first },
    ],
  );
  assert.equal(requests.length, 4);

  for (const flag of [undefined, false, true]) {
    state.body = batch([row(first, flag === false ? [license] : undefined)]);
    const args =
      flag === undefined
        ? { cust_ids: [first] }
        : { cust_ids: [first], include_licenses: flag };
    assert.deepEqual(resultRows(await call(args)), [
      {
        status: "confirmed",
        cust_id: first,
        display_name: "Fixture Driver",
      },
    ]);
    assert.equal(
      requests.at(-2).target.searchParams.get("include_licenses"),
      flag === undefined ? null : String(flag),
    );
  }
});

test("get_members preserves supplied display names and accepts missing names", async (t) => {
  const { call, state } = await fixture(t);
  const displayName = "Élodie O’Connor";
  state.body = batch([
    { ...row(first), display_name: displayName },
    { cust_id: second },
  ]);
  assert.deepEqual(
    resultRows(await call({ cust_ids: [first, second, missing, first] })),
    [
      { status: "confirmed", cust_id: first, display_name: displayName },
      { status: "confirmed", cust_id: second },
      { status: "unconfirmed", cust_id: missing },
      { status: "confirmed", cust_id: first, display_name: displayName },
    ],
  );
});

test("get_members rejects invalid input before effects and keeps the shared output budget", async (t) => {
  const { call, state, requests, selections } = await fixture(t);
  for (const args of [
    {},
    { cust_ids: [] },
    { cust_ids: Array(41).fill(first) },
    ...[0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((id) => ({
      cust_ids: [id],
    })),
    { cust_ids: [first], include_licenses: null },
    { cust_ids: [first], token: "fixture-token" },
  ]) {
    assert.equal(errorCode(await call(args)), "INVALID_INPUT");
  }
  assert.equal(selections(), 0);
  assert.equal(requests.length, 0);

  const ids = Array.from({ length: 40 }, (_, index) => first + index);
  const licenses = Array.from({ length: 5 }, (_, index) => ({
    ...license,
    category_id: license.category_id + index,
    irating: 1532,
  }));
  state.body = batch(ids.map((id) => row(id, licenses)));
  const args = { cust_ids: ids, include_licenses: true };
  assert.deepEqual(
    resultRows(await call(args)).map(({ cust_id }) => cust_id),
    ids,
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0].target.searchParams.get("cust_ids"), ids.join(","));

  state.body = batch(
    ids.map((id) => row(id, [{ ...license, category_name: "A".repeat(1000) }])),
  );
  assert.equal(errorCode(await call(args)), "RESPONSE_LIMIT_EXCEEDED");
  assert.equal(requests.length, 4);

  state.body = batch(
    ids.map((id) => ({ ...row(id), display_name: "É".repeat(1000) })),
  );
  assert.equal(
    errorCode(await call({ cust_ids: ids })),
    "RESPONSE_LIMIT_EXCEEDED",
  );
  assert.equal(requests.length, 6);
});

test("get_members fails safely for malformed or contradictory rows and upstream errors", async (t) => {
  const { call, state, requests } = await fixture(t);
  const args = { cust_ids: [first], include_licenses: true };
  for (const body of [
    null,
    { ...batch([]), success: false },
    { ...batch([]), members: null },
    batch([{ cust_id: String(first) }], [first]),
    batch([row(second)], [first]),
    batch([row(first), row(first)], [first]),
    batch([row(first, null)]),
    batch([{ ...row(first), display_name: 42 }]),
    batch([{ ...row(first), display_name: null }]),
    batch([row(first, [{ ...license, safety_rating: "3.21" }])]),
  ]) {
    state.body = body;
    assert.equal(errorCode(await call(args)), "DATA_RESOLUTION_FAILED");
  }

  for (const [status, code] of [
    [403, "UPSTREAM_UNAUTHORIZED"],
    [429, "RATE_LIMITED"],
    [503, "UPSTREAM_UNAVAILABLE"],
  ]) {
    state.apiStatus = status;
    const before = requests.length;
    const result = await call(args);
    assert.equal(errorCode(result), code);
    assert.equal(requests.length, before + 1);
    if (status === 429) {
      assert.equal(result.structuredContent.error.retry_after_seconds, 19);
    }
  }

  state.apiStatus = 200;
  state.linked = () =>
    new Response("private provider failure", { status: 403 });
  const before = requests.length;
  const result = await call(args);
  assert.equal(errorCode(result), "DATA_RESOLUTION_FAILED");
  assert.equal(result.structuredContent.error.reason, "link_rejected");
  assert.equal(requests.length, before + 2);
});

test(
  "get_members propagates MCP cancellation to in-flight signed fetch",
  { timeout: 5000 },
  async (t) => {
    const { call, state, requests } = await fixture(t);
    const entered = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const controller = new AbortController();
    state.linked = ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted.resolve();
            reject(signal.reason);
          },
          { once: true },
        );
        entered.resolve();
      });
    const pending = assert.rejects(
      call({ cust_ids: [first] }, { signal: controller.signal }),
    );
    await entered.promise;
    controller.abort();
    await Promise.all([pending, aborted.promise]);
    assert.equal(requests.length, 2);
  },
);

test(
  "stdio synthetic get_members demo and removed self lookup",
  { timeout: 10000 },
  async () => {
    const { Client } = await import("@modelcontextprotocol/client");
    const { StdioClientTransport } =
      await import("@modelcontextprotocol/client/stdio");
    for (const mode of ["success", "members"]) {
      const client = new Client({ name: "member-demo", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [resolve(__dirname, "fixtures/stdio.mjs")],
        env: { ...process.env, MCP_TEST_MODE: mode },
      });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const names = tools.map(({ name }) => name);
        const members = tools.find(({ name }) => name === "get_members");
        assert.equal(Boolean(members), mode === "members");
        if (members) {
          assert.equal(
            members.description,
            "Look up iRacing members by customer ID. Accepts 1–40 IDs, returns display names when supplied, and can include license data.",
          );
          assert.equal(
            members.outputSchema.properties.results.description,
            "Results retain input order and duplicate positions. An unconfirmed result means iRacing did not return that customer ID in this lookup. The ID may still be valid.",
          );
        }
        assert.ok(!names.includes("get_my_driver"));
        await assert.rejects(
          client.callTool({ name: "get_my_driver", arguments: {} }),
          { code: -32602, message: "Tool get_my_driver not found" },
        );
        const call = () =>
          client.callTool({
            name: "get_members",
            arguments: { cust_ids: [first, missing, first] },
          });
        if (mode === "members") {
          assert.deepEqual(resultRows(await call()), [
            {
              cust_id: first,
              status: "confirmed",
              display_name: "Fixture Driver",
            },
            { cust_id: missing, status: "unconfirmed" },
            {
              cust_id: first,
              status: "confirmed",
              display_name: "Fixture Driver",
            },
          ]);
        } else {
          await assert.rejects(call(), {
            code: -32602,
            message: "Tool get_members not found",
          });
        }
      } finally {
        await client.close();
      }
    }
  },
);
