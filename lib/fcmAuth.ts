/**
 * lib/fcmAuth.ts — FCM HTTP v1 auth: service-account JSON -> RS256 JWT ->
 * OAuth2 access token (cached until near-expiry). The legacy server key
 * (FIREBASE_SERVER_KEY) is deprecated by Google; HTTP v1 needs this exchange.
 *
 * Env: FIREBASE_SERVICE_ACCOUNT = the FULL service-account JSON as a string
 * (Firebase console -> Project settings -> Service accounts -> Generate new
 * private key). The project_id comes from the JSON itself.
 */

import crypto from "node:crypto";

interface ServiceAccount {
  project_id?: string;
  client_email?: string;
  private_key?: string;
}

export interface FcmAuthParts {
  projectId: string;
  clientEmail: string;
}

/** Parse + validate the env JSON without touching the network. */
export function readServiceAccount(raw: string | undefined): { parts: FcmAuthParts; privateKey: string } | null {
  if (!raw) return null;
  let sa: ServiceAccount;
  try {
    sa = JSON.parse(raw) as ServiceAccount;
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON");
  }
  if (!sa.client_email || !sa.private_key || !sa.project_id) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT JSON is missing client_email / private_key / project_id");
  }
  return { parts: { projectId: sa.project_id, clientEmail: sa.client_email }, privateKey: sa.private_key.replace(/\\n/g, "\n") };
}

let cached: { token: string; expiresAt: number } | null = null;

/** Test hook: drop the cached token so each test exercises the exchange. */
export function resetFcmAuthForTests(): void {
  cached = null;
}

/** Build the RS256 JWT for the token exchange (exported for tests). */
export function buildJwt(clientEmail: string, privateKey: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat,
    exp: iat + 3600,
  };
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64(header)}.${b64(claims)}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  const sig = signer.sign(privateKey).toString("base64url");
  return `${unsigned}.${sig}`;
}

/**
 * OAuth2 access token for the FCM HTTP v1 API. Returns null when no service
 * account is configured (the caller then uses its legacy/simulated path).
 * Throws with a precise message when configured but broken.
 */
export async function getAccessToken(now = Date.now()): Promise<string | null> {
  const sa = readServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!sa) return null;
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;

  const jwt = buildJwt(sa.parts.clientEmail, sa.privateKey, now);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 160);
    throw new Error(`FCM OAuth token exchange failed: HTTP ${res.status} ${text}`);
  }
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error("FCM OAuth token exchange returned no access_token");
  cached = { token: json.access_token, expiresAt: now + (json.expires_in ?? 3600) * 1000 };
  return cached.token;
}
