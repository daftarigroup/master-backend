import { AuthenticatedRequest } from '../middleware/auth.middleware';
import { pageMode } from '../middleware/pageAccess';

export interface UserAuthContext {
  userId: bigint | null;
  role: string;
  permittedFirms: bigint[];
  /** page_access of the caller (set by pageGuard) */
  pageAccess?: unknown;
}

/** Super admin, or EDIT ticked on one of these pages. */
export function hasEditTick(ctx: UserAuthContext, ...pages: string[]): boolean {
  return ctx.role === 'SUPER_ADMIN' || pages.some((p) => pageMode(ctx.pageAccess, p) === 'EDIT');
}

export function currentUserId(req: AuthenticatedRequest): bigint | null {
  if (!req.user?.id) return null;
  try {
    return BigInt(req.user.id);
  } catch {
    return null;
  }
}

export function currentUserContext(req: AuthenticatedRequest): UserAuthContext {
  const userId = currentUserId(req);
  const role = req.user?.role || 'USER';
  const rawFirms = req.user?.permittedFirms || [];
  const permittedFirms = rawFirms
    .filter((f) => /^\d+$/.test(String(f)))
    .map((f) => BigInt(f));

  return {
    userId,
    role,
    permittedFirms,
    pageAccess: (req as { pageAccess?: unknown }).pageAccess,
  };
}
