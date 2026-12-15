import { registerApplicationTool } from "../../execution.js";
import { handleGetRecentRaces } from "./operation.js";
import { RecentInput, RecentOutputSchema } from "./schema.js";
import type {
  IracingToolRegistry,
  IracingToolServices,
} from "../../services.js";

/**
 * Register recent races with explicit request-local capability selection.
 * @param {IracingToolRegistry} server - MCP registry that receives the tool definition.
 * @param {IracingToolServices} services - Host-provided selectors for request-local capabilities.
 */
export function registerGetRecentRaces(
  server: IracingToolRegistry,
  services: IracingToolServices,
): void {
  registerApplicationTool(server, services, {
    name: "get_recent_races",
    description:
      "Get up to 10 recent race results for one iRacing customer ID. Use search_race_results for older or filtered results.",
    inputSchema: RecentInput,
    outputSchema: RecentOutputSchema,
    annotations: {
      title: "Get recent races",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(input, context) {
      const queries = await context.services.getRecentRaceQueries(context);

      return handleGetRecentRaces(input, queries, { signal: context.signal });
    },
  });
}
