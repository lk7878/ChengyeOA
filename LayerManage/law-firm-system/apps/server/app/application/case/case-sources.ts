import { PrismaClient, Prisma } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { assertExactKeys } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';

type DB = PrismaClient | Prisma.TransactionClient;
const policyId = 'default';

async function sourcePolicy(db: DB) {
  const policy = await db.caseSourcePolicy.findUnique({ where: { id: policyId } });
  return policy ?? { id: policyId, requiredForNewCases: false, version: 0 };
}

export async function validateCaseSource(db: DB, value?: string, previous?: string) {
  if (!value || value === previous) return;
  check(await db.caseSource.findFirst({ where: { name: value, enabled: true } }), '案件来源已停用或不存在，请重新选择');
}

export async function validateNewCaseSource(tx: Prisma.TransactionClient, value?: string) {
  // Let case creations share the lock while excluding source or policy changes.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(713427899, 1)`;
  check(value || !(await sourcePolicy(tx)).requiredForNewCases, '请选择案件来源');
  await validateCaseSource(tx, value);
}

export class CaseSourceService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  async list() {
    const canManage = this.actor.isSystemSuperAdmin;
    return this.db.$transaction(async tx => ({
      canManage,
      policy: await sourcePolicy(tx),
      items: await tx.caseSource.findMany({ where: canManage ? {} : { enabled: true }, orderBy: [{ createdAt: 'asc' }, { name: 'asc' }] }),
    }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async change<T>(work: (tx: Prisma.TransactionClient, userId: string) => Promise<T>) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(713427899, 1)`;
      const actor = await new AuthorizationContextLoader(tx).load(this.actor.userId);
      check(this.actor.isSystemSuperAdmin && actor.isSystemSuperAdmin, '仅超级管理员可维护案件来源', 403);
      return work(tx, actor.userId);
    });
  }

  async savePolicy(input: { requiredForNewCases: boolean; version: number }) {
    assertExactKeys(input, ['requiredForNewCases', 'version']);
    check(typeof input.requiredForNewCases === 'boolean', '案件来源必选设置无效');
    check(Number.isSafeInteger(input.version) && input.version >= 0, '版本无效');
    return this.change(async (tx, userId) => {
      const previous = await sourcePolicy(tx);
      check(input.version === previous.version, '案件来源规则已被修改，请刷新后重试', 409);
      if (input.requiredForNewCases === previous.requiredForNewCases) return previous;
      if (input.requiredForNewCases)
        check(await tx.caseSource.findFirst({ where: { enabled: true }, select: { name: true } }), '请先启用至少一个案件来源', 409);
      const saved = await tx.caseSourcePolicy.upsert({
        where: { id: policyId },
        create: { id: policyId, requiredForNewCases: input.requiredForNewCases },
        update: { requiredForNewCases: input.requiredForNewCases, version: { increment: 1 } },
      });
      await tx.operationLog.create({ data: {
        userId, action: 'CASE_SOURCE_POLICY_SAVE', targetType: 'CASE_SOURCE_POLICY', targetId: policyId,
        oldValues: JSON.stringify(previous), newValues: JSON.stringify(saved),
      } });
      return saved;
    });
  }

  async save(input: { name: string; enabled?: boolean; version?: number }) {
    assertExactKeys(input, ['name', 'enabled', 'version']);
    check(typeof input.name === 'string' && input.name.trim().length > 0 && input.name.trim().length <= 100, '来源名称需为 1–100 个字');
    const name = input.name.trim();
    check(input.enabled === undefined || typeof input.enabled === 'boolean', '来源状态无效');
    check(input.version === undefined || Number.isSafeInteger(input.version) && input.version > 0, '版本无效');
    return this.change(async (tx, userId) => {
      const previous = await tx.caseSource.findUnique({ where: { name } });
      check(previous ? input.version === previous.version : input.version === undefined, '来源已存在或已被修改，请刷新后重试', 409);
      if (previous?.enabled && input.enabled === false && (await sourcePolicy(tx)).requiredForNewCases)
        check(await tx.caseSource.findFirst({ where: { enabled: true, name: { not: name } }, select: { name: true } }),
          '案件来源设为必选时，至少要保留一个启用的来源', 409);
      const saved = previous
        ? await tx.caseSource.update({ where: { name }, data: { enabled: input.enabled ?? previous.enabled, version: { increment: 1 } } })
        : await tx.caseSource.create({ data: { name, enabled: input.enabled ?? true } });
      await tx.operationLog.create({ data: { userId, action: 'CASE_SOURCE_SAVE', targetType: 'CASE_SOURCE', targetId: name,
        oldValues: previous ? JSON.stringify(previous) : undefined, newValues: JSON.stringify(saved) } });
      return saved;
    });
  }
}
