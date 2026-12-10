// Internal provenance shared by the server entry point and bearer authentication. Not a package export.
import type { AuthInfo } from './mcp-types';

import type { ClerkAuthInfo } from './server';

/**
 * Whether `authInfo` came from `toClerkAuthInfo` or the bearer authenticator's metadata copy of it, so its `clientId`
 * and `extra.userId` are Clerk ids. Private object provenance is required: a hand-built or externally copied object
 * with `extra.verifiedBy: 'clerk'` is not trusted. This does not verify a token; `toClerkAuthInfo` takes an already
 * verified and audience-checked Clerk auth object.
 */
export function isClerkAuthInfo(authInfo: AuthInfo | undefined): authInfo is ClerkAuthInfo {
  if (!authInfo || !hasClerkVerification(authInfo)) return false;
  const userId = authInfo.extra?.userId;
  return authInfo.extra?.verifiedBy === 'clerk' && typeof userId === 'string' && userId !== '';
}

const clerkVerified = new WeakSet<AuthInfo>();

/**
 * Records an auth object created by `toClerkAuthInfo`, without adding any public fields.
 */
export function markClerkVerified<T extends AuthInfo>(authInfo: T): T {
  clerkVerified.add(authInfo);
  return authInfo;
}

/**
 * Whether this exact auth object was created by Clerk conversion or copied by our bearer authenticator.
 */
export function hasClerkVerification(authInfo: AuthInfo): boolean {
  return clerkVerified.has(authInfo);
}

/**
 * Carries provenance across the library's metadata copy, but never promotes an unverified source.
 */
export function copyClerkVerification<T extends AuthInfo>(source: AuthInfo, copy: T): T {
  if (hasClerkVerification(source)) markClerkVerified(copy);
  return copy;
}
