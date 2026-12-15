const assert = require("node:assert/strict");
const test = require("node:test");

test("factory creates independent listener-free servers and permits caller registration", async (t) => {
  const { createIracingMcpServer } = await import("../dist/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/server");
  const { Client } = await import("@modelcontextprotocol/client");
  let selected = 0;
  const services = {
    getRaceSearchQueries: () => ({
      search: async () => ({
        source: "hosted",
        criteria: {},
        total_matches: 0,
        total_chunks: 0,
        chunk_index: 0,
        returned_count: 0,
        query_complete: true,
        results: [],
        position_basis: "upstream",
      }),
    }),
    getRecentRaceQueries(context) {
      selected++;
      assert.ok(context.signal instanceof AbortSignal);
      return {
        getRecent: async ({ custId, signal }) => {
          assert.ok(signal instanceof AbortSignal);
          return { cust_id: custId, races: [] };
        },
      };
    },
  };
  const signals = ["SIGINT", "SIGTERM"];
  const before = signals.map((signal) => process.listenerCount(signal));
  const settings = {
    serverInfo: { name: "factory-test", version: "1" },
    services,
  };
  const first = createIracingMcpServer(settings);
  const second = createIracingMcpServer(settings);
  assert.notEqual(first, second);
  assert.deepEqual(
    signals.map((signal) => process.listenerCount(signal)),
    before,
  );
  assert.equal(selected, 0);
  first.registerTool("extra", {}, async () => ({
    content: [{ type: "text", text: "extra" }],
  }));

  const client = new Client({ name: "factory-client", version: "1" });
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  await first.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await first.close();
    await second.close();
  });

  const tools = (await client.listTools()).tools;
  assert.deepEqual(
    tools.map((item) => item.name),
    ["get_recent_races", "search_race_results", "extra"],
  );
  const rejected = await client.callTool({
    name: "get_recent_races",
    arguments: { cust_id: 42, access_token: "SECRET" },
  });
  assert.equal(rejected.structuredContent.error.code, "INVALID_INPUT");
  assert.equal(selected, 0);

  const result = await client.callTool({
    name: "get_recent_races",
    arguments: { cust_id: 42 },
  });
  assert.equal(result.structuredContent.cust_id, 42);
  assert.equal(
    result.content[0].text,
    JSON.stringify(result.structuredContent),
  );
  assert.equal(selected, 1);

  assert.equal(
    (await client.callTool({ name: "extra", arguments: {} })).content[0].text,
    "extra",
  );
});
