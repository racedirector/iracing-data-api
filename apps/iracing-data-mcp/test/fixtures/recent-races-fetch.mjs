import assert from "node:assert/strict";

globalThis.fetch = async (input) => {
  const url = new URL(input);
  process.stderr.write("Recent races fixture fetch\n");
  if (url.hostname === "members-ng.iracing.com") {
    assert.equal(url.pathname, "/data/stats/member_recent_races");
    assert.equal(url.searchParams.get("cust_id"), "42");
    return Response.json({
      link: "https://cache.example.test/recent",
      expires: new Date(Date.now() + 60000).toISOString(),
    });
  }

  assert.equal(url.href, "https://cache.example.test/recent");
  return Response.json({ cust_id: 42, races: [{ subsession_id: 100 }] });
};
