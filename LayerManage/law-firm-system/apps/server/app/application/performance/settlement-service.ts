import { primaryOffice } from '../branches/scope';
import type { Structure } from '../branches/template';
import { lockCaseReceiptLedger, readCaseReceiptTotals } from '../finance/case-net-receipts';
import { requireCurrentSettlementReceipts, settlementReceiptIsCurrent } from './settlement-receipt-basis';
import { handlingLawyers } from '../case/handling-lawyer';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { canManagePayroll } from './payroll-access';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { buildContractScopeWhere } from '../contract/contract-scope';
import { buildCaseScopeWhere } from '../case/case-scope';
import { check } from '../../domain/workflow/schema';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetContext } from '../collaboration/worksheet-business-grants';
import { CollaborationError, object, text } from '../collaboration/collaboration-policy';
import { calculate, decimal, D, policyFields, referencedFields } from './settlement-calculation';

import {
  effectiveRouting, exceptionReasons, FIRM_POLICY, FIRM_RULE_PERMISSION, MEMBER_PERCENT_FORMULA, planDeductions,
  policyTerms, routingStatus, type RoutingAccounts,
} from './settlement-policy-terms';
import { readMemberRules, type MemberRule } from './settlement-member-rules';

import { allocateRemainder, undoRemainder } from './settlement-remainder';

import {
  activeEmployee,
  activeTeam,
  personFields,
  personalScope,
  caseAssignment,
  teamAssignment,
  checkInitiator,
  lockCost,
  allocated,
} from './settlement-scope';

type Tx = Prisma.TransactionClient;
const employees = { select: personFields } as const;
const lawyerTypes = new Set(['PARTNER', 'SENIOR_LAWYER', 'JUNIOR_LAWYER']);
const lineOrder = { orderBy: { employeeNo: 'asc' as const } };

function settlementTeam(input: Record<string, unknown>) {
  check(input.mode === undefined || input.mode === 'team' || input.mode === 'personal', '办案方式无效');
  if (input.mode !== 'personal') return text(input.teamId);
  check(!input.teamId, '个人办案不能指定团队');
  return null;
}

export function payPeriod(value: unknown) {
  check(typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value), '请选择结算月份');
  return value;
}
export async function payLog(
  tx: Tx,
  actor: AuthorizationContext,
  id: string,
  action: string,
  detail: unknown,
  before?: unknown,
) {
  await tx.operationLog.create({
    data: {
      userId: actor.userId,
      targetType: 'CASE_PERFORMANCE',
      targetId: id,
      action,
      oldValues: before === undefined ? undefined : JSON.stringify(before),
      newValues: JSON.stringify(detail),
    },
  });
}
function distributionBalance(pool: Prisma.Decimal, lines: { amount: Prisma.Decimal }[]) {
  const allocated = lines.reduce((sum, line) => sum.add(line.amount), new D(0));
  return { pool: pool.toFixed(2), allocatedAmount: allocated.toFixed(2), remainingAmount: pool.sub(allocated).toFixed(2) };
}

type DistributionPreview = ReturnType<typeof distributionBalance> & { lines: { employeeId: string; amount: string }[] };

function routingFields(routing: RoutingAccounts | null) {
  return {
    financeIds: routing?.financeIds ?? [],
    directorId: routing?.directorId ?? null,
    exceptionReviewerId: routing?.exceptionReviewerId ?? null,
  };
}

async function enabledRoutingAccounts(tx: Tx, ...routes: (RoutingAccounts | null)[]) {
  const ids = [...new Set(routes.flatMap(route => route ? [
    ...route.financeIds, ...(route.directorId ? [route.directorId] : []),
  ] : []))];
  const enabled = await tx.user.findMany({ where: { status: 'ENABLED', id: { in: ids } }, select: { id: true } });
  return new Set(enabled.map(account => account.id));
}

export class SettlementService {
  constructor(
    readonly db: PrismaClient,
    readonly actor: AuthorizationContext,
  ) {}
  async rights(tx: Tx = this.db) {
    const { userId, isSystemSuperAdmin: admin } = this.actor;
    const person =
      this.actor.employeeId &&
      (await tx.employee.findFirst({
        where: { id: this.actor.employeeId, ...activeEmployee },
        select: { ...personFields, type: true },
      }));
    const employeeId = person?.id;
    const memberships = employeeId
      ? await tx.professionalTeamMember.findMany({
          where: { employeeId, startedAt: { lte: new Date() }, endedAt: null, employee: activeEmployee, professionalTeam: activeTeam },
          select: { professionalTeamId: true, memberRole: true },
        })
      : [];
    const memberTeams = memberships.map(m => m.professionalTeamId);
    const lead = memberships.filter(m => m.memberRole === 'LEAD').map(m => m.professionalTeamId);
    const canFirm = admin || this.actor.permissionCodes.includes(FIRM_RULE_PERMISSION);
    const canPersonal = !!person && lawyerTypes.has(person.type) && this.actor.permissionCodes.includes('case.read');
    const [allPolicies, standaloneRouting] = await Promise.all([
      tx.casePayPolicy.findMany(),
      tx.casePayFirmRouting.findUnique({ where: { scopeId: FIRM_POLICY } }),
    ]);
    const firm = allPolicies.find(p => p.scopeId === FIRM_POLICY);
    const firmRouting = standaloneRouting ?? firm ?? null;
    const firmRoutingVersion = standaloneRouting?.version ?? firm?.routingVersion ?? 0;
    const finance = allPolicies.filter(p => admin || effectiveRouting(p, firmRouting)?.financeIds.includes(userId)).map(p => p.scopeId);
    const policies = allPolicies.filter(p => admin || p.scopeId === FIRM_POLICY || finance.includes(p.scopeId) ||
      (p.teamId ? memberTeams.includes(p.teamId) : p.employeeId === employeeId));
    const share = { userId, expiresAt: { gt: new Date() } };
    const visible: Prisma.CaseSettlementWhereInput = admin ? {} : {
      OR: [
        { teamId: { in: lead } },
        ...(employeeId ? [{ ownerEmployeeId: employeeId }, { responsibleEmployeeId: employeeId },
          { teamId: { in: memberTeams }, case: { lawyerId: employeeId } }] : []),
        { policyId: { in: finance }, status: { not: 'DRAFT' } },
        { status: { not: 'DRAFT' }, snapshot: { path: ['exceptionReviewerId'], equals: userId } },
        { adjustments: { some: { reviewerId: userId, status: { in: ['REVIEW', 'APPROVED', 'RECORDED'] } } } },
      ],
    };
    const fullVisible: Prisma.CaseSettlementWhereInput = !admin && employeeId && this.actor.permissionCodes.includes('case.read')
      ? { OR: [visible, { status: 'DRAFT', shares: { some: { ...share, canEdit: true } } }] }
      : visible;
    const policiesByScope = new Map(allPolicies.map(policy => [policy.scopeId, policy]));
    return { lead, memberTeams, finance, visible, fullVisible, share, admin, canFirm, canPersonal, policies, policiesByScope,
      firmRouting, firmRoutingVersion, person, employeeId };
  }

  private async branchPreset(tx: Tx, employeeId: string | undefined, leads: string[], personal: boolean) {
    if (!employeeId || !(leads.length || personal)) return;
    const office = await primaryOffice(tx, employeeId);
    if (!office || office.isHeadquarters) return;
    const profile = await tx.branchProfile.findUnique({where:{organizationId:office.id}});
    const release = (profile?.structure as unknown as Structure)?.rollout;
    if (!release?.performance) return;
    const teams = await tx.professionalTeam.findMany({
      where: { id: { in: leads }, ...activeTeam }, select: { id: true, homeOrganizationId: true },
    });
    const departments = await tx.organization.findMany({where:{id:{in:teams.map(t=>t.homeOrganizationId)},status:'ENABLED'},
      select:{id:true,path:true}});
    const local = teams.filter(t=>departments.some(d=>d.id===t.homeOrganizationId&&d.path.split('/').includes(office.id)));
    return {...release.performance, version: release.version, scopes:[
      ...local.map(t=>t.id), ...(personal?[personalScope(employeeId)]:[]),
    ]};
  }

  async view(period: string) {
    payPeriod(period);
    const r = await this.rights();
    const rows = await this.db.caseSettlement.findMany({
      where: { AND: [{ OR: [{ period }, { adjustments: { some: { period } } }] }, r.fullVisible] },
      include: {
        lines: lineOrder, owner: employees, responsible: employees,
        payroll: { select: { workflow: { select: { status: true } }, instance: { select: { status: true } } } },
        case: { select: { lawyerId: true } },
        shares: { where: { ...r.share, canEdit: true }, select: { userId: true } },
        adjustments: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true, settlementId: true, period: true, changes: true, reason: true, status: true, version: true,
            createdBy: true, reviewerId: true, netAmount: true, payrollId: true, createdAt: true, updatedAt: true,
          },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    const sharedLines = r.employeeId && !r.admin ? await this.db.casePayLine.findMany({
      where: { employeeId: r.employeeId, settlementId: { notIn: rows.map(row => row.id) },
        settlement: { period, shares: { some: r.share } } },
      select: {
        employeeId: true, name: true, employeeNo: true, rate: true, adjustment: true, reason: true,
        amount: true, settlementId: true,
        settlement: { select: { status: true, teamId: true, case: { select: { caseNo: true } } } },
      },
      orderBy: { settlement: { updatedAt: 'desc' } },
    }) : [];
    const teams = await this.db.professionalTeam.findMany({
      where: {
        ...activeTeam,
        ...(r.admin
          ? {}
          : { id: { in: [...r.memberTeams, ...r.finance, ...rows.flatMap((s) => (s.teamId ? [s.teamId] : []))] } }),
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    const editable = teams.filter((t) => r.admin || r.lead.includes(t.id)).map((t) => t.id);
    const members = await this.db.professionalTeamMember.findMany({
      where: {
        professionalTeamId: { in: r.admin ? editable : r.memberTeams },
        startedAt: { lte: new Date() },
        endedAt: null,
        employee: activeEmployee,
      },
      select: { professionalTeamId: true, memberRole: true, employee: employees },
    });
    const directory =
      r.admin || (r.person && this.actor.permissionCodes.includes('case.read'))
        ? await this.db.employee.findMany({
            where: activeEmployee,
            select: personFields,
            orderBy: [{ name: 'asc' }, { employeeNo: 'asc' }],
          })
        : [];
    const accounts = r.admin
      ? await this.db.user.findMany({
          where: { status: 'ENABLED' },
          select: { id: true, username: true, employee: { select: { name: true } } },
          orderBy: { username: 'asc' },
        })
      : [];
    const canImportPayroll = r.finance.length > 0 && canManagePayroll(this.actor);
    const drafts =
      canImportPayroll
        ? await this.db.payrollBatch.findMany({
            where: { ownerUserId: this.actor.userId, period, instanceId: null, workflowInstanceId: null },
            select: { id: true, title: true, version: true },
            orderBy: { createdAt: 'desc' },
          })
        : [];
    const batchIds = rows
      .filter((row) => r.finance.includes(row.policyId))
      .flatMap(row => [row.payrollId, ...row.adjustments.map(adjustment => adjustment.payrollId)].filter((id): id is string => !!id));
    const batches = await this.db.payrollBatch.findMany({
      where: { id: { in: batchIds } },
      select: {
        id: true,
        title: true,
        version: true,
        ownerUserId: true,
        instance: { select: { status: true } },
        workflow: { select: { status: true } },
        voidRequests: { where: { status: { in: ['PENDING', 'APPROVED'] } }, select: { status: true }, take: 1 },
      },
    });
    const receipts = await readCaseReceiptTotals(this.db, rows.map(row => row.caseId));
    const draftRoutes = new Map([...new Set(rows.filter(row => row.status === 'DRAFT').map(row => row.policyId))]
      .map(scopeId => {
        const policy = r.policiesByScope.get(scopeId);
        return [scopeId, {
          scopeId: policy?.routingInherited ? FIRM_POLICY : scopeId,
          accounts: policy ? effectiveRouting(policy, r.firmRouting) : null,
        }] as const;
      }));
    const enabled = await enabledRoutingAccounts(this.db, r.firmRouting, ...Array.from(draftRoutes.values(), route => route.accounts));
    const draftRouteStatuses = new Map(Array.from(draftRoutes, ([key, route]) =>
      [key, routingStatus(route.scopeId, route.accounts, enabled)]));
    return {
      rows: rows.map(({ case: matter, shares, adjustments, payroll, ...row }) => ({
        currentNetReceived: receipts.get(row.caseId)?.net.toFixed(2) ?? '0.00',
        needsReceiptRecheck: !settlementReceiptIsCurrent(row, receipts.get(row.caseId)),
        ...row,
        ...distributionBalance(row.pool, row.lines),
        snapshot: Object.fromEntries(Object.entries(object(row.snapshot)).filter(([key]) =>
          !['directorId', 'exceptionReviewerId', 'compiledBy', 'submittedBy', 'financeCheckedBy'].includes(key) &&
          (key !== 'calculation' || r.admin || shares.length > 0 || r.finance.includes(row.policyId) ||
            r.lead.includes(row.teamId ?? '') || row.ownerEmployeeId === r.employeeId ||
            !!r.employeeId && !!row.teamId && r.memberTeams.includes(row.teamId) && matter.lawyerId === r.employeeId))),
        mode: row.teamId ? 'team' : 'personal',
        canSettle: !!r.employeeId && ((row.status === 'DRAFT' && shares.length > 0) ||
          (row.teamId ? r.lead.includes(row.teamId) || (r.memberTeams.includes(row.teamId) && matter.lawyerId === r.employeeId)
            : row.ownerEmployeeId === r.employeeId)),
        canSubmit: !!r.employeeId && (row.responsibleEmployeeId
          ? row.responsibleEmployeeId === r.employeeId
          : row.teamId ? r.lead.includes(row.teamId) : row.ownerEmployeeId === r.employeeId),
        routingStatus: row.status === 'DRAFT' ? draftRouteStatuses.get(row.policyId) : undefined,
        canReview: object(row.snapshot).exceptionReviewerId === this.actor.userId,
        canFinance: r.finance.includes(row.policyId),
        canManage: this.managesRow(r, row),
        canDeleteDraft: row.status === 'DRAFT' && !object(row.snapshot).submittedAt && !object(row.snapshot).previouslySubmitted && this.managesRow(r, row),
        canStartAdjustment: !adjustments.some(item => !['RETURNED', 'RECORDED'].includes(item.status)) &&
          (row.status === 'PAID' || row.status === 'IN_PAYROLL' &&
            (payroll?.workflow ?? payroll?.instance)?.status === 'APPROVED'),
        canAdjust: r.finance.includes(row.policyId) || this.managesRow(r, row) ||
          !!r.employeeId && !!row.teamId && r.memberTeams.includes(row.teamId) && matter.lawyerId === r.employeeId,
        adjustments: adjustments.filter(adjustment => r.admin || r.finance.includes(row.policyId) ||
          adjustment.reviewerId === this.actor.userId || this.managesRow(r, row) ||
          (row.teamId !== null && r.memberTeams.includes(row.teamId) && matter.lawyerId === r.employeeId))
          .map(({ reviewerId, createdBy, ...adjustment }) => ({
            ...adjustment,
            netAmount: adjustment.netAmount.toFixed(2),
            canReview: reviewerId === this.actor.userId,
            canConfirm: r.finance.includes(row.policyId) && createdBy !== this.actor.userId && reviewerId !== this.actor.userId,
          })),

      })),
      sharedLines: sharedLines.map(({ settlement, amount, rate, adjustment, ...line }) => ({
        ...line, rate: rate.toString(), adjustment: adjustment.toFixed(2), amount: amount.toFixed(2),
        status: settlement.status, teamId: settlement.teamId,
        caseNo: settlement.case.caseNo,
      })),
      teams,
      person: r.person || null,
      leads: r.lead,
      memberTeams: r.memberTeams,
      branchPreset: await this.branchPreset(this.db,r.employeeId,r.lead,r.canPersonal),
      canFirm: r.canFirm,
      canPersonal: r.canPersonal,
      directory,
      costs: await this.db.casePayMonthCost.findMany({
        where: { period, scope: { in: [...r.lead, ...(r.employeeId ? [personalScope(r.employeeId)] : [])] } },
      }),
      members,
      editable,
      finance: r.finance,
      admin: r.admin,
      accounts,
      firmAuthorization: {
        status: routingStatus(FIRM_POLICY, r.firmRouting, enabled),
        config: r.admin ? {
          scopeId: FIRM_POLICY, routingVersion: r.firmRoutingVersion, ...routingFields(r.firmRouting),
        } : null,
      },
      canImportPayroll,
      drafts,
      batches: batches.map((b) => ({
        id: b.id,
        title: b.title,
        version: b.version,
        owner: b.ownerUserId === this.actor.userId,
        status: b.voidRequests.length ? (b.voidRequests[0].status === 'APPROVED' ? 'VOIDED' : 'VOID_PENDING') :
          (b.workflow ?? b.instance)?.status ?? 'DRAFT',
      })),
      policies: r.policies.map((p) => ({
        ...p,
        configuration: p.configuration ? { ...policyTerms(p.configuration, p.scopeId === FIRM_POLICY),
          advanced: object(p.configuration).advanced === true } : null,
        routed: !!effectiveRouting(p, r.firmRouting)?.directorId,
        directorId: r.admin ? p.directorId : null,
        exceptionReviewerId: r.admin ? p.exceptionReviewerId : null,
        teamInputFields: referencedFields(policyFields(p.fields), [p.formula]),
        memberRules:
          r.admin ||
          (p.teamId && r.memberTeams.includes(p.teamId)) ||
          (!p.teamId && r.employeeId && (!p.employeeId || p.employeeId === r.employeeId))
            ? (p.memberRules as MemberRule[]).map(({ employeeId, rate, formula }) => ({
                employeeId,
                rate,
                formula: p.scopeId === FIRM_POLICY || p.teamId && r.memberTeams.includes(p.teamId) || p.employeeId === r.employeeId || r.admin ? formula : undefined,
                inputFields: referencedFields(policyFields(p.fields), [formula]),
              }))
            : [],
        financeIds: r.admin ? p.financeIds : [],
      })),
    };
  }
  managesRow(r: { admin: boolean; lead: string[]; employeeId?: string }, row: {
    teamId: string | null; ownerEmployeeId: string | null; responsibleEmployeeId: string | null;
  }) {
    return r.admin || !!r.employeeId && (row.responsibleEmployeeId === r.employeeId ||
      (row.teamId ? r.lead.includes(row.teamId) : row.ownerEmployeeId === r.employeeId));
  }

  private async managedSharing(id: string) {
    const rights = await this.rights();
    const row = await this.db.caseSettlement.findUnique({ where: { id }, select: {
      ownerEmployeeId: true, responsibleEmployeeId: true, teamId: true, status: true, version: true,
    } });
    check(row && this.managesRow(rights, row), '无权管理此结算单的共享', 403);
    return row;
  }

  async shares(id: string) {
    const { status, version } = await this.managedSharing(id);
    const shares = await this.db.casePayShare.findMany({
      where: { settlementId: id },
      select: {
        userId: true, expiresAt: true, canEdit: true,
        user: { select: { username: true, status: true, employee: { select: { name: true } } } },
      },
      orderBy: [{ expiresAt: 'desc' }, { userId: 'asc' }],
    });
    const now = new Date();
    return {
      version,
      canShareEdits: status === 'DRAFT',
      shares: shares.map(({ userId, expiresAt, canEdit, user }) => ({
        userId, username: user.username, name: user.employee?.name ?? null, expiresAt,
        canEdit: canEdit && status === 'DRAFT',
        status: expiresAt <= now ? 'EXPIRED' : user.status === 'ENABLED' ? 'ACTIVE' : 'DISABLED',
      })),
    };
  }

  async recipients(id: string, query: string) {
    await this.managedSharing(id);
    return this.db.user.findMany({
      where: {
        status: 'ENABLED',
        OR: [
          { username: { contains: query, mode: 'insensitive' } },
          { employee: { name: { contains: query, mode: 'insensitive' } } },
        ],
      },
      select: { id: true, username: true, employee: { select: { name: true } } },
      orderBy: { username: 'asc' },
      take: 40,
    });
  }
  async sources(
    query: string,
    id?: string,
    tx: Tx = this.db,
    teamId: string | null = null,
    rights?: Awaited<ReturnType<SettlementService['rights']>>,
  ) {
    return (await this.sourceCandidates(query, id, tx, teamId, rights)).available;
  }

  async sourceOptions(query: string, teamId: string | null) {
    const { available, blocked } = await this.sourceCandidates(query, undefined, this.db, teamId, undefined, true);
    return [...available, ...blocked].slice(0, 50);
  }

  private async sourceCandidates(
    query: string,
    id: string | undefined,
    tx: Tx,
    teamId: string | null,
    rights?: Awaited<ReturnType<SettlementService['rights']>>,
    includeBlocked = false,
    explicitlyShared = false,
  ) {
    const r = rights ?? (await this.rights(tx));
    checkInitiator(r.employeeId, explicitlyShared ? null : teamId, r.memberTeams);
    check(explicitlyShared || teamId || r.canPersonal, '仅获授权律师可办理本人案件结算', 403);
    const scope = await buildCaseScopeWhere(this.db, this.actor, 'case.read', tx);
    const own = caseAssignment(r.employeeId, teamId);
    const assignment: Prisma.CaseWhereInput = explicitlyShared && id ? { id } :
      !teamId ? own : r.lead.includes(teamId)
        ? { OR: [own, teamAssignment(teamId)] }
        : { AND: [own, teamAssignment(teamId)] };
    const assigned = await tx.case.findMany({
      where: { AND: [assignment, { id, deletedAt: null }, { NOT: scope }] }, select: { id: true },
    });
    const worksheetIds = new Set<string>();
    if (assigned.length) {
      const candidates = assigned.map(c => c.id);
      const tables = await tx.collabTable.findMany({ where: { source: 'CASES', archived: false }, select: { id: true } });
      for (const table of tables) {
        const context = await worksheetContext(tx, this.actor, table.id);
        try {
          const visible = await new CollaborationService(this.db, context).settlementCaseIds(table.id, candidates, tx);
          visible.forEach(caseId => worksheetIds.add(caseId));
        } catch (error) {
          if (!(error instanceof CollaborationError && [403, 404].includes(error.status))) throw error;
        }
      }
    }
    const readableCase: Prisma.CaseWhereInput = { deletedAt: null, OR: [scope, { id: { in: [...worksheetIds] } }] };
    const contractScope = this.actor.permissionCodes.includes('contract.read')
      ? await buildContractScopeWhere(
          this.db,
          new AuthorizationService(new DataScopeService(this.db)),
          this.actor,
          'contract.read',
        )
      : { id: { in: [] as string[] } };
    const rows = await tx.case.findMany({
      where: {
        AND: [
          readableCase,
          assignment,
          { OR: [{ contractId: null }, { contract: { AND: [contractScope, { deletedAt: null }] } }] },
          id
            ? { id }
            : {
                OR: [
                  { caseNo: { contains: query, mode: 'insensitive' } },
                  { title: { contains: query, mode: 'insensitive' } },
                  { contract: { contractNo: { contains: query, mode: 'insensitive' } } },
                ],
              },
        ],
      },
      select: {
        caseSettlement: {
          select: { id: true, teamId: true, ownerEmployeeId: true, period: true, status: true },
        },
        id: true,
        title: true,
        caseNo: true,
        fee: true,
        intakeData: true,
        teamIds: true,
        contract: {
          select: {
            id: true,
            professionalTeamId: true,
            contractNo: true,
            amount: true,
          },
        },
      },
      orderBy: { caseNo: 'asc' },
      take: 50,
    });
    const byId = await handlingLawyers(
      tx,
      rows.map((c) => (c.intakeData as Record<string, unknown> | null)?.handlingLawyer),
    );
    const teamMatches = (c: { teamIds: string | null; contract: { professionalTeamId: string | null } | null }) => {
      if (c.contract?.professionalTeamId || !c.teamIds) return true;
      try {
        const teams: unknown = JSON.parse(c.teamIds);
        return (
          Array.isArray(teams) &&
          teams.every((t) => typeof t === 'string') &&
          (!teams.length || teams.includes(teamId))
        );
      } catch {
        return false;
      }
    };
    const receipts = await readCaseReceiptTotals(tx, rows.map(row => row.id));
    const available = rows.filter(teamMatches)
      .map((c) => {
        const intake = (c.intakeData ?? {}) as Record<string, unknown>;
        return {
          ...(id
            ? {}
            : {
                existing: c.caseSettlement
                  ? {
                      status: '已有结算',
                      ...(c.caseSettlement.teamId === teamId &&
                      (teamId || c.caseSettlement.ownerEmployeeId === r.employeeId)
                        ? { id: c.caseSettlement.id, period: c.caseSettlement.period }
                        : {}),
                    }
                  : null,
              }),
          id: c.id,
          title: c.title,
          caseNo: c.caseNo,
          lawyer: byId.get(String(intake.handlingLawyer ?? '')) ?? null,
          contractId: c.contract?.id ?? null,
          contractNo: c.contract?.contractNo ?? String(intake.contractNumber ?? ''),
          amount: String(c.contract?.amount ?? c.fee),
          received: receipts.get(c.id)?.net.toFixed(2) ?? '0.00',
          grossReceived: receipts.get(c.id)?.gross.toFixed(2) ?? '0.00',
          refunded: receipts.get(c.id)?.refunded.toFixed(2) ?? '0.00',
        };
      });
    const blockedRows = includeBlocked && available.length < 50 ? await tx.case.findMany({
      where: { AND: [readableCase, assignment, {
        caseNo: { contains: query, mode: 'insensitive' },
        contract: { deletedAt: null, NOT: contractScope },
      }] },
      select: { id: true, caseNo: true, teamIds: true, contract: { select: { professionalTeamId: true } } },
      orderBy: { caseNo: 'asc' }, take: 50,
    }) : [];
    const blocked = blockedRows.filter(teamMatches).map(({ id, caseNo }) => ({
      id, caseNo, unavailableReason: '缺少关联合同读取权限，暂不能结算',
    }));
    return { available, blocked };
  }
  async policy(raw: unknown) {
    const b = object(raw);
    const teamId = settlementTeam(b);
    const employeeId = !teamId && b.employeeId ? text(b.employeeId) : null;
    const scopeId = teamId ?? (employeeId ? personalScope(employeeId) : FIRM_POLICY);
    const membersOnly = b.memberDefaultsOnly === true;
    check(!membersOnly || scopeId !== FIRM_POLICY, '律所基础规则请使用原配置入口');
    const structured = b.configuration !== undefined;
    check(b.basis === 'received', '案件绩效统一按累计净到账结算');
    return this.db.$transaction(async tx => {
      const r = await this.rights(tx);
      check(r.admin || (teamId ? r.lead.includes(teamId) : employeeId
        ? employeeId === r.employeeId && r.canPersonal
        : r.canFirm), '仅超级管理员、获授权的律所规则维护人或对应负责人可设置规则', 403);
      // Older clients sent routing with the initial rule. Only the administrator retains that compatibility.
      const changeRouting = b.financeIds !== undefined || b.directorId !== undefined || b.exceptionReviewerId !== undefined;
      check(!changeRouting || r.admin && !structured && !membersOnly, '财务及审批账号由超级管理员在财务与审批授权中独立配置', 403);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scopeId},2))`;
      if (changeRouting && scopeId === FIRM_POLICY) {
        check(!await tx.casePayFirmRouting.findUnique({ where: { scopeId } }),
          '请在财务与审批授权中更新律所基础授权', 409);
      }
      if (teamId) check(await tx.professionalTeam.count({ where: { id: teamId, ...activeTeam } }), '团队不可用');
      if (employeeId) check(await tx.employee.count({ where: { id: employeeId, ...activeEmployee } }), '人员不可用');
      const old = await tx.casePayPolicy.findUnique({ where: { scopeId } });
      check((old?.version ?? 0) === b.version, '规则已更新，请刷新', 409);
      const terms = policyTerms(b.configuration ?? {}, scopeId === FIRM_POLICY);
      const preset=b.branchTemplateVersion===undefined?undefined:
        await this.branchPreset(tx,r.employeeId,r.lead,r.canPersonal);
      if(b.branchTemplateVersion!==undefined)check(membersOnly&&!old&&preset?.version===b.branchTemplateVersion&&
        preset?.scopes.includes(scopeId),'分所模板已变化或当前范围不适用，请重新核对',409);
      const fields = membersOnly ? policyFields(old?.fields ?? preset?.fields ?? []) : structured && !b.advanced ? [] : policyFields(b.fields);
      const formula = membersOnly ? old?.formula ?? preset?.formula ?? '基数' : structured && !b.advanced
        ? terms.distributionRate === null ? '基数' : '基数 * ' + terms.distributionRate + ' / 100'
        : text(b.formula, 250);
      calculate(formula, Object.fromEntries(['基数', ...fields].map(f => [f, new D(1)])), true);
      const memberInput = b.memberRules === undefined ? old?.memberRules ?? [] : b.memberRules;
      const priorRules = membersOnly ? readMemberRules(old?.memberRules ?? [], fields) : [];
      const memberRules = readMemberRules(
        Array.isArray(memberInput) && (structured || membersOnly)
          ? memberInput.map(entry => {
              const member = object(entry);
              const formula = membersOnly
                ? priorRules.find(rule => rule.employeeId === member.employeeId)?.formula
                : b.advanced ? member.formula : undefined;
              return { ...member, formula: formula || MEMBER_PERCENT_FORMULA };
            })
          : memberInput,
        fields,
      );
      if (teamId) {
        const roster = await tx.professionalTeamMember.findMany({
          where: { professionalTeamId: teamId, startedAt: { lte: new Date() }, endedAt: null,
            employee: activeEmployee, employeeId: { in: memberRules.map(m => m.employeeId) } },
          select: { employeeId: true },
        });
        check(new Set(roster.map(m => m.employeeId)).size === memberRules.length, '个人规则只能配置给当前团队的在职成员');
      } else {
        check(await tx.employee.count({
          where: { ...activeEmployee, id: { in: memberRules.map(m => m.employeeId) } },
        }) === memberRules.length, '成员不可用');
      }
      const routing = changeRouting ? await this.routingValues(tx, b, scopeId) : undefined;
      const configuration = membersOnly
        ? old ? undefined : { ...policyTerms({}, false), advanced: !!preset }
        : structured ? { ...terms, advanced: b.advanced === true } : undefined;
      const data = { basis: 'received', formula, fields, memberRules, configuration };
      await tx.casePayPolicy.upsert({
        where: { scopeId },
        create: { scopeId, teamId, employeeId, financeIds: [], routingInherited: scopeId !== FIRM_POLICY, ...data, ...routing },
        update: { ...data, ...routing, ...(routing ? { routingVersion: { increment: 1 } } : {}), version: { increment: 1 } },
      });
      await payLog(tx, this.actor, scopeId, 'CASE_PAY_POLICY', { ...data, version: (old?.version ?? 0) + 1 }, old);
    });
  }

  async routing(raw: unknown) {
    check(this.actor.isSystemSuperAdmin, '仅超级管理员可调整财务与审批授权', 403);
    const b = object(raw);
    const scopeId = text(b.scopeId);
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scopeId},2))`;
      const policy = await tx.casePayPolicy.findUnique({ where: { scopeId } });
      const isFirm = scopeId === FIRM_POLICY;
      const standalone = isFirm ? await tx.casePayFirmRouting.findUnique({ where: { scopeId } }) : null;
      check(isFirm || policy, '请先保存对应范围的结算规则', 409);
      const version = standalone?.version ?? policy?.routingVersion ?? 0;
      check(version === b.version, '授权已变更，请刷新获取最新版本', 409);
      const data = await this.routingValues(tx, b, scopeId);
      if (isFirm) {
        const config = { ...routingFields(data), version: version + 1 };
        await tx.casePayFirmRouting.upsert({ where: { scopeId }, create: { scopeId, ...config }, update: config });
      } else {
        await tx.casePayPolicy.update({ where: { scopeId }, data: { ...data, routingVersion: { increment: 1 } } });
      }
      await payLog(tx, this.actor, scopeId, 'CASE_PAY_ROUTING', { ...data, version: version + 1 },
        { ...routingFields(standalone ?? policy), routingInherited: policy?.routingInherited ?? false, version });
    });
  }

  private async routingValues(tx: Tx, b: Record<string, unknown>, scopeId: string) {
    if (b.routingInherited === true) {
      check(scopeId !== FIRM_POLICY, '律所基础授权不能继承');
      return { routingInherited: true, financeIds: [], directorId: null, exceptionReviewerId: null };
    }
    check(Array.isArray(b.financeIds) && b.financeIds.length <= 100, '财务授权无效');
    const financeIds = [...new Set(b.financeIds.map(id => text(id)))];
    const directorId = text(b.directorId);
    const exceptionReviewerId = b.exceptionReviewerId ? text(b.exceptionReviewerId) : null;
    check(!financeIds.includes(directorId) && (!exceptionReviewerId || !financeIds.includes(exceptionReviewerId)),
      '工资主任和专项审核人须与财务账号分开');
    const accounts = [...new Set([...financeIds, directorId, ...(exceptionReviewerId ? [exceptionReviewerId] : [])])];
    check(await tx.user.count({ where: { id: { in: accounts }, status: 'ENABLED' } }) === accounts.length,
      '财务或审核账号不可用');
    if (exceptionReviewerId) {
      const reviewer = await new AuthorizationContextLoader(tx).load(exceptionReviewerId);
      check(reviewer.permissionCodes.some(code => code === 'case.read' || code === 'performance.read' || code === FIRM_RULE_PERMISSION),
        '专项审核人需要案件绩效访问权限', 409);
    }
    return { routingInherited: false, financeIds, directorId, exceptionReviewerId };
  }
  async cost(raw: unknown) {
    const b = object(raw),
      period = payPeriod(b.period);
    const teamId = settlementTeam(b);
    const amount = decimal(b.amount, '月度成本');
    check(amount.gte(0), '月度成本不能为负');
    return this.db.$transaction(async (tx) => {
      const r = await this.rights(tx);
      checkInitiator(r.employeeId, teamId, r.lead);
      const scope = teamId ?? personalScope(r.employeeId);
      await lockCost(tx, scope, period);
      const key = { scope_period: { scope, period } };
      const old = await tx.casePayMonthCost.findUnique({ where: key });
      check((old?.version ?? 0) === b.version, '月度成本已更新，请刷新', 409);
      check(amount.gte(await allocated(tx, teamId, r.employeeId, period)), '月度成本低于已分摊金额');
      await tx.casePayMonthCost.upsert({
        where: key,
        create: { scope, period, amount },
        update: { amount, version: { increment: 1 } },
      });
      await payLog(tx, this.actor, scope, 'CASE_PAY_COST', { period, amount: amount.toString() });
    });
  }
  async save(raw: unknown): Promise<string>;
  async save(raw: unknown, preview: true): Promise<DistributionPreview>;
  async save(raw: unknown, preview = false) {
    const b = object(raw),
      teamId = settlementTeam(b),
      caseId = text(b.caseId),
      period = payPeriod(b.period);
    const inputs = object(b.inputs),
      basis = decimal(b.basisAmount, '本期基数');
    check(basis.gt(0), '本期基数须大于零');
    check(Array.isArray(b.lines) && b.lines.length <= 200, '分配明细无效');
    const items = b.lines.map(object);
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${caseId},0))`;
      if (b.id) await tx.$queryRaw`SELECT id FROM case_settlement WHERE id=${text(b.id)} FOR UPDATE`;
      const r = await this.rights(tx);
      const old = await tx.caseSettlement.findUnique({ where: { caseId }, include: { lines: true } });
      const shared = !!b.id && old?.id === b.id && old.status === 'DRAFT' && this.actor.permissionCodes.includes('case.read') &&
        !!await tx.casePayShare.count({
        where: { settlementId: old.id, ...r.share, canEdit: true },
      });
      checkInitiator(r.employeeId, shared ? null : teamId, r.memberTeams);
      const ownerEmployeeId = teamId ? null : old?.ownerEmployeeId ?? r.employeeId;
      const scopeMatches = old?.teamId === teamId && old.ownerEmployeeId === ownerEmployeeId;
      await lockCaseReceiptLedger(tx, [caseId]);
      const source = (await this.sourceCandidates('', caseId, tx, teamId, r, false, shared)).available[0];
      check(source, '案件或关联合同不可访问', 404);
      check(b.id ? old?.id === b.id && scopeMatches && old.period === period && old.status === 'DRAFT' &&
        old.version === b.version : !old, '该案件已有结算主单，或草稿已变更，请刷新', 409);
      check(teamId || shared || ownerEmployeeId === r.employeeId, '无权编辑他人的个人结算草稿', 403);

      const available = await tx.casePayPolicy.findMany({
        where: { scopeId: { in: [teamId ?? personalScope(ownerEmployeeId), FIRM_POLICY, ...(old ? [old.policyId] : [])] } },
      });
      const firm = available.find(p => p.scopeId === FIRM_POLICY);
      const applicable = available.find(p => p.scopeId === (teamId ?? personalScope(ownerEmployeeId))) ?? firm;
      const savedSnapshot = old ? object(old.snapshot) : {};
      const retain = b.id && old && b.recalculate !== true ? old : null;
      const reference = retain ? available.find(p => p.scopeId === retain.policyId) : applicable;
      check(reference, '请先配置适用规则，或刷新读取新规则', 409);
      const savedCalculation = savedSnapshot.calculation as Pick<typeof reference, 'formula' | 'fields' | 'memberRules' | 'configuration'> | undefined;
      const policy = retain && savedCalculation
        ? { ...reference, ...savedCalculation, version: Number(savedSnapshot.policyVersion) }
        : reference;
      check(policy.version === b.policyVersion && (!b.policyId || b.policyId === policy.scopeId) &&
        (!retain || policy.version === savedSnapshot.policyVersion), '请刷新读取对应规则，或明确选择重新计算草稿', 409);
      const limit = decimal(source.received, '累计净到账');
      check(basis.lte(limit), '本期基数不能超过累计净到账');
      check(basis.eq(limit) || retain && retain.basisAmount.eq(basis) && (savedSnapshot.calculation === undefined || savedSnapshot.legacyPartialBasis === true) &&
        object(savedSnapshot.source).received === source.received, '本期基数须等于财务确认的累计净到账');
      const firmTerms = policyTerms(retain ? savedSnapshot.firmTerms ?? {} : firm?.configuration ?? {}, true);
      const ownTerms = policyTerms(policy.configuration ?? {}, policy.scopeId === FIRM_POLICY);
      const deductions = planDeductions(b.deductions, [...new Set([...firmTerms.deductionCodes, ...ownTerms.deductionCodes])]);
      const deductionTotal = deductions.reduce((sum, deduction) => sum.add(deduction.amount), new D(0));
      const reason = typeof b.planReason === 'string' ? b.planReason.trim() : '';
      check(reason.length <= 300, '方案调整原因最多 300 字');
      const legacyLead = old && teamId && !old.responsibleEmployeeId && !r.lead.includes(teamId)
        ? await tx.professionalTeamMember.findFirst({
          where: { professionalTeamId: teamId, memberRole: 'LEAD', startedAt: { lte: new Date() },
            endedAt: null, employee: activeEmployee },
          orderBy: [{ startedAt: 'asc' }, { employeeId: 'asc' }], select: { employeeId: true },
        }) : null;
      const responsibleEmployeeId = old?.responsibleEmployeeId ?? ownerEmployeeId ?? legacyLead?.employeeId ?? r.employeeId;
      const requestedResponsible = b.responsibleEmployeeId ? text(b.responsibleEmployeeId) : responsibleEmployeeId;
      if (requestedResponsible !== responsibleEmployeeId) {
        check(teamId && r.lead.includes(teamId) && !shared, '仅本团队负责人可指定结算负责人', 403);
        check(await tx.professionalTeamMember.count({ where: {
          professionalTeamId: teamId, employeeId: requestedResponsible, memberRole: 'LEAD',
          startedAt: { lte: new Date() }, endedAt: null, employee: activeEmployee,
        }}), '请选择本团队在任负责人', 403);
      }
      const rawCaseRate = b.caseDistributionRate ?? (retain ? savedSnapshot.caseDistributionRate : undefined);
      const caseRate = rawCaseRate === undefined ? undefined : decimal(rawCaseRate, '本案可分配比例', 4);
      check(!caseRate || caseRate.gte(0) && caseRate.lte(100), '本案可分配比例须在 0% 至 100% 之间');
      check(!caseRate || !retain || savedSnapshot.caseDistributionRate !== undefined,
        '请明确选择重新计算后再采用本案可分配比例', 409);
      const formula = caseRate ? '基数 * ' + caseRate.toString() + ' / 100' : policy.formula;
      const memberRules = policy.memberRules as MemberRule[];
      const selectedIds = new Set(items.map((item) => item.employeeId));
      const fields = referencedFields(policyFields(policy.fields), [
        formula,
        ...memberRules.filter((rule) => selectedIds.has(rule.employeeId)).map((rule) => rule.formula),
      ]);
      const values = Object.fromEntries(fields.map((f) => [f, decimal(inputs[f], f, 4)]));
      const gross = calculate(formula, { 基数: basis, ...values });
      const cost = decimal(b.allocatedCost ?? '0', '本案分摊成本');
      const scope = teamId ?? personalScope(ownerEmployeeId);
      await lockCost(tx, scope, period);
      check(cost.gte(0) && gross.gte(cost), '分摊成本须在零与本案可分配金额之间');
      if (cost.gt(0)) {
        const budget = await tx.casePayMonthCost.findUnique({ where: { scope_period: { scope, period } } });
        check(
          budget &&
            cost
              .add(await allocated(tx, teamId, ownerEmployeeId, period, b.id ? text(b.id) : undefined))
              .lte(budget.amount),
          '超过本月剩余可分摊成本',
        );
      }
      const pool = gross.sub(cost).sub(deductionTotal);
      check(pool.gte(0) && pool.lte(basis), '扣款及可分配金额须在累计净到账范围内');
      const roster = teamId
        ? await tx.professionalTeamMember.findMany({
            where: {
              professionalTeamId: teamId,
              endedAt: null,
              startedAt: { lte: new Date() },
              employee: activeEmployee,
            },
            select: { employee: employees },
          })
        : (
            await tx.employee.findMany({
              where: { ...activeEmployee, id: { in: items.map((i) => text(i.employeeId)) } },
              select: personFields,
            })
          ).map((employee) => ({ employee }));
      const seen = new Set<string>();
      const lines = items.map((item) => {
        const employee = roster.find((m) => m.employee.id === item.employeeId)?.employee;
        check(
          employee && !seen.has(employee.id),
          teamId ? '成员须属于当前团队且只能分配一次' : '请选择在职员工，每人只能分配一次',
        );
        seen.add(employee.id);
        const rule = memberRules.find((r) => r.employeeId === employee.id);
        const rate = rule && ((!caseRate && !policy.configuration) || item.rate === undefined)
            ? new D(rule.rate) : decimal(item.rate, '比例', 4),
          adjustment = decimal(item.adjustment, '调整额');
        const reason = String(item.reason ?? '').trim();
        check(
          rate.gte(0) && rate.lte(100) && reason.length <= 300 &&
            (preview || adjustment.isZero() && (!rule || rate.eq(rule.rate)) || reason),
          '请核对比例，并注明调整原因',
        );
        const commission = rule
          ? calculate(rule.formula, {
              ...values,
              基数: basis,
              可分配金额: pool,
              个人提成比例: rate,
            })
          : pool.mul(rate).div(100).toDecimalPlaces(2);
        const amount = commission.add(adjustment);
        check(amount.gte(0) && amount.lt('10000000000000000'), '分配金额超出范围');
        return {
          employeeId: employee.id,
          employeeNo: employee.employeeNo,
          name: employee.name,
          rate,
          adjustment,
          reason,
          amount,
        };
      });
      const balance = distributionBalance(pool, lines);
      if (preview) return { ...balance, lines: lines.map(({ employeeId, amount }) => ({ employeeId, amount: amount.toFixed(2) })) };
      check(!new D(balance.remainingAmount).isNegative(), '成员分配合计超过可分配金额');
      const data = {
        teamId,
        ownerEmployeeId,
        responsibleEmployeeId: requestedResponsible,
        policyId: policy.scopeId,
        allocatedCost: cost,
        caseId,
        contractId: source.contractId,
        period,
        basisAmount: basis,
        pool,
        snapshot: {
          source,
          directorId: effectiveRouting(reference, r.firmRouting)?.directorId ?? null,
          formula,
          ...(caseRate ? { caseDistributionRate: caseRate.toString() } : {}),
          policyVersion: policy.version,
          legacyPartialBasis: basis.lt(limit),
          calculation: { formula: policy.formula, fields: policy.fields, memberRules: policy.memberRules, configuration: policy.configuration },
          firmTerms,
          firmPolicyVersion: retain ? Number(savedSnapshot.firmPolicyVersion ?? 0) : firm?.version ?? 0,
          planReason: reason,
          deductions,
          customMemberIds: memberRules.filter(rule => seen.has(rule.employeeId)).map(rule => rule.employeeId),
          basis: 'received',
          previouslySubmitted: !!(savedSnapshot.submittedAt || savedSnapshot.previouslySubmitted),
          compiledBy: this.actor.userId,
          inputs: Object.fromEntries(fields.map(f => [f, values[f].toString()])),
        },
      };
      const row = old
        ? await tx.caseSettlement.update({
            where: { id: old.id },
            data: { ...data, version: { increment: 1 }, lines: { deleteMany: {}, create: lines } },
          })
        : await tx.caseSettlement.create({ data: { ...data, lines: { create: lines } } });
      await payLog(tx, this.actor, row.id, 'CASE_PAY_SAVE', { version: row.version, planReason: reason, snapshot: row.snapshot,
        basis, pool, responsibleEmployeeId: row.responsibleEmployeeId, lines },
      old ? { version: old.version, snapshot: old.snapshot, basis: old.basisAmount, pool: old.pool,
        responsibleEmployeeId: old.responsibleEmployeeId, lines: old.lines } : undefined);
      return row.id;
    });
  }
  async action(id: string, raw: unknown) {
    const b = object(raw);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM case_settlement WHERE id=${id} FOR UPDATE`;
      const r = await this.rights(tx);
      const row = await tx.caseSettlement.findFirst({
        where: { AND: [{ id }, r.fullVisible] },
        include: { lines: true },
      });
      check(row, '记录不可访问', 404);
      const editor = this.managesRow(r, row),
        finance = r.admin || r.finance.includes(row.policyId);
      check(row.version === b.version, '记录已更新，请刷新', 409);
      const action = text(b.action);
      let snapshot: Prisma.InputJsonObject | undefined;
      let status = row.status,
        remark = row.remark;
      if (action === 'delete') {
        check(editor && row.status === 'DRAFT', '仅可删除有管理权限的结算草稿', 403);
        check(!object(row.snapshot).submittedAt && !object(row.snapshot).previouslySubmitted && !await tx.operationLog.count({
          where: { targetType: 'CASE_PERFORMANCE', targetId: id, action: 'CASE_PAY_SUBMIT' },
        }), '该结算已提交过，请保留原单和审计记录', 409);
        await tx.caseSettlement.delete({ where: { id } });
        await payLog(tx, this.actor, id, 'CASE_PAY_DELETE', { version: row.version });
        return;
      }
      if (action === 'share' || action === 'unshare') {
        check(editor, '仅结算负责人或管理员可调整共享', 403);
        const user = await tx.user.findFirst({
          where: {
            ...(b.userId !== undefined ? { id: text(b.userId) } : { username: text(b.username) }),
            ...(action === 'share' ? { status: 'ENABLED' } : {}),
          },
          select: { id: true },
        });
        check(user, action === 'share' ? '未找到启用账号' : '未找到对应账号');
        const key = { settlementId: id, userId: user.id };
        const where = { settlementId_userId: key };
        const prior = await tx.casePayShare.findUnique({ where });
        let grant: { expiresAt: Date; canEdit: boolean } | null = null;
        if (action === 'share') {
          const expiresAt = new Date(text(b.expiresAt));
          check(expiresAt.getTime() > Date.now(), '共享截止时间无效');
          const canEdit = b.canEdit === true;
          check(!canEdit || row.status === 'DRAFT', '仅草稿可以授权协作编辑', 409);
          grant = { expiresAt, canEdit };
          await tx.casePayShare.upsert({ where, create: { ...key, ...grant }, update: grant });
        } else {
          check(prior, '当前共享已撤销，请刷新后重试', 409);
          await tx.casePayShare.delete({ where });
        }
        await tx.caseSettlement.update({ where: { id }, data: { version: { increment: 1 } } });
        await payLog(tx, this.actor, id, grant ? 'CASE_PAY_SHARE' : 'CASE_PAY_UNSHARE',
          { recipientId: user.id, ...grant, version: row.version + 1 }, prior);
        return;
      } else if (action === 'submit') {
        const responsible = r.employeeId && (row.responsibleEmployeeId
          ? row.responsibleEmployeeId === r.employeeId
          : row.teamId ? r.lead.includes(row.teamId) : row.ownerEmployeeId === r.employeeId);
        check(responsible && status === 'DRAFT', '当前记录无法提交，须由本单结算负责人办理', 403);
        await requireCurrentSettlementReceipts(tx, [row]);
        const source = (await this.sources('', row.caseId, tx, row.teamId, r))[0];
        const snap = object(row.snapshot);
        check(source && Object.entries(source).every(([key, value]) => {
          const original = object(snap.source)[key];
          return key === 'lawyer'
            ? (value as { id?: string } | null)?.id === (original as { id?: string } | null)?.id
            : value === original;
        }), '关联业务已变化，请重新保存草稿', 409);
        const policy = await tx.casePayPolicy.findUniqueOrThrow({ where: { scopeId: row.policyId } });
        const routing = effectiveRouting(policy, r.firmRouting);
        const routeStatus = routingStatus(policy.routingInherited ? FIRM_POLICY : policy.scopeId,
          routing, await enabledRoutingAccounts(tx, routing));
        check(routing && !routeStatus.message, routeStatus.message ?? '请配置财务与审批授权', 409);
        const members = row.teamId
          ? await tx.professionalTeamMember.count({
              where: {
                professionalTeamId: row.teamId,
                endedAt: null,
                startedAt: { lte: new Date() },
                employee: activeEmployee,
                employeeId: { in: row.lines.map((l) => l.employeeId) },
              },
            })
          : await tx.employee.count({
              where: { ...activeEmployee, id: { in: row.lines.map((l) => l.employeeId) } },
            });
        check(members === row.lines.length, '团队成员已变更，请重新分配');
        const gap = row.pool.sub(row.lines.reduce((sum, line) => sum.add(line.amount), new D(0)));
        const deductions = (snap.deductions ?? []) as ReturnType<typeof planDeductions>;
        const reasons = exceptionReasons(policyTerms(snap.firmTerms ?? {}, true), row.lines,
          deductions, row.allocatedCost, gap, row.basisAmount, row.pool);
        const reviewerId = routing.exceptionReviewerId;
        if (reasons.length) {
          check(reviewerId && reviewerId !== this.actor.userId && reviewerId !== snap.compiledBy &&
            !routing.financeIds.includes(reviewerId) &&
            await tx.user.count({ where: { id: reviewerId, status: 'ENABLED' } }),
          '本方案触发专项审核，请先配置独立的专项审核人', 409);
        }
        const allocation = await allocateRemainder(tx, row, b);
        snapshot = { ...(allocation ?? row.snapshot as Prisma.JsonObject), directorId: routing.directorId,
          submittedBy: this.actor.userId, submittedAt: new Date().toISOString(), exceptionReasons: reasons,
          exceptionReviewerId: reasons.length ? reviewerId : null, exceptionDecision: null };
        status = 'SUBMITTED';
      } else if (action === 'confirm') {
        check(finance && status === 'SUBMITTED', '仅授权财务可确认已提交记录', 403);
        const snap = object(row.snapshot);
        check(snap.submittedBy !== this.actor.userId && snap.compiledBy !== this.actor.userId, '请由其他获授权财务人员核对', 403);
        await requireCurrentSettlementReceipts(tx, [row]);
        snapshot = { ...row.snapshot as Prisma.JsonObject, financeCheckedBy: this.actor.userId };
        status = snap.exceptionReviewerId ? 'EXCEPTION_REVIEW' : 'CONFIRMED';
      } else if (action === 'review' || action === 'review-return') {
        const snap = object(row.snapshot);
        check(status === 'EXCEPTION_REVIEW' && snap.exceptionReviewerId === this.actor.userId &&
          snap.financeCheckedBy !== this.actor.userId && snap.submittedBy !== this.actor.userId &&
          snap.compiledBy !== this.actor.userId, '仅当前指定的独立专项审核人可以办理', 403);
        remark = text(b.reason, 300);
        if (action === 'review') {
          await requireCurrentSettlementReceipts(tx, [row]);
          snapshot = { ...row.snapshot as Prisma.JsonObject, exceptionDecision: { by: this.actor.userId, remark, at: new Date().toISOString() } };
          status = 'CONFIRMED';
        } else {
          snapshot = { ...(await undoRemainder(tx, row) ?? row.snapshot as Prisma.JsonObject), exceptionReviewerId: null };
          status = 'DRAFT';
        }
      } else if (action === 'return') {
        check(finance && ['SUBMITTED', 'EXCEPTION_REVIEW', 'CONFIRMED'].includes(status) && !row.payrollId,
          '当前记录不可退回', 403);
        remark = text(b.reason, 300);
        snapshot = { ...(await undoRemainder(tx, row) ?? row.snapshot as Prisma.JsonObject), exceptionReviewerId: null };
        status = 'DRAFT';
      } else check(false, '未知操作');
      await tx.caseSettlement.update({
        where: { id },
        data: { status, remark, snapshot, version: { increment: 1 } },
      });
      await payLog(tx, this.actor, id, 'CASE_PAY_' + action.toUpperCase(), {
        status,
        remark,
        leaderRemainder: snapshot?.leaderRemainder,
        snapshot,
        version: row.version + 1,
      }, { status: row.status, remark: row.remark, version: row.version });
    });
  }
}
