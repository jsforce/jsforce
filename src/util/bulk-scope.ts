import { HttpResponse } from '../types';

/**
 * Bulk API 1.0, Bulk API 2.0 and Tooling Bulk reject a token that lacks the
 * `bulk_api` OAuth scope at v69.0+. Today the
 * response reuses the expired-session codes (400 `InvalidSessionId` on 1.0,
 * 401 `INVALID_SESSION_ID` on 2.0) with the message "The bulk_api scope is
 * required to access the Bulk API at version 69.0 and later.", so only the
 * message tells it apart from an expired session.
 *
 * The match is deliberately loose (any status, case-insensitive, the scope name
 * plus the word "scope") so it keeps working if the server moves to a 403, a new
 * error code, or rewords the message. A reworded 401 must not fall back into the
 * expired-session refresh loop.
 */
export function isBulkScopeError(response: HttpResponse): boolean {
  if (typeof response.body !== 'string') {
    return false;
  }
  const body = response.body.toLowerCase();
  return body.includes('bulk_api') && body.includes('scope');
}
