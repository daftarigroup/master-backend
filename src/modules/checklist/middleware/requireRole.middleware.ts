import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../../middleware/auth.middleware';
import { ApiError } from '../../../utils/ApiError';
import type { PageGuardedRequest } from '../../../middleware/pageAccess';

export type ChecklistRole = 'SUPER_ADMIN' | 'ADMIN' | 'USER' | 'HO';

export const requireRole = (...roles: ChecklistRole[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new ApiError(401, 'Unauthorized: login required'));
    }
    const role = req.user.role as ChecklistRole;
    // An EDIT tick on the page is the authority for its actions. Deleting still needs the listed role, and Head Office
    // keeps its own limits.
    if ((req as PageGuardedRequest).pageEditGranted && req.method !== 'DELETE' && role !== 'HO') {
      return next();
    }
    // HO can do whatever a USER can; anything beyond that must list 'HO' explicitly.
    if (!roles.includes(role) && !(role === 'HO' && roles.includes('USER'))) {
      return next(new ApiError(403, 'Forbidden: insufficient role'));
    }
    next();
  };
};
