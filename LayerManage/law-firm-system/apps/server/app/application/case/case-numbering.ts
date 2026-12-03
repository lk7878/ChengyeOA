import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { assertExactKeys } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';

type Branch = { organizationId: string; code: string };
type RuleInput = { version: number; prefix: string; digits: number; effectiveAt: string; branches: Branch[] };
export function numberingYear(now: Date) {
  return Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(now));
}
export function validateNumberRule(input: RuleInput) {
  assertExactKeys(input, ['version', 'prefix', 'digits', 'effectiveAt', 'branches']);
  check(Number.isSafeInteger(input.version) && input.version >= 0, '规则版本无效');
  check(typeof input.prefix === 'string' && /^[A-Z][A-Z0-9]{0,11}$/.test(input.prefix), '前缀须为 1–12 位大写字母或数字，并以字母开头');
  check(Number.isSafeInteger(input.digits) && input.digits >= 4 && input.digits <= 9, '流水位数须为 4–9 位');
  check(typeof input.effectiveAt === 'string' && Number.isFinite(Date.parse(input.effectiveAt)), '生效时间无效');
  check(Array.isArray(input.branches) && input.branches.length > 0 && input.branches.length <= 500, '请配置总分所代码');
  const ids = new Set<string>(), codes = new Set<string>();
  for (const branch of input.branches) {
    assertExactKeys(branch, ['organizationId', 'code']);
    check(typeof branch.organizationId === 'string' && branch.organizationId.length > 0 && branch.organizationId.length <= 100, '请选择所属所');
    check(typeof branch.code === 'string' && /^[A-Z][A-Z0-9]{0,15}$/.test(branch.code), '所代码须为 1–16 位大写字母或数字，并以字母开头');
    check(!ids.has(branch.organizationId) && !codes.has(branch.code), '所属所和所代码均不能重复');
    ids.add(branch.organizationId); codes.add(branch.code);
  }
  return input;
}
// One lock order for configuration and allocation; no rule can change halfway through a save.
export async function lockCaseNumbers(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(713427893)`;
}
export async function allocateCaseNumber(tx: Prisma.TransactionClient, caseId: string, organizationId: string | null, now = new Date()) {
  await lockCaseNumbers(tx);
  const existing = await tx.caseNumberReservation.findUnique({ where: { caseId } });
  if (existing) return existing.number;
  const rule = await tx.caseNumberRule.findFirst({ where: { effectiveAt: { lte: now } }, orderBy: [{ effectiveAt: 'desc' }, { version: 'desc' }] });
  check(rule, '尚未配置案件编号规则，请联系超级管理员', 409);
  const branches = rule.branches as Branch[];
  const seen = new Set<string>();
  let current = organizationId, branch: Branch | undefined;
  while (current && !seen.has(current)) {
    seen.add(current);
    const org = await tx.organization.findUnique({ where: { id: current } });
    check(org?.status === 'ENABLED', '所属业务部门不可用，请重新选择');
    branch = branches.find(b => b.organizationId === current);
    if (branch) break;
    current = org.parentId;
  }
  check(branch, '所属业务部门尚未配置所属所编号，请联系超级管理员', 409);
  const year = numberingYear(now);
  // Counter scope intentionally excludes rule version and prefix: changes cannot reset issued serials.
  for (let attempt = 0; attempt < 100; attempt++) {
    const counter = await tx.caseNumberCounter.upsert({ where: { organizationId_year: { organizationId: branch.organizationId, year } },
      create: { organizationId: branch.organizationId, year, lastSerial: 1 }, update: { lastSerial: { increment: 1 } } });
    check(counter.lastSerial < 10 ** rule.digits, '本年度案件编号流水已用完，请增加流水位数', 409);
    const number = `${rule.prefix}-${branch.code}-${year}-${String(counter.lastSerial).padStart(rule.digits, '0')}`;
    if (await tx.case.findUnique({ where: { caseNo: number }, select: { id: true } }) || await tx.caseNumberReservation.findUnique({ where: { number } })) continue;
    await tx.caseNumberReservation.create({ data: { number, caseId, organizationId: branch.organizationId, organizationCode: branch.code, year, serial: counter.lastSerial, ruleVersion: rule.version } });
    return number;
  }
  check(false, '编号与历史数据冲突，请联系超级管理员检查规则', 409);
}
export class CaseNumberingService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private async admin(tx: PrismaClient | Prisma.TransactionClient = this.db) {
    const actor = await new AuthorizationContextLoader(tx).load(this.actor.userId);
    check(actor.isSystemSuperAdmin, '仅超级管理员可配置案件编号规则', 403);
    return actor;
  }
  async list() {
    await this.admin();
    const [rules, organizations, counters] = await Promise.all([
      this.db.caseNumberRule.findMany({ orderBy: { version: 'desc' } }),
      this.db.organization.findMany({ where: { status: 'ENABLED' }, select: { id: true, name: true, type: true, parentId: true, code: true }, orderBy: { sort: 'asc' } }),
      this.db.caseNumberCounter.findMany({ where: { year: numberingYear(new Date()) } }),
    ]);
    return { rules, organizations, counters, year: numberingYear(new Date()) };
  }
  async save(raw: RuleInput) {
    await this.admin();
    const input = validateNumberRule(raw);
    return this.db.$transaction(async tx => {
      await lockCaseNumbers(tx);
      const actor = await this.admin(tx);
      const latest = await tx.caseNumberRule.findFirst({ orderBy: { version: 'desc' } });
      check(input.version === (latest?.version ?? 0), '规则已更新，请刷新后重试', 409);
      const effectiveAt = new Date(input.effectiveAt);
      // Immediate changes tolerate the time spent reviewing the form, but never rewrite past issues.
      const now = new Date();
      if (effectiveAt < now) effectiveAt.setTime(now.getTime());
      check(!latest || latest.effectiveAt <= effectiveAt, '已有较晚生效的规则，请选择不早于该规则的时间', 409);
      const previousRules = await tx.caseNumberRule.findMany({ select: { branches: true } });
      const organizations = await tx.organization.findMany({ where: { status: 'ENABLED' } });
      for (const branch of input.branches) {
        const org = organizations.find(o => o.id === branch.organizationId);
        check(org, '所属组织已停用或不存在');
        const parent = organizations.find(o => o.id === org.parentId);
        check(org.type === 'FIRM' || org.type === 'BRANCH' || org.type === 'DEPARTMENT' && parent?.type === 'FIRM', '请选择总分所组织，不能为所内部门单独发号');
        let ancestor = org.parentId;
        const seen = new Set<string>();
        while (ancestor && !seen.has(ancestor)) {
          seen.add(ancestor);
          check(!input.branches.some(b => b.organizationId === ancestor), '同一组织层级不能同时配置上级所与下级所');
          ancestor = organizations.find(o => o.id === ancestor)?.parentId ?? null;
        }
        // Once used or scheduled, a code must not migrate to another organization.
        check(previousRules.every(r => !(r.branches as Branch[]).some(b => b.code === branch.code && b.organizationId !== branch.organizationId)), '所代码已被其他组织使用，不能重新分配');
        const counters = await tx.caseNumberCounter.findMany({ where: { organizationId: branch.organizationId } });
        check(counters.every(c => c.lastSerial < 10 ** input.digits - 1), '流水位数不足以容纳已发号码');
      }
      const rule = await tx.caseNumberRule.create({ data: { version: input.version + 1, prefix: input.prefix, digits: input.digits, effectiveAt, branches: input.branches, createdBy: actor.userId } });
      await tx.operationLog.create({ data: { userId: actor.userId, action: 'CASE_NUMBER_RULE_SAVE', targetType: 'CASE_NUMBER_RULE', targetId: String(rule.version), oldValues: latest ? JSON.stringify(latest) : undefined, newValues: JSON.stringify(rule) } });
      return rule;
    });
  }
}
/** Legacy serials stay searchable without changing their stored values. */
export function caseNumberSearch(keyword: string): Prisma.CaseWhereInput[] {
  return [{ caseNo: { contains: keyword, mode: 'insensitive' } }, ...(/^\d{1,9}$/.test(keyword) ? [{ contractDisplayId: Number(keyword) }] : [])];
}
