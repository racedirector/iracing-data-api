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
import type {
  OAuthTokenResponse,
  SessionStore,
} from "@iracing-data/oauth-client";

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

const internalRefreshDescriptionCodes = new Set([
  "MISSING_REFRESH_TOKEN",
  "REFRESH_TOKEN_EXPIRED",
]);

const credentialAction =
  "Run pnpm iracing-data auth login --scope iracing.auth, or select an existing token document with --credentials or IRACING_CREDENTIALS.";

/**
 * Creates a serialized token provider that restores the selected file afresh per
 * invocation so external credential replacement is observed without a restart.
 * One provider retains one OAuth client and restoration queue per credential
 * owner, preserving consumed-refresh guards while concurrent requests observe
 * persisted refresh-token rotation.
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

  let persistenceFailure: unknown;

  const sessionStore = createReloadingSessionStore(
    filePath,
    sessionKey,
    (error) => {
      persistenceFailure = error;
    },
  );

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

  return () => {
    const restoration = restorationTail.then(async () => {
      persistenceFailure = undefined;

      let token: OAuthTokenResponse | undefined;

      try {
        token = await client.restoreSessionForId(sessionKey);
      } catch (error) {
        throw restorationFailure(filePath, error, persistenceFailure);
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

function createReloadingSessionStore(
  filePath: string,
  sessionKey: string,
  onPersistenceFailure: (error: unknown) => void,
): SessionStore {
  const freshStore = () =>
    new OAuthTokenDocumentSessionStore({ filePath, sessionKey });

  return {
    get(key, options) {
      return freshStore().get(key, options);
    },
    async set(key, value) {
      try {
        await freshStore().set(key, value);
      } catch (error) {
        onPersistenceFailure(error);

        // Let the OAuth client classify refresh write-back as a rotation-uncertain
        // refresh failure while retaining the guard for the consumed credential.
        throw new Error("OAuth token document persistence failed.", {
          cause: error,
        });
      }
    },
    del(key) {
      return freshStore().del(key);
    },
    clear() {
      return freshStore().clear();
    },
  };
}

function missingSession(filePath: string): LocalAuthorizationError {
  const diagnostic = new LocalAuthorizationError(
    normalizeLine(`No OAuth session found in ${filePath}. ${credentialAction}`),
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
  persistenceCause: unknown,
): LocalAuthorizationError {
  const classification = classifyFailure(error);

  const failure = new ApplicationFailure(
    classification.code,
    classification.options,
  );

  const detailError = persistenceCause ?? error;

  const detail = normalizeLine(
    detailError instanceof Error
      ? detailError.message
      : "Unknown restoration failure",
  );

  const code = errorCode(error);

  const description =
    error instanceof OAuthRefreshError ? refreshDescription(error) : "";

  const message = normalizeLine(
    [
      `OAuth session restoration failed (${filePath})${code}: ${detail}${description}`,
      ...(classification.recoveryHint ? [credentialAction] : []),
    ].join(" "),
  );

  const diagnostic = new LocalAuthorizationError(message, failure, detailError);

  emitDiagnostic(diagnostic.message);

  return diagnostic;
}

function classifyFailure(error: unknown) {
  if (error instanceof OAuthRefreshError) {
    return {
      code: "TOKEN_REFRESH_FAILED" as const,
      options:
        error.code && rotationUncertainCodes.has(error.code)
          ? { reason: "rotation_uncertain" as const }
          : {},
      recoveryHint: false,
    };
  }

  if (error instanceof OAuthTokenDocumentError) {
    switch (error.code) {
      case "invalid_document":
      case "unsafe_path":
      case "too_large":
        return {
          code: "AUTHORIZATION_REQUIRED" as const,
          options: { reason: "invalid_session" as const },
          recoveryHint: true,
        };
      case "io_error":
      case "durability_unsupported":
      case "store_quarantined":
        return {
          code: "AUTHORIZATION_REQUIRED" as const,
          options: { reason: "persistence_failed" as const },
          recoveryHint: true,
        };
      default:
        break;
    }
  }

  return {
    code: "AUTHORIZATION_REQUIRED" as const,
    options: {},
    recoveryHint: false,
  };
}

function refreshDescription(error: OAuthRefreshError) {
  if (
    !error.description ||
    !error.code ||
    !internalRefreshDescriptionCodes.has(error.code)
  ) {
    return "";
  }

  return `: ${normalizeLine(error.description)}`;
}

function errorCode(error: unknown) {
  return error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
    ? ` [${error.code}]`
    : "";
}

function normalizeLine(value: string) {
  return value.replaceAll(/[\r\n]+/g, " ").trim();
}

function emitDiagnostic(message: string) {
  process.stderr.write(`[iracing-data-mcp] ${normalizeLine(message)}\n`);
}
