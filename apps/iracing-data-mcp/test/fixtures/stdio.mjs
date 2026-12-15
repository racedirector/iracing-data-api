import { Configuration } from "@iracing-data/api-client-fetch";
import { capabilities } from "./capabilities.mjs";
import {
  createMcpServices,
  createMemberQueries,
  createStdioTransport,
} from "./runtime.mjs";

const mode = process.env.MCP_TEST_MODE;
const services = createMcpServices(() => capabilities(mode));

if (mode === "members") {
  const custId = 91000001;
  const link = "https://signed.example.test/member?signature=fixture";
  const queries = createMemberQueries(
    new Configuration({
      async fetchApi(url) {
        if (url === link) {
          return Response.json({
            success: true,
            cust_ids: [custId],
            members: [{ cust_id: custId, display_name: "Fixture Driver" }],
          });
        }
        const target = new URL(url);
        if (
          target.pathname === "/data/member/get" &&
          target.searchParams.get("cust_ids") === `${custId},91000003`
        ) {
          return Response.json({
            link,
            expires: new Date(Date.now() + 120000).toISOString(),
          });
        }
        return new Response(null, { status: 500 });
      },
    }),
  );

  services.getMemberQueries = () => queries;
}

createStdioTransport({ serveOptions: {}, services });
