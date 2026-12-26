import { Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import type { AuthenticatedRequest } from './auth.middleware';

/**
 * Activity log: one row for every successful change made by a logged-in user.
 * Rows are buffered and written with one bulk insert, so a save never waits for the log.
 * A crash can lose the last few seconds: this is an activity feed, not a legal audit trail.
 */

const FLUSH_MS = 5000;
const FLUSH_AT = 100;
const MAX_BUFFER = 2000;
const MAX_DETAILS = 4000;

const METHODS: Record<string, string> = { POST: 'CREATE', PUT: 'UPDATE', PATCH: 'UPDATE', DELETE: 'DELETE' };
// Not data changes: login, file upload plumbing, and reads that happen to be sent as POST
const SKIP = /authenticate|presign|upload|attachments|\/candidates?\/history$|\/preview$/i;
const SECRET = /pass|token|secret|otp|mpin/i;

const LABELS: [string, RegExp, string][] = [
  ['POST', /^\/pms\/projects\/[^/]+\/actuals$/, 'Actual entry added'],
  ['PATCH', /^\/pms\/actuals\//, 'Actual entry updated'],
  ['DELETE', /^\/pms\/actuals\//, 'Actual entry deleted'],
  ['POST', /^\/pms\/projects\/[^/]+\/executions$/, 'Execution entry added'],
  ['PATCH', /^\/pms\/executions\//, 'Execution entry updated'],
  ['DELETE', /^\/pms\/executions\//, 'Execution entry deleted'],
  ['POST', /^\/pms\/projects\/[^/]+\/rm-bills$/, 'Sent for payment (bill created)'],
  ['PATCH', /^\/pms\/rm-bills\//, 'Bill updated'],
  ['DELETE', /^\/pms\/rm-bills\//, 'Bill deleted'],
  ['PATCH', /^\/pms\/projects\/[^/]+\/budget$/, 'Project budget set'],
  ['POST', /^\/pms\/bill-payments$/, 'Bill payment recorded'],
  ['POST', /^\/pms\/bill-payments\/[^/]+\/cancel$/, 'Bill payment cancelled'],
];

/** Money screens: keep old -> new values, and what was deleted. Costs one extra read per edit or delete. */
const DIFF: [RegExp, (key: string) => Promise<any>][] = [
  [/^\/pms\/actuals\/([^/]+)$/, (k) => findEntry(prisma.pMSProjectActual, k)],
  [/^\/pms\/executions\/([^/]+)$/, (k) => findEntry(prisma.pMSProjectExecution, k)],
  [/^\/pms\/rm-bills\/([^/]+)$/, (k) => prisma.pMSRMBill.findFirst({
    where: /^\d+$/.test(k) ? { id: BigInt(k) } : { calculations: { path: ['__bill', 'id'], equals: k } },
  })],
];

async function findEntry(table: any, key: string) {
  const row = await table.findFirst({ where: { entry_id: key } });
  if (row || !/^\d+$/.test(key)) return row;
  return table.findFirst({ where: { id: BigInt(key) } });
}

interface Row {
  created_at: Date;
  user_id: string;
  role: string;
  module: string;
  action: string;
  label: string;
  record_ref: string | null;
  page: string | null;
  details: any;
}

let buffer: Row[] = [];

export async function flushActivityLog(): Promise<void> {
  if (!buffer.length) return;
  const rows = buffer;
  buffer = [];
  try {
    await prisma.activityLog.createMany({ data: rows });
  } catch (e) {
    console.error(`⚠️ Activity log: ${rows.length} rows not saved:`, (e as Error).message);
  }
}
setInterval(flushActivityLog, FLUSH_MS).unref();

/** Plain JSON copy without secrets or embedded files. */
function clean(value: any, depth = 0): any {
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return '[file]';
    return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toJSON === 'function') return clean(value.toJSON(), depth);
  if (depth > 5) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => clean(v, depth + 1));
    return value.length > 20 ? [...items, `+${value.length - 20} more`] : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, SECRET.test(k) ? '[hidden]' : clean(v, depth + 1)]),
  );
}

/** Changed fields only, as { "data.actual.length": { old, new } }. */
export function diff(before: any, after: any, path = '', out: Record<string, any> = {}) {
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  const isObj = (v: any) => v && typeof v === 'object' && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (k !== 'updated_at') diff(before[k], after[k], path ? `${path}.${k}` : k, out);
    }
  } else {
    out[path] = { old: before ?? null, new: after ?? null };
  }
  return out;
}

function fit(details: any) {
  const text = JSON.stringify(details);
  return text.length <= MAX_DETAILS ? details : { truncated: text.slice(0, MAX_DETAILS) };
}

export async function activityLog(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const action = METHODS[req.method];
  const path = req.path.replace(/\/+$/, '');
  if (!action || SKIP.test(path)) return next();

  const method = req.method;
  const [, segment = 'other', ...rest] = path.split('/');
  const module = segment === 'hrfms' ? 'hr' : segment;

  let before: any = null;
  const match = (method === 'PATCH' || method === 'DELETE') && req.user ? DIFF.find(([re]) => re.test(path)) : undefined;
  if (match) {
    try {
      before = await match[1](decodeURIComponent(path.match(match[0])![1]));
    } catch {
      before = null; // the log must never block the change itself
    }
  }

  let response: any;
  const json = res.json.bind(res);
  res.json = (body: any) => {
    response = body;
    return json(body);
  };

  res.on('finish', () => {
    // req.user is read here: some routes authenticate after this middleware
    if (!req.user || res.statusCode >= 400 || buffer.length >= MAX_BUFFER) return;
    try {
      const known = LABELS.find(([m, re]) => m === method && re.test(path));
      const entity = rest.find((p) => !/\d/.test(p)) || module;
      const data = response?.data;
      const changes = method === 'PATCH' && before && data ? diff(clean(before), clean(data)) : null;
      const deleted = method === 'DELETE' && before ? clean(before) : null;
      const ref = [...rest].reverse().find((p) => /\d/.test(p)) ?? data?.id ?? null;
      const page = req.headers['x-page'];

      buffer.push({
        created_at: new Date(),
        user_id: String(req.user.id),
        role: req.user.role,
        module,
        action,
        label: known ? known[2] : `${entity.replace(/[-_]/g, ' ')} ${action.toLowerCase()}d`,
        record_ref: ref === null ? null : String(ref),
        page: typeof page === 'string' ? page.slice(0, 200) : null,
        details: fit(changes ? { changes } : deleted ? { deleted } : { sent: clean(req.body ?? {}) }),
      });
      if (buffer.length >= FLUSH_AT) void flushActivityLog();
    } catch (e) {
      console.error('⚠️ Activity log:', (e as Error).message);
    }
  });

  next();
}
