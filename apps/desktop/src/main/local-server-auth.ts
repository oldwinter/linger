import { randomBytes } from "node:crypto";
import path from "node:path";

import {
  LocalIdentityError,
  localSessionProof,
  proveLocalIdentity,
  readLocalLogin,
} from "@linger/local-installation/account";

export interface SetCookie {
  readonly name: string;
  readonly value: string;
  readonly path?: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: "lax" | "strict" | "no_restriction";
  // Seconds since the epoch; absent for a session cookie.
  readonly expirationDate?: number;
}

export const parseSetCookie = (header: string): SetCookie | undefined => {
  const [pair = "", ...attributes] = header.split(";");
  const split = pair.indexOf("=");
  if (split <= 0) return undefined;
  const cookie: {
    -readonly [K in keyof SetCookie]: SetCookie[K];
  } = {
    name: pair.slice(0, split).trim(),
    value: pair.slice(split + 1).trim(),
    httpOnly: false,
    secure: false,
  };
  for (const attribute of attributes) {
    const [key = "", ...rest] = attribute.split("=");
    const value = rest.join("=").trim();
    switch (key.trim().toLowerCase()) {
      case "path":
        cookie.path = value;
        break;
      case "httponly":
        cookie.httpOnly = true;
        break;
      case "secure":
        cookie.secure = true;
        break;
      case "samesite":
        cookie.sameSite =
          value.toLowerCase() === "none"
            ? "no_restriction"
            : value.toLowerCase() === "strict"
              ? "strict"
              : "lax";
        break;
      case "max-age":
        cookie.expirationDate = Date.now() / 1000 + Number(value);
        break;
      case "expires":
        cookie.expirationDate ??= Date.parse(value) / 1000;
        break;
    }
  }
  return cookie;
};

export interface LocalAccount {
  readonly email: string;
  readonly password: string;
  // The private local-account.json it came from.
  readonly file: string;
}

// Reads an instance's owner account; a missing file says where it should be.
export async function readLocalAccount(root: string): Promise<LocalAccount> {
  try {
    return await readLocalLogin({ root });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(
      `The account file of LingerX on this computer is missing (${path.join(root, "local-account.json")}).`,
      { cause: error },
    );
  }
}

// A sign-in the local server answered with an error status.
export class SignInRejectedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Signing in to LingerX failed (${status})`);
    this.name = "SignInRejectedError";
    this.status = status;
  }
}

// What a person can do about a failed sign-in with this computer's account.
export const signInFailure = (
  error: unknown,
  mode: "password" | "local-identity" = "password",
): string => {
  if (error instanceof SignInRejectedError && error.status === 401)
    return mode === "local-identity"
      ? "Could not verify this computer's session with Linger. Log in with your email and password."
      : "The saved password no longer works. Log in with your email and password.";
  // fetch rejects with a TypeError when nothing answers, and with a
  // TimeoutError or AbortError when the answer takes too long. What answers
  // without proving it is this installation's server is not Linger either.
  if (
    error instanceof LocalServerUnverifiedError ||
    error instanceof TypeError ||
    (error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError"))
  )
    return "LingerX on this computer is not responding.";
  return error instanceof Error ? error.message : String(error);
};

// The installed server as the desktop checks it: the origin the window
// uses, TeamHub's own loopback address and the key only TeamHub and this
// computer's account hold.
export interface LocalServerIdentity {
  readonly origin: string;
  readonly teamhub: string;
  readonly key: Uint8Array;
}

// The installed server did not prove it is this installation's.
export class LocalServerUnverifiedError extends Error {
  // Says what failed, never with what.
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super("LingerX on this computer is not responding.", options);
    this.name = "LocalServerUnverifiedError";
    this.reason = reason;
  }
}

export const unverifiedReason = (error: unknown): string =>
  error instanceof LocalServerUnverifiedError
    ? error.reason
    : error instanceof Error
      ? error.name
      : "unknown";

export const LOCAL_IDENTITY_TIMEOUT_MS = 5_000;

// Asks TeamHub to prove it holds this installation's identity key. The
// challenge goes to TeamHub's own port: a program on the web port could
// pass it on to a TeamHub still running, but whatever answers on TeamHub's
// port and holds the key is TeamHub.
export const proveLocalServer = async (
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
  timeoutMs = LOCAL_IDENTITY_TIMEOUT_MS,
): Promise<void> => {
  try {
    await proveLocalIdentity({
      url: new URL("/v0/local/identity", server.teamhub),
      origin: server.origin,
      key: server.key,
      signal: AbortSignal.timeout(timeoutMs),
      fetch: fetcher,
    });
  } catch (error) {
    if (error instanceof LocalIdentityError)
      throw new LocalServerUnverifiedError(error.reason, {
        cause: error.cause,
      });
    throw error;
  }
};

interface LocalSessionResponse {
  readonly cookies: readonly SetCookie[];
  readonly cookieHeader: string;
  readonly email?: string;
}

async function requestLocalSession(
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
): Promise<LocalSessionResponse> {
  await proveLocalServer(server, fetcher);
  const nonce = randomBytes(32).toString("base64url");
  const timestamp = Math.floor(Date.now() / 1000);
  const proof = localSessionProof(
    server.key,
    nonce,
    timestamp,
    server.origin,
  ).toString("base64url");
  const response = await fetcher(new URL("/v0/local/session", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ nonce, timestamp, proof }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SignInRejectedError(response.status);
  }
  const cookies = response.headers
    .getSetCookie()
    .map(parseSetCookie)
    .filter((cookie) => cookie !== undefined);
  const cookieHeader = cookies
    .flatMap((entry) => (entry.value ? [`${entry.name}=${entry.value}`] : []))
    .join("; ");
  let email: string | undefined;
  try {
    const payload = (await response.json()) as {
      identity?: { account?: { email?: unknown } };
    } | null;
    const candidate = payload?.identity?.account?.email;
    if (typeof candidate === "string" && candidate) {
      email = candidate;
    }
  } catch {
    // Older or minimal test fixtures may return an empty body.
  }
  return { cookies, cookieHeader, email };
}

// Signs in to the local server using the installation's shared identity key
// (POST /v0/local/session) without reading or transmitting the owner password.
export async function signInWithLocalIdentity(
  server: LocalServerIdentity,
  setCookie: (cookie: SetCookie) => Promise<void>,
  fetcher: typeof fetch = fetch,
): Promise<{ readonly email?: string }> {
  const { cookies, email } = await requestLocalSession(server, fetcher);
  if (!cookies.length) throw new Error("Signing in to Linger failed");
  for (const cookie of cookies) await setCookie(cookie);
  return { email };
}

// Mints a dedicated owner session cookie via POST /v0/local/session after
// proving TeamHub holds this installation's identity key for server.origin.
export async function mintLocalIdentitySessionCookie(
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
  const { cookies } = await requestLocalSession(server, fetcher);
  const sessionCookie = cookies.find(
    (cookie) => cookie.name === "teamhub_session" && cookie.value.length > 0,
  );
  return sessionCookie?.value;
}

// Queries the verified local TeamHub server for its current owner email using
// a short-lived local-identity session and immediately revokes that session.
export async function fetchLocalOwnerEmail(
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
  let session: LocalSessionResponse;
  try {
    session = await requestLocalSession(server, fetcher);
  } catch (error) {
    if (error instanceof SignInRejectedError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
  if (session.cookieHeader) {
    await fetcher(new URL("/v0/auth/logout", server.teamhub), {
      method: "POST",
      headers: {
        accept: "application/json",
        origin: server.origin,
        cookie: session.cookieHeader,
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    })
      .then((res) => res.body?.cancel())
      .catch(() => undefined);
  }
  return session.email;
}

// Signs in to the local server with its owner and hands the session cookies
// to the app's web session; the password is never stored, and is sent only
// after the server proved it is this installation's TeamHub. Both requests
// go to TeamHub's own loopback port, the cookies to the window's origin.
export const signInWithPassword = async (
  server: LocalServerIdentity,
  email: string,
  password: string,
  setCookie: (cookie: SetCookie) => Promise<void>,
  fetcher: typeof fetch = fetch,
): Promise<void> => {
  await proveLocalServer(server, fetcher);
  const response = await fetcher(new URL("/v0/auth/login", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ identifier: email, password }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new SignInRejectedError(response.status);
  const cookies = response.headers
    .getSetCookie()
    .map(parseSetCookie)
    .filter((cookie) => cookie !== undefined);
  if (!cookies.length) throw new Error("Signing in to LingerX failed");
  for (const cookie of cookies) await setCookie(cookie);
};

// Confirms that the installed TeamHub server accepts `email` and `password`
// before updating local-account.json after a Web settings password change, and
// immediately logs out the throwaway verification session.
export async function verifyLocalPassword(
  server: LocalServerIdentity,
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await proveLocalServer(server, fetcher);
  const response = await fetcher(new URL("/v0/auth/login", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ identifier: email, password }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new SignInRejectedError(response.status);
  const cookie = response.headers
    .getSetCookie()
    .flatMap((header) => {
      const entry = parseSetCookie(header);
      return entry?.value ? [`${entry.name}=${entry.value}`] : [];
    })
    .join("; ");
  if (cookie) {
    await fetcher(new URL("/v0/auth/logout", server.teamhub), {
      method: "POST",
      headers: { accept: "application/json", origin: server.origin, cookie },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
      .then((logout) => logout.body?.cancel())
      .catch(() => undefined);
  }
}

// A password change TeamHub refused, with what the person can do about it.
export class PasswordChangeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PasswordChangeError";
    this.status = status;
  }
}

// Changes the owner's password on the installed server: once the server
// proved it is this installation's TeamHub, a sign-in with the current
// password opens a session of its own (the app's web session is left
// alone), that session changes the password (POST /v0/account/password,
// which revokes every other session) and then logs out. Both passwords go
// only to TeamHub's own loopback port.
export const changeOwnerPassword = async (
  server: LocalServerIdentity,
  email: string,
  current: string,
  next: string,
  fetcher: typeof fetch = fetch,
): Promise<void> => {
  await proveLocalServer(server, fetcher);
  const post = (route: string, body?: unknown, cookie?: string) =>
    fetcher(new URL(route, server.teamhub), {
      method: "POST",
      headers: {
        accept: "application/json",
        origin: server.origin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  const login = await post("/v0/auth/login", {
    identifier: email,
    password: current,
  });
  await login.body?.cancel();
  if (!login.ok) throw new SignInRejectedError(login.status);
  const cookie = login.headers
    .getSetCookie()
    .flatMap((header) => {
      const entry = parseSetCookie(header);
      return entry?.value ? [`${entry.name}=${entry.value}`] : [];
    })
    .join("; ");
  if (!cookie) throw new Error("Signing in to Linger failed");
  try {
    const answer = await post(
      "/v0/account/password",
      { current_password: current, new_password: next },
      cookie,
    );
    if (answer.status === 204) {
      await answer.body?.cancel().catch(() => undefined);
      return;
    }
    let code: unknown;
    try {
      code = ((await answer.json()) as { error?: { code?: unknown } })?.error
        ?.code;
    } catch {
      code = undefined;
    }
    throw new PasswordChangeError(
      answer.status,
      answer.status === 400 && code === "INVALID_CURRENT_PASSWORD"
        ? "The saved password no longer works. Log in with your email and password."
        : answer.status === 400
          ? "Use 8–256 characters without control characters."
          : answer.status === 429
            ? "Too many password changes. Try again in a few minutes."
            : answer.status === 401
              ? "The saved password no longer works. Log in with your email and password."
              : `Couldn't change the password (${answer.status}).`,
    );
  } finally {
    // The session opened for the change is not kept.
    await post("/v0/auth/logout", undefined, cookie)
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
  }
};
