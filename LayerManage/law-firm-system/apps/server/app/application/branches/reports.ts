import { createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { AuthorizationContext } from '../authorization/authorization-service';
import { audit, Settings } from './service';
import { hash, json, roleId, Tx } from './template';
import { primaryOffice } from './scope';

type Usage = { id: string; amount: string; pending: number; calls: number; tasks: number };
type Summary = Usage & { users: Usage[] };
type Statement = { month: string; generatedAt: string; offices: Summary[]; unassigned: Usage };
type Snapshot = Summary & { generatedAt: string; importedBy: string };
function interval(month: string) {
  check(typeof month === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(month), '请选择有效月份');
  const [y, m] = month.split('-').map(Number);
  return { gte: new Date(Date.UTC(y, m - 1, 1, -8)), lt: new Date(Date.UTC(y, m, 1, -8)) };
}
function eligible(month: string, s: Snapshot) {
  return new Date(s.generatedAt) >= interval(month).lt && !s.pending && new Prisma.Decimal(s.amount).gt(0);
}
export class BranchReports {
  constructor(
    private db: PrismaClient,
    private actor: AuthorizationContext,
  ) {}
  private async finance(tx: Tx, id: string) {
    return (
      !this.actor.previewRoleId &&
      !!this.actor.activeRoleIds?.includes(roleId(id, 'finance')) &&
      this.actor.permissionCodes.includes('cost.create') &&
      this.actor.permissionCodes.includes('cost.read') &&
      (await primaryOffice(tx, this.actor.employeeId))?.id === id
    );
  }
  async ingest(input: { payload: Statement; signature: string }) {
    check(this.actor.isSystemSuperAdmin, '仅超级管理员可以导入月报', 403);
    const secret = process.env.SMART_CASE_CLIENT_SECRET;
    check(secret && secret.length >= 32, '未配置安全月报签名密钥', 503);
    const { payload, signature } = input;
    const mac = createHmac('sha256', secret)
      .update('branch-statement:v1:' + JSON.stringify(payload))
      .digest();
    check(
      typeof signature === 'string' &&
        /^[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(mac, Buffer.from(signature, 'hex')),
      '智慧办案月报签名无效',
      403,
    );
    const { month, generatedAt, offices } = payload;
    const time = new Date(generatedAt);
    check(
      time >= interval(month).gte && time.getTime() <= Date.now() + 60000 && Array.isArray(offices),
      '月报时间无效',
    );
    return this.db.$transaction(
      async (tx) => {
        const skipped: string[] = [];
        for (const o of offices) {
          const organizationId = o.id;
          const org = await tx.organization.findFirst({
            where: { id: organizationId, type: 'BRANCH', status: 'ENABLED' },
          });
          if (!org) {
            skipped.push(organizationId);
            continue;
          }
          check(
            /^\d{1,16}\.\d{2}$/.test(o.amount) &&
              Number.isInteger(o.pending) &&
              o.pending >= 0 &&
              Array.isArray(o.users),
            '月报数据无效',
          );
          const where = { organizationId_month: { organizationId, month } };
          const old = await tx.branchStatement.findUnique({ where });
          const digest = hash({ o, month, closed: time >= interval(month).lt });
          if (old?.digest === digest) continue;
          check(!old?.costId, '该月已入账，变更须先核对原始凭证', 409);
          check(!old || new Date((old.usage as Snapshot).generatedAt) < time, '已有更新的月报，请重新导出', 409);
          const data = {
            digest,
            amount: o.amount,
            pending: o.pending,
            usage: json({ ...o, generatedAt, importedBy: this.actor.userId }),
            importedAt: new Date(),
          };
          await tx.branchStatement.upsert({ where, create: { organizationId, month, ...data }, update: data });
          await audit(tx, this.actor.userId, organizationId, 'BRANCH_STATEMENT_IMPORT', { month, digest });
        }
        return { skipped, unassigned: payload.unassigned };
      },
      { isolationLevel: 'Serializable' },
    );
  }
  async report(month: string) {
    const when = interval(month);
    const admin = this.actor.isSystemSuperAdmin;
    const local = await primaryOffice(this.db, this.actor.employeeId);
    check(admin || (local && (await this.finance(this.db, local.id))), '仅超级管理员及本分所财务可以查看', 403);
    const offices = await this.db.organization.findMany({
      where: { type: 'BRANCH', status: 'ENABLED', ...(admin ? {} : { id: local!.id }) },
      orderBy: { sort: 'asc' },
    });
    return Promise.all(
      offices.map(async (org) => {
        const ids = (
          await this.db.organization.findMany({
            where: { OR: [{ id: org.id }, { path: { startsWith: org.path + '/' } }] },
            select: { id: true },
          })
        ).map((o) => o.id);
        const branchId = { in: ids };
        const [staff, cases, paid, cost, s, profile] = await Promise.all([
          this.db.employee.count({
            where: {
              deletedAt: null,
              status: { not: 'LEAVED' },
              assignments: {
                some: {
                  organizationId: branchId,
                  assignmentType: 'PRIMARY',
                  endedAt: null,
                  startedAt: { lte: new Date() },
                },
              },
            },
          }),
          this.db.case.count({ where: { branchId, deletedAt: null, createdAt: when } }),
          this.db.payment.aggregate({
            where: {
              case: { branchId, deletedAt: null },
              deletedAt: null,
              status: 'CONFIRMED',
              confirmedAt: when,
            },
            _sum: { amount: true },
          }),
          this.db.costEntry.aggregate({
            where: {
              deletedAt: null,
              occurredAt: when,
              OR: [{ organizationId: branchId }, { organizationId: null, case: { branchId } }],
            },
            _sum: { amount: true },
          }),
          this.db.branchStatement.findUnique({
            where: { organizationId_month: { organizationId: org.id, month } },
          }),
          this.db.branchProfile.findUnique({ where: { organizationId: org.id } }),
        ]);
        const usage = s?.usage as Snapshot | undefined;
        const limits = profile?.settings as Settings | undefined;
        const users = usage
          ? await this.db.user.findMany({
              where: { id: { in: usage.users.map((u) => u.id) } },
              select: { id: true, username: true },
            })
          : [];
        const people = usage?.users.map((u) => ({
          ...u,
          name: users.find((p) => p.id === u.id)?.username ?? '历史账号',
          warning: !!limits?.personalLimit && Number(u.amount) >= 0.8 * limits.personalLimit,
        }));
        return {
          id: org.id,
          name: org.name,
          staff,
          cases,
          paid: paid._sum.amount ?? 0,
          cost: cost._sum.amount ?? 0,
          ai: usage && {
            amount: usage.amount,
            pending: usage.pending,
            calls: usage.calls,
            tasks: usage.tasks,
            people,
            generatedAt: usage.generatedAt,
            costId: s?.costId,
            digest: s?.digest,
            warning: !!limits?.monthlyLimit && Number(usage.amount) >= 0.8 * limits.monthlyLimit,
            canBook:
              !s?.costId &&
              eligible(month, usage) &&
              usage.importedBy !== this.actor.userId &&
              (await this.finance(this.db, org.id)),
          },
        };
      }),
    );
  }
  async book(id: string, input: { month: string; digest: string; confirmed: boolean }) {
    const { month, digest, confirmed } = input;
    const when = interval(month);
    check(confirmed === true, '请确认入账');
    return this.db.$transaction(
      async (tx) => {
        check(await this.finance(tx, id), '须由本分所财务核对入账', 403);
        const where = { organizationId_month: { organizationId: id, month } };
        const row = await tx.branchStatement.findUnique({ where });
        check(row && row.digest === digest, '月报已更新，请重新核对', 409);
        if (row.costId) return { costId: row.costId, repeated: true };
        const usage = row.usage as Snapshot;
        check(
          usage.importedBy !== this.actor.userId && eligible(month, usage) && Date.now() >= when.lt.getTime(),
          '请核对月份、未核算调用及经办人',
          409,
        );
        const org = await tx.organization.findUniqueOrThrow({ where: { id } });
        const cost = await tx.costEntry.create({
          data: {
            organizationId: id,
            organizationPath: org.path,
            category: 'OFFICE',
            occurredAt: new Date(when.lt.getTime() - 1),
            amount: row.amount,
            note: '智慧办案调用成本 ' + month,
            createdBy: this.actor.userId,
          },
        });
        await tx.branchStatement.update({ where, data: { costId: cost.id } });
        await audit(tx, this.actor.userId, id, 'BRANCH_STATEMENT_BOOK', { month, digest, costId: cost.id });
        return { costId: cost.id, repeated: false };
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
