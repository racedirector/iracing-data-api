import { ApplicationFailure } from "@iracing-data/mcp";
import {
  InMemoryStore,
  OAuthClient,
  OAuthRefreshError,
  OAuthTokenDocumentError,
  OAuthTokenDocumentSessionStore,
} from "@iracing-data/oauth-client";
import { LocalAuthorizationError } from "./auth-errors.js";
import type { CreateTokenProviderOptions } from "./access-token.js";
import type { OAuthTokenResponse } from "@iracing-data/oauth-client";

/** Options for a file-backed local token provider that re-reads on each invocation. */
export interface CreateLocalFileTokenProviderOptions extends Omit<
  CreateTokenProviderOptions,
  "sessionStore"
> {
  /** Selected credential document path. */
  readonly filePath: string;
}

const rotationUncertainCodes = new Set([
  "REFRESH_TOKEN_CONSUMED",
  "UNPERSISTED_REFRESH_GRANT",
  "SESSION_WRITE_FAILED",
]);

/**
 * Creates a serialized token provider that restores the selected file afresh per
 * invocation so external credential replacement is observed without a restart.
 * One provider still owns one restoration queue per credential owner, so
 * concurrent requests observe persisted refresh-token rotation.
 * Restoration failures carry actionable local diagnostics and a sanitized,
 * classified `ApplicationFailure`; token documents and raw errors are never logged.
 * @param {CreateLocalFileTokenProviderOptions} options - Credential document path, session key and OAuth client metadata.
 * @returns {() => Promise<string>} Access-token provider that reloads the file per invocation.
 * @throws {TypeError} If the selected session key is blank.
 */
export function createLocalFileTokenProvider(
  options: CreateLocalFileTokenProviderOptions,
): () => Promise<string> {
  const { filePath, sessionKey } = options;

  if (!sessionKey.trim()) {
    throw new TypeError("Token provider session key must be nonempty.");
  }

  let restorationTail: Promise<void> = Promise.resolve();

  return () => {
    const restoration = restorationTail.then(async () => {
      const sessionStore = new OAuthTokenDocumentSessionStore({
        filePath,
        sessionKey,
      });

      const client = new OAuthClient({
        clientMetadata: {
          clientId: options.clientId,
          clientSecret: options.clientSecret,
          maskedClientSecret: options.maskedClientSecret,
          scopes: options.scopes,
          username: options.username,
          password: options.password,
          maskedPassword: options.maskedPassword,
          redirectUri: options.redirectUri ?? "http://127.0.0.1",
        },
        stateStore: new InMemoryStore(),
        sessionStore,
      });

      let token: OAuthTokenResponse | undefined;

      try {
        token = await client.restoreSessionForId(sessionKey);
      } catch (error) {
        throw restorationFailure(filePath, error);
      }

      if (!token?.access_token.trim()) {
        throw missingSession(filePath);
      }

      return token.access_token;
    });

    restorationTail = restoration.then(
      () => undefined,
      () => undefined,
    );

    return restoration;
  };
}

function missingSession(filePath: string): LocalAuthorizationError {
  const diagnostic = new LocalAuthorizationError(
    `No OAuth session found in ${filePath}. Run pnpm iracing-data auth login --scope iracing.auth, or select an existing token document with --credentials or IRACING_CREDENTIALS.`,
    new ApplicationFailure("AUTHORIZATION_REQUIRED", {
      reason: "missing_session",
    }),
  );

  emitDiagnostic(diagnostic.message);

  return diagnostic;
}

function restorationFailure(
  filePath: string,
  error: unknown,
): LocalAuthorizationError {
  const failure =
    error instanceof OAuthRefreshError
      ? new ApplicationFailure("TOKEN_REFRESH_FAILED", refreshReason(error))
      : new ApplicationFailure("AUTHORIZATION_REQUIRED", authReason(error));

  const detail = singleLine(
    error instanceof Error ? error.message : "Unknown restoration failure",
  );

  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
      ? ` [${error.code}]`
      : "";

  const description =
    error instanceof OAuthRefreshError && error.description
      ? `: ${singleLine(error.description)}`
      : "";

  const diagnostic = new LocalAuthorizationError(
    `OAuth session restoration failed (${filePath})${code}: ${detail}${description}`,
    failure,
    error,
  );

  emitDiagnostic(diagnostic.message);

  return diagnostic;
}

function refreshReason(error: OAuthRefreshError) {
  return error.code && rotationUncertainCodes.has(error.code)
    ? { reason: "rotation_uncertain" as const }
    : {};
}

function authReason(error: unknown) {
  if (!(error instanceof OAuthTokenDocumentError)) {
    return {};
  }

  switch (error.code) {
    case "invalid_document":
    case "unsafe_path":
    case "too_large":
      return { reason: "invalid_session" as const };
    case "io_error":
    case "durability_unsupported":
    case "store_quarantined":
      return { reason: "persistence_failed" as const };
    default:
      return {};
  }
}

function singleLine(value: string) {
  return (
    value.replaceAll(/[\r\n]+/g, " ").trim() || "Unknown restoration failure"
  );
}

function emitDiagnostic(message: string) {
  process.stderr.write(`[iracing-data-mcp] ${message}\n`);
}
