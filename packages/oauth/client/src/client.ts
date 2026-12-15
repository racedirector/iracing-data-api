/**
 * Authored reusable OAuth lifecycle service over oauth4webapi and stores.
 *
 * OAuth OpenAPI generates the wire client, not this lifecycle runtime. Generated
 * operations own password-grant and profile requests; oauth4webapi retains protocol
 * exchange and processing. State/PKCE creation and callback validation consume
 * stored state before
 * token exchange to prevent replay. An explicit callback session key skips profile
 * lookup; without one, profile access supplies the customer-ID storage key.
 *
 * Dependency-processed token responses normalize bearer casing before public schema
 * parsing. That boundary must not rewrite raw wire acceptance merely to accommodate
 * a dependency. Store interfaces own persistence and failures; the token-document
 * store supplies durable single-document behavior, while generic memory/disk stores
 * have weaker, different guarantees.
 *
 * Session restoration treats refresh tokens as opaque single-use credentials.
 * Concurrent restoration of one ID shares the exchange and persistence; different
 * IDs remain independent. Re-read storage before exchanging a stored credential.
 * The new grant replaces the old document, including omissions, after persistence
 * succeeds. Access-only grants use actual JWT expiry without early refresh.
 *
 * If persistence rejects after a successful exchange, this instance blocks
 * restoration of the failed grant and reuse of the consumed refresh credential.
 * Both protections last until a successful write for that session ID.
 * Uncertain exchange outcomes and
 * restart/cross-instance safety remain https://github.com/racedirector/iracing-data-api/issues/600.
 * Direct refresh() neither stores nor coordinates tokens. JWT convenience helpers
 * remain separate from opaque-refresh restoration. Never log retained raw errors.
 */
import { createHash } from "node:crypto";
import {
  OAuthTokenResponseSchema,
  OAuthPasswordLimitedGrantParametersSchema,
} from "@iracing-data/oauth-schema";
import * as oauth from "oauth4webapi";
import { z } from "zod";
import { OAuthApiClient, type OAuthApiClientFactory } from "./api-client";
import { ClientMetadataError, SessionNotFoundError } from "./errors";
import { OAuthCallbackError, OAuthRefreshError } from "./errors/oauth";
import { IRacingOAuthClientMetadataSchema } from "./schema";
import { OAuthTokenDocumentError } from "./storage/token-document-store";
import {
  decodeAccessToken,
  isAccessTokenExpired,
  maskSecret,
  validateAccessToken as validateDecodedAccessToken,
} from "./utils";
import type {
  IRacingOAuthClientMetadata,
  IRacingOAuthClientMetadataInput,
  SessionStore,
  StateStore,
} from "./schema";
import type { AccessTokenValidationOptions } from "./utils";
import type { OAuthTokenResponse } from "@iracing-data/oauth-schema";

// oauth4webapi validates token_type and normalizes it to lowercase. Restore
// the public schema representation only after dependency processing.
function parseProcessedTokenResponse(result: oauth.TokenEndpointResponse) {
  return OAuthTokenResponseSchema.parseAsync({
    ...result,
    token_type: result.token_type === "bearer" ? "Bearer" : result.token_type,
  });
}

function validateRefreshGrant(refreshed: OAuthTokenResponse, token: string) {
  const replacement = refreshed.refresh_token;

  const lifetime = refreshed.refresh_token_expires_in;

  if (!refreshed.access_token.trim() || refreshed.expires_in <= 0) {
    throw OAuthRefreshError.invalidGrantResponse(
      "Invalid access token or lifetime.",
    );
  }

  if (
    replacement !== undefined &&
    (!replacement.trim() || replacement === token)
  ) {
    throw OAuthRefreshError.invalidGrantResponse(
      "Invalid replacement refresh token.",
    );
  }

  if (lifetime !== undefined && (replacement === undefined || lifetime <= 0)) {
    throw OAuthRefreshError.invalidGrantResponse(
      "Invalid refresh token lifetime.",
    );
  }
}

function tokenFingerprint(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function grantFingerprint(session: OAuthTokenResponse) {
  return session.refresh_token
    ? `refresh:${tokenFingerprint(session.refresh_token)}`
    : `access:${tokenFingerprint(session.access_token)}`;
}

/**
 * Composition inputs for the OAuth lifecycle owner, including immutable client metadata,
 * transient-state storage, session storage, and API construction.
 * ClientMetadata supplies the client registration used by the OAuth lifecycle.
 */
export interface OAuthClientOptions {
  /** Registration and endpoint policy supplied to the OAuth lifecycle. */
  clientMetadata: Readonly<IRacingOAuthClientMetadataInput>;

  // Stores
  /** Stores short-lived authorization state and PKCE verifiers. */
  stateStore: StateStore;

  /** Stores OAuth sessions and rotated refresh credentials. */
  sessionStore: SessionStore;

  // Low-level iRacing OAuth API dependency. The default uses the generated
  // wire client while tests or applications may inject a compatible boundary.
  /** Optional factory for the low-level OAuth API facade. */
  createOAuthApi?: OAuthApiClientFactory;

  /** Refresh stored access tokens this many milliseconds before expiry; finite and nonnegative. */
  earlyRefreshWindowMs?: number;
}

const storeSchema = z.custom<StateStore | SessionStore>(
  (value) =>
    value !== null &&
    typeof value === "object" &&
    "get" in value &&
    typeof value.get === "function" &&
    "set" in value &&
    typeof value.set === "function" &&
    "del" in value &&
    typeof value.del === "function",
  "Expected a store with get, set, and del methods",
);

/** Validates lifecycle composition before construction without wrapping injected dependencies. */
export const OAuthClientOptionsSchema = z.object({
  clientMetadata: IRacingOAuthClientMetadataSchema,
  stateStore: storeSchema as z.ZodType<StateStore>,
  sessionStore: storeSchema as z.ZodType<SessionStore>,
  createOAuthApi: z
    .custom<OAuthApiClientFactory>(
      (value) => typeof value === "function",
      "Expected an OAuth API factory",
    )
    .optional(),
  earlyRefreshWindowMs: z.number().nonnegative().default(0),
});

/**
 * The `OAuthClient` is responsible for coordinating access and refresh tokens
 * against the iRacing authorization servers.
 *
 * StateStore and SessionStore are injected; their durability belongs to each store.
 */
export class OAuthClient {
  private readonly clientMetadata: IRacingOAuthClientMetadata;
  private readonly stateStore: StateStore;
  private readonly sessionStore: SessionStore;
  private readonly createOAuthApi: OAuthApiClientFactory;
  private readonly earlyRefreshWindowMs: number;
  private readonly sessionRefreshes = new Map<
    string,
    Promise<OAuthTokenResponse>
  >();

  // Keep unresolved fingerprints for each key until a successful session write.
  private readonly failedRefreshWrites = new Map<
    string,
    { consumed: Set<string>; candidates: Set<string> }
  >();

  protected authorizationServer: oauth.AuthorizationServer;
  protected authorizationClient: oauth.Client;
  protected clientAuthorization: oauth.ClientAuth;

  /**
   * Creates an OAuth client configured for the iRacing authorization servers.
   *
   * @param {OAuthClientOptions} options - Client metadata, storage backends, and low-level API composition used by the client.
   * @throws {Error} If the client metadata does not match the expected schema.
   */
  constructor(options: OAuthClientOptions) {
    const {
      clientMetadata,
      stateStore,
      sessionStore,
      createOAuthApi,
      earlyRefreshWindowMs,
    } = OAuthClientOptionsSchema.parse(options);

    this.earlyRefreshWindowMs = earlyRefreshWindowMs;

    this.clientMetadata = clientMetadata;
    this.stateStore = stateStore;
    this.sessionStore = sessionStore;
    this.createOAuthApi =
      createOAuthApi ?? ((apiOptions) => new OAuthApiClient(apiOptions));

    this.authorizationServer = {
      issuer: this.clientMetadata.issuer,
      authorization_endpoint: this.clientMetadata.authorizationUrl,
      token_endpoint: this.clientMetadata.tokenUrl,

      // userinfo_endpoint: this.clientMetadata.userInfoUrl,
    };

    this.authorizationClient = {
      client_id: this.clientMetadata.clientId,
    };

    const clientSecret =
      this.clientMetadata.maskedClientSecret ??
      (this.clientMetadata.clientSecret !== undefined
        ? maskSecret(
            this.clientMetadata.clientSecret,
            this.clientMetadata.clientId,
          )
        : undefined);

    this.clientAuthorization =
      clientSecret !== undefined
        ? oauth.ClientSecretPost(clientSecret)
        : oauth.None();
  }

  /**
   * Generates an Authorization URL for kicking off the OAuth flow.
   * @param {string} [state] - Fresh, unpredictable state supplied by a callback listener; generated when omitted.
   * @returns {Promise<{ url: URL; verifier: string; state: string; }>} The URL, verifier, and state parameter.
   *
   * @throws {Error} If the client is not configured with a redirect URI.
   */
  async authorize(state = oauth.generateRandomState()) {
    if (!this.clientMetadata.redirectUri) {
      throw ClientMetadataError.missingRedirectUri();
    }

    const verifier = oauth.generateRandomCodeVerifier();

    const challenge = await oauth.calculatePKCECodeChallenge(verifier);

    await this.stateStore.set(state, {
      verifier,
      iss: this.clientMetadata.issuer,
      appState: state,
    });

    const authorizationUrl = new URL(this.clientMetadata.authorizationUrl);

    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set(
      "client_id",
      this.clientMetadata.clientId,
    );
    authorizationUrl.searchParams.set(
      "redirect_uri",
      this.clientMetadata.redirectUri,
    );

    if (this.clientMetadata.scopes.length) {
      authorizationUrl.searchParams.set(
        "scope",
        this.clientMetadata.scopes.join(" "),
      );
    }

    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", challenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");

    return { url: authorizationUrl, verifier, state };
  }

  /**
   * Authorizes the consumer with the password limited flow on iRacing auth servers.
   * @returns {Promise<OAuthTokenResponse>} The session token from the OAuth API.
   *
   * @throws {Error} If username, password, or client secret are missing from the client configuration.
   * @throws {Error} If the grant request fails or the returned token payload cannot be parsed.
   */
  async passwordLimitedAuthorization() {
    const {
      username,
      password,
      maskedPassword,
      clientId,
      clientSecret,
      maskedClientSecret,
      scopes,
    } = this.clientMetadata;

    if (!username) {
      throw ClientMetadataError.missingCredentials("username");
    }

    const requestPassword =
      maskedPassword ??
      (password !== undefined ? maskSecret(password, username) : undefined);

    const requestClientSecret =
      maskedClientSecret ??
      (clientSecret !== undefined
        ? maskSecret(clientSecret, clientId)
        : undefined);

    if (requestPassword === undefined) {
      throw ClientMetadataError.missingCredentials("password");
    }

    if (requestClientSecret === undefined) {
      throw ClientMetadataError.missingClientSecret();
    }

    const requestParameters =
      await OAuthPasswordLimitedGrantParametersSchema.parseAsync({
        grant_type: "password_limited",
        client_id: clientId,
        client_secret: requestClientSecret,
        username,
        password: requestPassword,
        scope: scopes.join(" "),
      });

    // The generated OAuth API client owns token-endpoint wire mechanics. The
    // protocol library still processes the response so OAuth response
    // semantics remain centralized in oauth4webapi.
    const response = await this.createOAuthApi({
      // Endpoint overrides are routing policy; the generated operation still
      // owns headers, form serialization, and request construction.
      fetchApi: (_input, init) => fetch(this.clientMetadata.tokenUrl, init),
    }).exchangeTokenRaw(requestParameters);

    const result = await oauth.processAuthorizationCodeResponse(
      this.authorizationServer,
      this.authorizationClient,
      response,
    );

    const token = await parseProcessedTokenResponse(result);

    // !!!: Store the password limited session by username.
    // !!!: Sessions are typically stored by the iRacing customer ID.
    await this.storeSession(username, token);

    return token;
  }

  /**
   * Given the parameters from the authorization server,
   * fetches the token.
   * @param {URLSearchParams} params The query parameters from the authorization server.
   * @param {string} sessionId Optional explicit storage key. When provided, no profile lookup is required.
   * @returns {Promise<OAuthTokenResponse>} The auth token.
   *
   * @throws {Error} If the client is not configured with a redirect URI.
   * @throws {OAuthCallbackError} If the callback is missing the `state` or `code` parameter,
   *   or if the authorization session cannot be found.
   * @throws {OAuthCallbackError} If the authorization server returns an OAuth error response.
   * @throws {Error} If token exchange or token parsing fails, or if profile lookup fails when no explicit session ID is supplied.
   */
  async callback(params: URLSearchParams, sessionId?: string) {
    if (!this.clientMetadata.redirectUri) {
      throw ClientMetadataError.missingRedirectUri();
    }

    const stateParam = params.get("state");

    const codeParam = params.get("code");

    if (!stateParam) {
      throw OAuthCallbackError.stateMissing(params);
    }

    const stateData = await this.stateStore.get(stateParam);

    if (stateData) {
      // Prevent replay
      await this.stateStore.del(stateParam);
    } else {
      throw OAuthCallbackError.unknownAuthorizationState(stateParam, params);
    }

    let codeGrantParams: URLSearchParams;

    try {
      codeGrantParams = oauth.validateAuthResponse(
        this.authorizationServer,
        this.authorizationClient,
        params,
        stateParam,
      );
    } catch (error) {
      if (error instanceof oauth.AuthorizationResponseError) {
        throw OAuthCallbackError.authorizationError(error, params, stateParam);
      }

      throw error;
    }

    if (!codeParam) {
      throw OAuthCallbackError.codeMissing(params, stateData.appState);
    }

    if (!stateData.verifier) {
      throw OAuthCallbackError.unknownAuthorizationState(stateParam, params);
    }

    const response = await oauth.authorizationCodeGrantRequest(
      this.authorizationServer,
      this.authorizationClient,
      this.clientAuthorization,
      codeGrantParams,
      this.clientMetadata.redirectUri,
      stateData.verifier,
    );

    const result = await oauth.processAuthorizationCodeResponse(
      this.authorizationServer,
      this.authorizationClient,
      response,
    );

    const token = await parseProcessedTokenResponse(result);

    if (sessionId) {
      await this.storeSession(sessionId, token);

      return token;
    }

    /**
     * Without an application-owned session key, use the maintained OAuth API
     * client to fetch the user profile and cache by iRacing customer ID.
     */
    const profile = await this.createOAuthApi({
      accessToken: token.access_token,
      fetchApi: (_input, init) => fetch(this.clientMetadata.userInfoUrl, init),
    }).getProfile();

    await this.storeSession(profile.iracing_cust_id.toString(), token);

    return token;
  }

  /**
   * Refreshes a token for the given refresh token.
   * @param {string} token - Stored refresh credential exchanged for a new access grant.
   * @returns {Promise<OAuthTokenResponse>} The complete grant response, including any rotated refresh credential.
   *
   * @throws {OAuthRefreshError} If the refresh request, response processing, or grant validation fails.
   */
  async refresh(token: string) {
    let response: Response;

    try {
      response = await oauth.refreshTokenGrantRequest(
        this.authorizationServer,
        this.authorizationClient,
        this.clientAuthorization,
        token,
      );
    } catch {
      throw OAuthRefreshError.boundaryFailure("REFRESH_REQUEST_FAILED");
    }

    try {
      const result = await oauth.processRefreshTokenResponse(
        this.authorizationServer,
        this.authorizationClient,
        response,
      );

      const refreshed = await parseProcessedTokenResponse(result);

      validateRefreshGrant(refreshed, token);

      return refreshed;
    } catch (error) {
      if (error instanceof oauth.ResponseBodyError) {
        throw OAuthRefreshError.from(error);
      }

      if (error instanceof OAuthRefreshError) {
        throw error;
      }

      throw OAuthRefreshError.boundaryFailure("REFRESH_RESPONSE_INVALID");
    }
  }

  /**
   * Makes a protected request on behalf of the provided `sessionId` against the iRacing API
   * as specified by `path`.
   *
   * This looks up a session for the given session ID, and forwards the access token to `oauth4webapi.protectedResourceRequest`.
   *
   * @param {string} sessionId — The id of the session to use for the request.
   * @param {string} method — The HTTP method for the request.
   * @param {string} path — The path for the request, relative to the iRacing API URL.
   * @param {ProtectedRequestOptions} request — Optional headers, body, and protocol controls for the request.
   * @returns {Promise<Response>} Resolves with a {@link !Response} instance. WWW-Authenticate HTTP Header challenges are
   *   rejected with {@link WWWAuthenticateChallengeError}.
   *
   * @throws {OAuthRefreshError} If the stored session must be refreshed and the refresh fails.
   * @throws {Error} If no session can be restored for the provided session ID.
   * @throws {Error} If the downstream protected request fails.
   */
  async makeProtectedRequest(
    sessionId: string,
    method: string,
    path: string,
    request: ProtectedRequestOptions = {},
  ) {
    const session = await this.restoreSessionForId(sessionId);

    if (session) {
      return this._makeProtectedRequest(session, method, path, request);
    }

    throw new SessionNotFoundError(sessionId);
  }

  /**
   * Makes a protected request on behalf of the provided session.
   *
   * This forwards the stored access token to `oauth4webapi.protectedResourceRequest`.
   *
   * @param {OAuthTokenResponse} session - The session to use for the request.
   * @param {string} method - The HTTP method for the request.
   * @param {string} path - The path for the request, relative to the iRacing API URL.
   * @param {ProtectedRequestOptions} request - Headers, body, and protocol options for this request.
   * @returns {Promise<Response>} Resolves with a {@link !Response} instance.
   * @throws {Error} If the protected resource request fails.
   */
  private async _makeProtectedRequest(
    session: OAuthTokenResponse,
    method: string,
    path: string,
    request: ProtectedRequestOptions = {},
  ) {
    return await oauth.protectedResourceRequest(
      session.access_token,
      method,
      new URL(path, "https://members-ng.iracing.com"),
      request.headers,
      request.body,
      request.options,
    );
  }

  /**
   * Reads a session from the configured session store.
   *
   * @param {string} sessionId - The session identifier to load.
   * @returns {Promise<OAuthTokenResponse | undefined>} The stored session, or `undefined` when no session exists.
   */
  private async getSession(sessionId: string) {
    try {
      return await this.sessionStore.get(sessionId);
    } catch (error) {
      if (error instanceof OAuthTokenDocumentError) {
        throw error;
      }

      throw OAuthRefreshError.boundaryFailure("SESSION_READ_FAILED");
    }
  }

  /**
   * Writes a session to the configured session store.
   *
   * @param {string} sessionId - The session identifier to persist.
   * @param {OAuthTokenResponse} session - The session payload to store.
   */
  private async storeSession(sessionId: string, session: OAuthTokenResponse) {
    await this.sessionStore.set(sessionId, session);
    this.failedRefreshWrites.delete(sessionId);
  }

  private assertGrantWasPersisted(
    sessionId: string,
    session: OAuthTokenResponse,
  ) {
    const failures = this.failedRefreshWrites.get(sessionId);

    if (failures?.candidates.has(grantFingerprint(session))) {
      throw OAuthRefreshError.unpersistedGrant();
    }
  }

  /**
   * Refreshes a stored session using its refresh token and persists the updated result.
   *
   * @param {string} sessionId - The session identifier to refresh.
   * @returns {Promise<OAuthTokenResponse>} The complete persisted session.
   * @throws {OAuthRefreshError} If the session cannot be renewed or a generic store operation fails.
   * @throws {OAuthTokenDocumentError} If the token-document store fails.
   */
  private async refreshSessionForSessionId(sessionId: string) {
    const session = await this.getSession(sessionId);

    if (!session) {
      throw OAuthRefreshError.sessionNotFound(sessionId);
    }

    // A delayed restoration may have read the old session before another
    // refresh finished. Recheck storage before using a single-use token.
    this.assertGrantWasPersisted(sessionId, session);

    if (!this.shouldRefreshAccessToken(session)) {
      return session;
    }

    if (!session.refresh_token) {
      throw OAuthRefreshError.missingRefreshToken(sessionId);
    }

    const fingerprint = tokenFingerprint(session.refresh_token);

    if (this.failedRefreshWrites.get(sessionId)?.consumed.has(fingerprint)) {
      throw OAuthRefreshError.boundaryFailure("REFRESH_TOKEN_CONSUMED");
    }

    const refreshed = await this.refresh(session.refresh_token);

    const candidate = grantFingerprint(refreshed);

    try {
      await this.storeSession(sessionId, refreshed);
    } catch (error) {
      const failures = this.failedRefreshWrites.get(sessionId) ?? {
        consumed: new Set<string>(),
        candidates: new Set<string>(),
      };

      failures.consumed.add(fingerprint);
      failures.candidates.add(candidate);
      this.failedRefreshWrites.set(sessionId, failures);

      if (error instanceof OAuthTokenDocumentError) {
        throw error;
      }

      throw OAuthRefreshError.boundaryFailure("SESSION_WRITE_FAILED");
    }

    return refreshed;
  }

  /**
   * Decodes an access token into its header and payload structure.
   *
   * This validates the token shape, but does not verify the token signature.
   *
   * @throws {Error} If the token is not a valid JWT or does not match the expected access-token schema.
   * @param {string} accessToken - JWT whose decoded claims are checked by this operation.
   * @returns {import("@iracing-data/oauth-schema").OAuthJWTAccessToken} Structurally validated JWT header and payload without signature verification.
   */
  parseAccessToken(accessToken: string) {
    return decodeAccessToken(accessToken);
  }

  private shouldRefreshAccessToken(session: OAuthTokenResponse) {
    try {
      return isAccessTokenExpired(
        session.access_token,
        session.refresh_token ? this.earlyRefreshWindowMs : 0,
      );
    } catch {
      throw OAuthRefreshError.boundaryFailure("INVALID_STORED_ACCESS_TOKEN");
    }
  }

  /**
   * Restores a session, refreshing at expiry or within the configured early window for renewable grants.
   *
   * @param {string} sessionId - The session identifier to load.
   * @returns {Promise<OAuthTokenResponse | undefined>} The stored session, or `undefined` when no session exists.
   * @throws {OAuthRefreshError} If the grant cannot be restored or refreshed, or a generic store operation fails.
   * @throws {OAuthTokenDocumentError} If the token-document store fails.
   */
  async restoreSessionForId(
    sessionId: string,
  ): Promise<OAuthTokenResponse | undefined> {
    const session = await this.getSession(sessionId);

    const pendingRefresh = this.sessionRefreshes.get(sessionId);

    if (pendingRefresh) {
      return await pendingRefresh;
    }

    if (!session) {
      return undefined;
    }

    this.assertGrantWasPersisted(sessionId, session);

    if (!this.shouldRefreshAccessToken(session)) {
      return session;
    }

    const refresh = this.refreshSessionForSessionId(sessionId).finally(() => {
      this.sessionRefreshes.delete(sessionId);
    });

    this.sessionRefreshes.set(sessionId, refresh);

    return await refresh;
  }

  /**
   * Verifies an access token signature and then performs structural and claims validation.
   *
   * This checks signature validity, expiration, issuer, audience, scope, and claim consistency.
   *
   * @throws {Error} If the token cannot be verified before validation.
   * @throws {Error} If the token is expired or its time-based claims are inconsistent.
   * @throws {Error} If the issuer, client id, audience, environment, or required scopes do not match.
   * @param {string} accessToken - JWT whose decoded claims are checked by this operation.
   * @param {Omit< AccessTokenValidationOptions, "issuer" | "clientId" | "requiredScopes" >} options - Additional environment, clock, and skew constraints beyond the client registration.
   * @returns {Promise<import("@iracing-data/oauth-schema").OAuthJWTAccessToken>} Signature-verified JWT header and payload satisfying registration and caller constraints.
   */
  async validateAccessToken(
    accessToken: string,
    options: Omit<
      AccessTokenValidationOptions,
      "issuer" | "clientId" | "requiredScopes"
    > = {},
  ) {
    return await validateDecodedAccessToken(accessToken, {
      ...options,
      issuer: this.clientMetadata.issuer,
      clientId: this.clientMetadata.clientId,
      requiredScopes: this.clientMetadata.scopes,
    });
  }
}

export type { OAuthTokenResponse };

/** @deprecated Use OAuthTokenResponse instead. */
// eslint-disable-next-line @typescript-eslint/no-deprecated -- Preserve the historical public re-export; consumers can migrate independently.
export type { IRacingOAuthTokenResponse } from "@iracing-data/oauth-schema";

/** Optional headers, body, and protocol controls for one protected resource request. */
export interface ProtectedRequestOptions {
  /** Additional headers forwarded to the protected resource request. */
  headers?: Headers;

  /** Optional body forwarded to the protected resource request. */
  body?: oauth.ProtectedResourceRequestBody;

  /** Protocol controls forwarded to the protected resource request. */
  options?: oauth.ProtectedResourceRequestOptions;
}
