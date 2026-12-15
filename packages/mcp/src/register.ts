import { registerFindReference } from "./tools/find-reference/index.js";
import { registerGetMembers } from "./tools/get-members/index.js";
import { registerGetRecentRaces } from "./tools/get-recent-races/index.js";
import { registerSearchRaceResults } from "./tools/search-race-results/index.js";
import type { IracingToolRegistry, IracingToolServices } from "./services.js";

/**
 * Register explicit, dependency-injected iRacing tools.
 * @param {IracingToolRegistry} server - Caller-owned MCP tool registration surface.
 * @param {IracingToolServices} services - Domain capability selectors resolved per request.
 * @throws {TypeError} If any required selector is missing.
 */
export function registerIracingTools(
  server: IracingToolRegistry,
  services: IracingToolServices,
): void {
  if (
    typeof services.getRecentRaceQueries !== "function" ||
    typeof services.getRaceSearchQueries !== "function" ||
    (services.getMemberQueries !== undefined &&
      typeof services.getMemberQueries !== "function") ||
    (services.getReferenceQueries !== undefined &&
      typeof services.getReferenceQueries !== "function")
  ) {
    throw new TypeError("All iRacing capability selectors are required.");
  }

  registerGetRecentRaces(server, services);
  registerSearchRaceResults(server, services);
  if (services.getMemberQueries) {
    registerGetMembers(server, services);
  }

  if (services.getReferenceQueries) {
    registerFindReference(server, services);
  }
}
