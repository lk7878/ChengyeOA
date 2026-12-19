export type Person = { id: string; name: string; employeeNo: string };
export type Source = {
  existing?: { status: string; id?: string; period?: string } | null;
  id: string;
  caseNo: string;
  title: string;
  contractId: string | null;
  contractNo: string;
  amount: string;
  received: string;
  grossReceived?: string;
  refunded?: string;
  lawyer: { id: string; name: string } | null;
};
export type Line = {
  employeeId: string;
  name: string;
  employeeNo: string;
  rate: string;
  adjustment: string;
  reason: string;
  amount: string;
};
export type SharedPayLine = Line & {
  settlementId: string;
  caseNo: string;
  status: string;
  teamId: string | null;
};
export type Settlement = {
  owner: Person | null;
  responsible?: Person | null;
  responsibleEmployeeId?: string | null;
  canSubmit?: boolean;
  routingStatus?: RoutingStatus;
  canReview?: boolean;
  canFinance?: boolean;
  canManage?: boolean;
  canDeleteDraft?: boolean;
  canAdjust?: boolean;
  canStartAdjustment?: boolean;
  adjustments?: PayAdjustment[];
  ownerEmployeeId: string | null;
  canSettle: boolean;
  policyId: string;
  allocatedCost: string;
  id: string;
  teamId: string | null;
  caseId: string;
  period: string;
  version: number;
  status: string;
  remark: string;
  basisAmount: string;
  currentNetReceived?: string;
  needsReceiptRecheck?: boolean;
  pool: string;
  allocatedAmount?: string;
  remainingAmount?: string;
  payrollId: string | null;
  lines: Line[];
  snapshot: {
    source: Source;
    formula: string;
    inputs: Record<string, string>;
    basis: string;
    policyVersion: number;
    caseDistributionRate?: string;
    customMemberIds?: string[];
    calculation?: Pick<Policy, 'formula' | 'configuration'> & { fields: string[]; memberRules: { employeeId: string; rate: string; formula: string }[] };
    firmTerms?: PolicyTerms;
    firmPolicyVersion?: number;
    deductions?: Deduction[];
    planReason?: string;
    exceptionReasons?: string[];
  };
};
export type PolicyTerms = {
  distributionRate: string | null;
  minimumRate: string | null;
  maximumRate: string | null;
  adjustmentThreshold: string | null;
  deductionCodes: string[];
  specialDeductionCodes: string[];
  advanced?: boolean;
};
export type Deduction = { code: string; amount: string; reason: string };
export type PayAdjustment = {
  id: string; period: string; reason: string; status: string; version: number; payrollId: string | null;
  canReview: boolean; canConfirm: boolean; netAmount: string;
  changes: { employeeId: string; name: string; employeeNo: string; amount: string; reason: string }[];
};
export type Policy = {
  scopeId: string;
  employeeId: string | null;
  teamInputFields: string[];
  memberRules: { inputFields: string[]; employeeId: string; rate: string; formula?: string }[];
  teamId: string | null;
  version: number;
  basis: string;
  formula: string;
  fields: string[];
  financeIds: string[];
  directorId: string | null;
  configuration?: PolicyTerms | null;
  routingInherited?: boolean;
  routingVersion?: number;
  exceptionReviewerId?: string | null;
  routed?: boolean;
};
export type RoutingConfig = Pick<Policy, 'scopeId' | 'financeIds' | 'directorId' | 'routingInherited' |
  'routingVersion' | 'exceptionReviewerId'>;
export type RoutingStatus = { scopeId: string; message: string | null };
export type PayView = {
  branchPreset?: { version:number;formula:string;fields:string[];scopes:string[] };
  person: Person | null;
  leads: string[];
  memberTeams?: string[];
  canFirm?: boolean;
  canPersonal?: boolean;
  directory: Person[];
  costs: { scope: string; period: string; amount: string; version: number }[];
  rows: Settlement[];
  sharedLines?: SharedPayLine[];
  teams: { id: string; name: string }[];
  editable: string[];
  finance: string[];
  admin: boolean;
  members: {
    professionalTeamId: string;
    memberRole: string;
    employee: { id: string; name: string; employeeNo: string };
  }[];
  accounts: { id: string; username: string; employee: { name: string } | null }[];
  firmAuthorization?: { status: RoutingStatus; config: RoutingConfig | null };
  policies: Policy[];
  canImportPayroll: boolean;
  drafts: { id: string; title: string; version: number }[];
  batches: { id: string; title: string; status: string; owner: boolean; version: number }[];
};
export const statusName: Record<string, string> = {
  DRAFT: '草稿',
  SUBMITTED: '待财务核对',
  EXCEPTION_REVIEW: '待专项审核',
  CONFIRMED: '已确认',
  IN_PAYROLL: '已入工资表',
  PAID: '已登记发放',
};
export function payError(error: unknown) {
  const e = error as { response?: { data?: { message?: string } }; message?: string };
  return e.response?.data?.message || e.message || '操作失败，请重试';
}
export const payUrl = '/case-performance';

// Settlement amounts returned by the API have at most two decimal places.
export function amountInCents(amount: string) {
  const negative = amount.startsWith('-');
  const [whole, fraction = ''] = (negative ? amount.slice(1) : amount).split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return negative ? -cents : cents;
}
export function displayCents(value: bigint) {
  const abs = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + String(abs / 100n) + '.' + String(abs % 100n).padStart(2, '0');
}

export function applicablePolicy(view: PayView, team: string | null, owner = view.person?.id) {
  if (team) return view.policies.find(p => p.teamId === team) ?? view.policies.find(p => p.scopeId === 'personal');
  return (
    view.policies.find((p) => owner && p.employeeId === owner) ??
    view.policies.find((p) => p.scopeId === 'personal')
  );
}

export function newerRulesAvailable(view: PayView, row: Settlement) {
  const current = applicablePolicy(view, row.teamId, row.ownerEmployeeId ?? undefined);
  const firm = view.policies.find(policy => policy.scopeId === 'personal');
  return !!current && (current.scopeId !== row.policyId || current.version !== row.snapshot.policyVersion ||
    (firm?.version ?? 0) !== (row.snapshot.firmPolicyVersion ?? 0));
}
