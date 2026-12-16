import { registerApplicationTool } from "../../execution.js";
import { handleSearchRaceResults } from "./operation.js";
import { SearchInput, SearchOutput } from "./schema.js";
import type {
  IracingToolRegistry,
  IracingToolServices,
} from "../../services.js";

/**
 * Register historical search with typed execution and request-local services.
 * @param {IracingToolRegistry} server - Caller-owned registration surface.
 * @param {IracingToolServices} services - Host-provided capability selectors.
 */
export function registerSearchRaceResults(
  server: IracingToolRegistry,
  services: IracingToolServices,
): void {
  registerApplicationTool(server, services, {
    name: "search_race_results",
    description:
      "Search series or hosted session results, including leagues and non-race sessions. For series, supply a season (year and quarter) or a UTC start or finish window of up to 90 days. For hosted, supply a UTC window of up to 90 days plus a driver, team or host ID, or a session name. A league ID alone is insufficient. Each call returns one chunk. Requesting another chunk by chunk_index reruns the search.",
    inputSchema: SearchInput,
    outputSchema: SearchOutput,
    annotations: {
      title: "Search race results",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(input, context) {
      const queries = await context.services.getRaceSearchQueries(context);

      return handleSearchRaceResults(input, queries, {
        signal: context.signal,
      });
    },
  });
}
