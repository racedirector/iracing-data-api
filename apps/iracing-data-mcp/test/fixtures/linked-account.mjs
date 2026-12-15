import assert from "node:assert/strict";
import { createFetchQueries } from "../../dist/index.js";

// Changing this injected strategy changes both transport hosts. No local file
// or OAuth registration is needed by either generic transport.
export function resolveLinkedCapabilities(strategy) {
  return (actor) => createFetchQueries(async () => `${strategy}:${actor.id}`);
}

export function fixtureFetch(input, init) {
  const url = new URL(input);
  if (url.hostname === "members-ng.iracing.com") {
    const token = new Headers(init.headers).get("authorization");
    const expected = token.includes("alternate:") ? 2 : 1;
    assert.equal(url.searchParams.get("cust_id"), String(expected));
    return Promise.resolve(
      Response.json({
        link: `https://cache.example.test/${expected}`,
        expires: new Date(Date.now() + 60000).toISOString(),
      }),
    );
  }
  return Promise.resolve(
    Response.json({
      cust_id: Number(url.pathname.slice(1)),
      races: [],
    }),
  );
}
