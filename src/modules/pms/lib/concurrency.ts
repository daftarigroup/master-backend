import { ApiError } from '../../../utils/ApiError';

/** Reads the version stamp a client sends (x-expected-updated-at). Missing = legacy client, no check. */
export function parseExpected(raw?: string | null): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('x-expected-updated-at must be an ISO date');
  return d;
}

/** 409 telling the client its copy is out of date and what the current version is. */
export function staleError(what: string, current?: Date | string | null): ApiError {
  return new ApiError(409, `${what} was changed by someone else. Reload it and try again.`, [
    { code: 'STALE', current_updated_at: current ? new Date(current).toISOString() : null },
  ]);
}
