import assert from "node:assert/strict";

const link = "https://cache.example.test/members";

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  const headers = new Headers(init.headers);
  process.stderr.write("Member fixture fetch\n");
  if (url.hostname === "members-ng.iracing.com") {
    assert.equal(url.pathname, "/data/member/get");
    assert.equal(url.searchParams.get("cust_ids"), "91000001,91000002");
    assert.match(headers.get("authorization"), /^Bearer .+\.synthetic$/);

    return Response.json({
      link,
      expires: new Date(Date.now() + 60000).toISOString(),
    });
  }

  assert.equal(url.href, link);
  assert.equal(init.redirect, "error");
  assert.deepEqual([...headers], []);

  return Response.json({
    success: true,
    cust_ids: [91000001, 91000002],
    members: [{ cust_id: 91000001, display_name: "Fixture Driver" }],
  });
};
