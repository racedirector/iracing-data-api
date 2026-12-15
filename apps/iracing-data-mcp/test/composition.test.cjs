const assert = require("node:assert/strict");
const test = require("node:test");

function factories(calls) {
  return {
    recentRaceQueries: () => {
      calls.push("recent");
      return { getRecent: async () => ({ cust_id: 1, races: [] }) };
    },
    raceSearchQueries: () => {
      calls.push("search");
      return { search: async () => ({}) };
    },
  };
}

test("query getters construct only the selected adapter, once per owner", async () => {
  const { McpServices, createMcpServices } = await import("../dist/index.js");
  const calls = [];
  const owner = new McpServices(factories(calls));
  const services = createMcpServices(owner);
  const context = { signal: new AbortController().signal };
  assert.deepEqual(calls, []);

  const recentAdapters = await Promise.all(
    Array.from({ length: 8 }, () => services.getRecentRaceQueries(context)),
  );
  const recent = owner.recentRaceQueries;
  assert.ok(recentAdapters.every((adapter) => adapter === recent));
  assert.deepEqual(calls, ["recent"]);

  const search = await services.getRaceSearchQueries(context);
  assert.equal(search, await services.getRaceSearchQueries(context));
  assert.deepEqual(calls, ["recent", "search"]);

  const other = new McpServices(factories(calls));
  assert.notEqual(other.recentRaceQueries, recent);
  assert.notEqual(other.raceSearchQueries, search);
});

test("pre-cancelled selection never constructs an adapter", async () => {
  const { McpServices, createMcpServices } = await import("../dist/index.js");
  const calls = [];
  const services = createMcpServices(new McpServices(factories(calls)));
  const context = { signal: AbortSignal.abort() };
  for (const select of [
    services.getRecentRaceQueries,
    services.getRaceSearchQueries,
  ]) {
    await assert.rejects(select(context), { name: "AbortError" });
  }
  assert.deepEqual(calls, []);
});

test("failed construction does not publish a cached adapter", async () => {
  const { McpServices } = await import("../dist/index.js");
  let attempts = 0;
  const expected = { getRecent: async () => ({ cust_id: 1, races: [] }) };
  const owner = new McpServices({
    ...factories([]),
    recentRaceQueries: () => {
      if (++attempts === 1) throw new Error("Construction failed");
      return expected;
    },
  });
  assert.throws(() => owner.recentRaceQueries, /Construction failed/);
  assert.equal(owner.recentRaceQueries, expected);
  assert.equal(owner.recentRaceQueries, expected);
  assert.equal(attempts, 2);
});

test("request-local resolvers are not cached across requests", async () => {
  const { createMcpServices } = await import("../dist/index.js");
  const selected = [];
  const services = createMcpServices((context) => {
    selected.push(context);
    return {
      recentRaceQueries: {
        getRecent: async () => ({ cust_id: selected.length, races: [] }),
      },
    };
  });
  const first = { signal: new AbortController().signal };
  const second = { signal: new AbortController().signal };
  assert.notEqual(
    await services.getRecentRaceQueries(first),
    await services.getRecentRaceQueries(second),
  );
  assert.deepEqual(selected, [first, second]);
});

test("HTTP requests reuse owner adapters without constructing them for tools/list", async () => {
  const { McpServices, createMcpServices, createHttpTransport } =
    await import("./fixtures/runtime.mjs");
  const calls = [];
  const handler = createHttpTransport({
    services: createMcpServices(new McpServices(factories(calls))),
    serveOptions: {},
  });
  try {
    for (const message of [
      { method: "tools/list" },
      {
        method: "tools/call",
        params: { name: "get_recent_races", arguments: { cust_id: 1 } },
      },
      {
        method: "tools/call",
        params: { name: "get_recent_races", arguments: { cust_id: 1 } },
      },
    ]) {
      const response = await handler.fetch(
        new Request("http://localhost/any-path", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
        }),
      );
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /"isError":true/);
      assert.deepEqual(
        calls,
        message.method === "tools/list" ? [] : ["recent"],
      );
    }
  } finally {
    await handler.close();
  }
});
