import { Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { ApiError } from '../utils/ApiError';
import type { AuthenticatedRequest } from './auth.middleware';

/**
 * The server side of the Manage Users page ticks. SUPER_ADMIN may do everything; everyone else (ADMIN included) needs:
 *   - a change (POST/PUT/PATCH/DELETE): EDIT on one of the pages that makes that change;
 *   - a read: any tick in the module, only where READ rules say so (other reads are shared lookups: login is enough).
 * page_access is read from the database on every request, so a change in Manage Users applies at once.
 */

export interface PageGuardedRequest extends AuthenticatedRequest {
  /** Set when a change was allowed because the caller has EDIT on its page. */
  pageEditGranted?: boolean;
  /** The caller's page_access, read from the database for this request. */
  pageAccess?: unknown;
}

async function ownEmployee(userId: string) {
  return prisma.employee.findFirst({ where: { user_id: BigInt(userId) }, select: { id: true, employee_id: true } });
}

async function isOwnEmployee(userId: string, wanted: string): Promise<boolean> {
  const emp = await ownEmployee(userId);
  return !!emp && (emp.employee_id === wanted || String(emp.id) === wanted);
}

/**
 * Whose attendance the caller may see: null = everyone's (super admin, or the Daily Attendance / Salary tick),
 * otherwise their own employee id only.
 */
export async function attendanceOwnerOnly(req: PageGuardedRequest): Promise<string | null> {
  if (req.user?.role === 'SUPER_ADMIN') return null;
  if (['hr_attendance', 'hr_salary'].some((p) => pageMode(req.pageAccess, p))) return null;
  const emp = req.user && /^\d+$/.test(String(req.user.id)) ? await ownEmployee(String(req.user.id)) : null;
  return emp?.employee_id ?? '__none__';
}

/** Project ids the caller is limited to for list filtering; null = all projects (super admin, head office). */
export function limitedFirmIds(req: PageGuardedRequest): bigint[] | null {
  const role = req.user?.role;
  if (!req.user || role === 'SUPER_ADMIN' || role === 'HO') return null;
  return (req.user.permittedFirms || []).filter((f) => /^\d+$/.test(String(f))).map((f) => BigInt(f));
}

type Mode = 'VIEW' | 'EDIT';
type Rule = [RegExp, string[]];

export function pageMode(pageAccess: unknown, pageId: string): Mode | null {
  let access: any = pageAccess;
  if (typeof access === 'string') {
    try {
      access = JSON.parse(access);
    } catch {
      return null;
    }
  }
  const raw = access && typeof access === 'object' ? access[pageId] : undefined;
  const value = raw && typeof raw === 'object' ? raw.mode : raw;
  if (value === true) return 'EDIT';
  const mode = String(value ?? '').toUpperCase();
  return mode === 'EDIT' || mode === 'VIEW' ? mode : null;
}

const STORE_FLOW = [
  'create_indent', 'indent_approval', 'vendor_rates', 'technical_approval', 'management_approval', 'pending_po', 'create_po',
  'po_history', 'create_enquiry', 'orders_view', 'transport_log_book', 'store_in', 'hod_check', 'grn_rejection',
  'bill_not_received', 'make_payment', 'freight_payment', 'debit_note', 'audit_data', 'tally_entry', 'pc_report',
  'inventory', 'store_issue', 'store_issue_asset', 'store_issue_maintenance', 'store_issue_return', 'store_data',
];
const MASTER_TABLES =
  /^\/entity\/(company|firm|department|group_head|uom|item|vendors|area_of_use|contractor_details|site_engineer_details|site_location_details|terms_and_condition|default_po_terms|master)(\/|$)/;

const WORK_ORDERS = ['maint_work_orders', 'maint_pending'];
const MACHINES = ['maint_machines', 'maint_add_machine', 'asset_all', 'asset_equipment', 'asset_onboarding'];
const PMS = [
  'pms_projects', 'pms_create_indent', 'pms_indent_approval', 'pms_vendor_rate', 'pms_rate_approval', 'pms_po', 'pms_final_approval',
  'pms_drawings', 'pms_execution', 'pms_billing', 'pms_sub_billing', 'pms_documents', 'pms_share_logs',
];

// First matching rule wins. A module's last rule is its catch-all, so a new route is never left open by accident.
const WRITE_RULES: Record<string, Rule[]> = {
  store: [
    [/^\/entity\/holiday(\/|$)/, ['holidays']],
    [/^\/entity\/working_day_calendar(\/|$)/, ['working_calendar']],
    // masters can also be added inline from the indent / PO screens
    [MASTER_TABLES, ['master_registry', 'create_indent', 'create_po', 'create_enquiry', 'vendor_rates']],
    [/^\/items\/save$/, ['master_registry', 'create_indent', 'create_po', 'create_enquiry', 'vendor_rates']],
    // indents: one rule per stage
    [/^\/indents\/[^/]+\/approval$/, ['indent_approval']],
    [/^\/indents\/[^/]+\/specifications$/, ['create_indent', 'indent_approval']],
    [/^\/indents\/number\/[^/]+\/vendor-selection$/, ['vendor_rates', 'technical_approval', 'management_approval']],
    [/^\/indents\/number\/[^/]+\/hod-approval$/, ['hod_check']],
    [/^\/indents\/number\/[^/]+\/(po-creation|payment-terms)$/, ['create_po', 'pending_po']],
    [/^\/indents\/number\/[^/]+\/store-out-approval$/, ['store_out', 'store_issue']],
    [/^\/indents/, ['create_indent', 'indent_approval']],
    [/^\/entity\/indent(\/|$)/, ['create_indent', 'indent_approval', 'vendor_rates', 'technical_approval', 'management_approval', 'pending_po', 'create_po', 'po_history', 'orders_view']],
    // purchase orders and quotations
    [/^\/(po\/|entity\/po_master|stage-reset\/po)/, ['create_po', 'pending_po', 'po_history', 'make_payment']],
    [/^\/entity\/quotation_history/, ['create_enquiry', 'vendor_rates']],
    // lifting and receiving
    [/^\/stage-reset\/lifting/, ['orders_view']],
    [/^\/(entity\/store_in|stage-reset\/store-in)/, ['orders_view', 'transport_log_book', 'store_in', 'hod_check', 'grn_rejection', 'bill_not_received', 'debit_note', 'audit_data', 'tally_entry', 'pc_report', 'freight_payment', 'inventory']],
    [/^\/(entity\/fullkitting|stage-reset\/fullkitting)/, ['freight_payment', 'transport_log_book', 'orders_view', 'store_in', 'hod_check']],
    [/^\/(entity\/tally_entry|stage-reset\/tally-entry)/, ['tally_entry', 'audit_data', 'store_in', 'hod_check']],
    [/^\/entity\/pc_report/, ['pc_report']],
    // money
    [/^\/(entity\/payment|stage-reset\/payments)/, ['make_payment', 'freight_payment', 'po_history', 'pending_po', 'hod_check']],
    // stock and issues
    [/^\/(entity\/issue|stage-reset\/issue|issue-permanent)/, ['store_issue', 'store_issue_asset', 'store_issue_maintenance', 'store_issue_return', 'store_data', 'inventory']],
    [/^\/entity\/stock_transfers/, ['inventory', 'master_registry']],
    [/^\/entity\/inventory/, ['inventory', 'create_indent', 'store_issue', 'store_issue_asset', 'store_issue_maintenance', 'store_issue_return', 'store_in', 'master_registry']],
    [/./, [...STORE_FLOW, 'master_registry']],
  ],
  'petty-cash': [
    [/^\/expenses\/[^/]+\/status$/, ['petty_cash_entries', 'petty_cash_dash']],
    [/^\/(credits|expenses)/, ['petty_cash_entries']],
    [/^\/settings/, ['petty_cash_settings']],
    [/^\/project-master/, ['petty_cash_settings', 'master_registry']],
    [/./, ['petty_cash_entries', 'petty_cash_settings']],
  ],
  document: [
    [/^\/subscriptions\/[^/]+\/approval$/, ['doc_sub_approval']],
    [/^\/subscriptions\/[^/]+\/payment$/, ['doc_sub_payment']],
    [/^\/subscriptions\/[^/]+\/renewals$/, ['doc_sub_renewal']],
    [/^\/subscriptions/, ['doc_sub_all', 'doc_resources']],
    [/^\/loans\/[^/]+\/foreclosure$/, ['doc_loan_foreclosure']],
    [/^\/loans\/[^/]+\/noc$/, ['doc_loan_noc']],
    [/^\/loans/, ['doc_loan_all', 'doc_resources', 'doc_loan_foreclosure', 'doc_loan_noc']],
    [/^\/documents\/[^/]+\/renewals$/, ['doc_renewal']],
    [/./, ['doc_all', 'doc_resources', 'doc_renewal', 'doc_shared']],
  ],
  hr: [
    [/^\/indents?(\/|$)/, ['hr_indent', 'hr_candidate', 'hr_social_site']],
    [/^\/candidates?(\/|$)/, ['hr_candidate']],
    [/^\/(joinings?|employees?\/(checklist-config|onboarding|bulk-import|[^/]+\/onboarding))/, ['hr_after_joining', 'hr_candidate', 'hr_employee']],
    [/^\/(leaving|employees?\/[^/]+\/(leaving|process-exit|deactivate-user))/, ['hr_after_leaving', 'hr_employee']],
    [/^\/attendance/, ['hr_attendance', 'hr_mark_attendance']],
    [/^\/leaves?(\/|$)/, ['hr_leave']],
    [/^\/gate-?pass/, ['hr_gate_pass']],
    [/^\/advance/, ['hr_advance']],
    [/^\/salary/, ['hr_salary']],
    [/^\/social/, ['hr_social_site']],
    [/^\/letter-template/, ['hr_letter']],
    [/^\/(assignments|project-assignment)/, ['hr_deployment', 'hr_employee']],
    [/./, ['hr_employee']],
  ],
  assets: [[/./, ['asset_all', 'asset_onboarding', 'asset_equipment']]],
  maintenance: [
    [/^\/work-orders/, WORK_ORDERS],
    [/^\/(breakdowns|plans|activity-types)/, [...WORK_ORDERS, 'maint_records']],
    [/^\/(machines|machine-parts)/, MACHINES],
    [/^\/(schedules|checklist-templates)/, ['maint_records', 'maint_machines', 'maint_work_orders']],
    [/^\/daily-machine-logs/, ['asset_work_logs', 'maint_work_orders']],
    [/./, ['maint_work_orders', 'maint_machines']],
  ],
  'repair-system': [[/./, WORK_ORDERS]],
  fleet: [
    // cost routes carry their own asset_cost check (requireCostAccess)
    [/^\/(machines\/[^/]+\/rates|cost-entries|wbs|settings|diesel\/receipts\/[^/]+\/rate)/, []],
    [/^\/documents/, ['asset_documents', 'maint_records', 'maint_work_orders', 'maint_machines']],
    [/^\/work-logs\/(bulk-approve|[^/]+\/(approve|reject|reopen))$/, ['asset_work_log_approve']],
    [/^\/work-types/, ['asset_work_log_approve']],
    [/^\/(work-logs|usage-logs|daily-entry)/, ['asset_work_logs', 'asset_work_log_approve']],
    [/^\/diesel/, ['asset_diesel_ledger', 'asset_work_logs', 'store_issue_asset']],
    [/./, ['asset_all', 'maint_assignments', 'maint_machines']],
  ],
  pms: [
    [/^\/equipment-onboarding/, ['asset_onboarding']],
    [/^\/indents\/items\/[^/]+\/asset$/, ['pms_po', 'pms_create_indent']],
    [/^\/equipment-bills/, ['pms_billing', 'pms_sub_billing']],
    [/^\/indents\/[^/]+\/approve$/, ['pms_indent_approval']],
    [/^\/indents\/[^/]+\/vendor-rates$/, ['pms_vendor_rate']],
    [/^\/indents\/[^/]+\/(approval|technical-approval|management-approval)$/, ['pms_rate_approval']],
    [/^\/indents/, ['pms_create_indent']],
    [/^\/pos/, ['pms_po']],
    [/^\/attachments/, ['pms_documents', 'pms_drawings', 'pms_execution', 'pms_final_approval', 'pms_po']],
    [/^\/(documents|email-logs)/, ['pms_documents', 'pms_share_logs', 'pms_drawings']],
    [/^\/contract-vendors/, ['pms_po']],
    [/^\/product-imf/, ['pms_execution', 'pms_po']],
    // billing: RA bills are also raised from the execution pages; changing or deleting one needs a billing tick
    [/^\/projects\/[^/]+\/rm-bills$/, ['pms_billing', 'pms_sub_billing', 'pms_execution']],
    [/^\/rm-bills/, ['pms_billing', 'pms_sub_billing']],
    [/^\/projects\/[^/]+\/(final-approval|finalize-consultant)$/, ['pms_final_approval']],
    [/^\/projects\/[^/]+\/(drawings|drawing-upload)$/, ['pms_drawings']],
    // design, minors and schedules are edited from both the drawing and the execution pages
    [/^\/(projects\/[^/]+\/(design|minors)$|minors\/)/, ['pms_drawings', 'pms_execution']],
    [/^\/(projects\/[^/]+\/(executions|actuals|stage-entries|material-requirements|calc-state)|executions|actuals|stage-entries|material-requirements)(\/|$)/, ['pms_execution']],
    [/^\/projects\/[^/]+\/budget$/, ['pms_billing']],
    // the project itself, and (catch-all) any new route until it gets its own rule
    [/./, ['pms_projects']],
  ],
  checklist: [
    [/^\/(checklist|delegation)-task\/[^/]+\/submit$/, ['checklist_submit_check', 'checklist_submit_del']],
    [/^\/(checklist|delegation)-task\/[^/]+\/(approve|reject|approve-extension)$/, ['checklist_approval']],
    [/./, ['checklist_assign', 'checklist_quick', 'checklist_approval']],
  ],
};

const STORE_PRIVATE_READS =
  /^\/(entity\/(indent|store_in|store_in_direct|po_master|payment|payments|payment_history|quotation_history|tally_entry|pc_report|fullkitting|issue|inventory|stock_transfers)(\/|$)|indents|inventory\/stock)/;
const EQUIPMENT_PAGES = [
  'asset_dashboard', 'asset_all', 'asset_equipment', 'asset_work_logs', 'asset_work_log_approve', 'asset_documents',
  'asset_onboarding', 'asset_diesel_ledger', 'asset_cost', 'maint_dash', 'maint_machines', 'maint_records', 'maint_assignments',
  'maint_work_orders', 'maint_add_machine', 'maint_pending', 'maint_reports', 'store_issue', 'store_issue_asset',
  'store_issue_maintenance', 'store_issue_return',
];

// Reads that need a tick. Anything not listed here is a shared lookup (masters, holidays, names) open to any logged-in user.
// Attendance is not listed: its controller returns only the caller's own records unless they may see everyone's.
const READ_RULES: Record<string, Rule[]> = {
  store: [[STORE_PRIVATE_READS, [...STORE_FLOW, 'master_registry', 'maint_work_orders', 'asset_work_logs', 'asset_diesel_ledger']]],
  'petty-cash': [[/./, ['petty_cash_dash', 'petty_cash_entries', 'petty_cash_ledger', 'petty_cash_reports', 'petty_cash_settings']]],
  document: [[/./, [
    'doc_dashboard', 'doc_resources', 'doc_all', 'doc_renewal', 'doc_shared', 'doc_sub_all', 'doc_sub_approval',
    'doc_sub_payment', 'doc_sub_renewal', 'doc_loan_all', 'doc_loan_foreclosure', 'doc_loan_noc',
  ]]],
  hr: [
    [/^\/salary\/payslips\/me$/, []],
    [/^\/salary/, ['hr_salary', 'hr_advance']],
    [/^\/(dashboard|stats)/, ['hr_dashboard']],
    [/^\/indents?(\/|$)/, ['hr_indent', 'hr_candidate', 'hr_social_site', 'hr_dashboard']],
    [/^\/candidates?(\/|$)/, ['hr_candidate', 'hr_indent', 'hr_after_joining', 'hr_dashboard']],
    [/^\/leaves?(\/|$)/, ['hr_leave', 'hr_calendar', 'hr_after_leaving', 'hr_dashboard']],
    [/^\/gate-?pass/, ['hr_gate_pass', 'hr_dashboard']],
    [/^\/advance/, ['hr_advance', 'hr_salary', 'hr_dashboard']],
    [/^\/leaving\/my-status$/, []],
    [/^\/leaving/, ['hr_after_leaving', 'hr_employee', 'hr_dashboard']],
    [/^\/letter-template/, ['hr_letter']],
    [/^\/social/, ['hr_social_site']],
  ],
  assets: [[/./, EQUIPMENT_PAGES]],
  maintenance: [[/./, EQUIPMENT_PAGES]],
  'repair-system': [[/./, EQUIPMENT_PAGES]],
  fleet: [[/./, EQUIPMENT_PAGES]],
  pms: [[/./, [...PMS, 'asset_onboarding']]],
  checklist: [[/./, [
    'checklist_dash', 'checklist_quick', 'checklist_assign', 'checklist_submit_check', 'checklist_submit_del', 'checklist_approval', 'hr_leave',
  ]]],
};

// A person's own leave / gate pass / advance list needs no tick.
const OWN_RECORD_PATH = /^\/(leaves?|gate-?pass|advance(-request)?)\/employee\/([^/]+)$/;

// Anyone logged in may do these for themselves (the controllers decide whose record it is).
const SELF_SERVICE: Record<string, RegExp> = {
  hr: /^\/(attendance\/(checkin|checkout|self-punch|claims)|leaves?(\/submit)?|gate-?pass(\/issue)?|advance(-request)?(\/submit)?|leaving\/resign|employees?\/resign)$/,
};

// Not tied to a page: file handling (also used by <img> tags and the public pages), login, the user routes (the user
// controller has its own rules) and the vendor bid page.
const SKIP = /^\/(upload|store\/upload|files|store\/files|file-proxy|store\/file-proxy|users|vendor-bid)(\/|$)/;

/** Mounted in front of a module's router. `module` is the key into the rule tables above. */
export const pageGuard = (module: string) => {
  return async (req: PageGuardedRequest, _res: Response, next: NextFunction) => {
    try {
      const path = req.path.replace(/\/+$/, '') || '/';
      if (req.method === 'OPTIONS' || SKIP.test(path)) return next();
      if (!req.user) return next(new ApiError(401, 'Unauthorized: login required'));

      const isRead = req.method === 'GET' || req.method === 'HEAD';
      if (!/^\d+$/.test(String(req.user.id))) return next(new ApiError(401, 'Unauthorized: login required'));
      const user = await prisma.user.findUnique({
        where: { id: BigInt(req.user.id) },
        select: { role: true, page_access: true, firm_access: true },
      });
      if (!user) return next(new ApiError(401, 'Unauthorized: this user no longer exists'));
      req.user.role = user.role || 'USER';
      // Head Office covers every project (filled in by authenticateJWT)
      if (req.user.role !== 'HO') req.user.permittedFirms = (user.firm_access || []).map(String);
      req.pageAccess = user.page_access;

      // POST used only to fetch a list
      if (module === 'hr' && /^\/candidates?\/history$/.test(path)) return next();
      if (!isRead && req.method === 'POST' && SELF_SERVICE[module]?.test(path)) return next();
      if (user.role === 'SUPER_ADMIN') return next();

      const rules = isRead ? READ_RULES[module] : WRITE_RULES[module];
      const pages = rules?.find(([re]) => re.test(path))?.[1];
      if (!pages || pages.length === 0) return next();

      const allowed = pages.some((page) => {
        const mode = pageMode(user.page_access, page);
        return mode === 'EDIT' || (isRead && mode === 'VIEW');
      });
      if (!allowed) {
        const own = isRead && module === 'hr' ? OWN_RECORD_PATH.exec(path) : null;
        if (own && (await isOwnEmployee(req.user.id, own[3]))) return next();
        return next(new ApiError(403, isRead ? 'Forbidden: you do not have access to this page' : 'Forbidden: you only have view access, or no access, to this page'));
      }
      if (!isRead) req.pageEditGranted = true;
      next();
    } catch (err) {
      next(err);
    }
  };
};
