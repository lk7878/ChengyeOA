import { PrismaClient, Prisma } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { check } from '../../domain/workflow/schema';
import { SMART_CASE_ROLE_CODE, SMART_CASE_PERMISSION } from '../../domain/smart-case/access-role';
import {
  createLedgers,
  ensurePosts,
  createStructure,
  json,
  latest,
  lawyerTypes,
  modules,
  organization,
  posts,
  Structure,
  templates,
  Tx,
} from './template';
import { inspect, impact, retire } from './maintenance';
import { primaryOffice } from './scope';
import { effectiveUserRoleWhere } from '../authorization/effective-user-role';

type Members = Record<string, string[]>;
export type Settings = {
  members: Members;
  hqReviewer?: string;
  threshold?: number;
  monthlyLimit?: number;
  personalLimit?: number;
  libraries: string[];
};
const grantTag = (id: string) => '分所开通 ' + id;
function amount(value: unknown) {
  if (value == null) return undefined;
  check(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0 &&
      value <= 100000000 &&
      new Prisma.Decimal(value).decimalPlaces() <= 2,
    '金额须为正数，最多两位小数',
  );
  return value;
}
async function members(tx: Tx, org: { id: string; path: string }) {
  const at = new Date();
  return tx.user.findMany({
    where: {
      status: 'ENABLED',
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: at } }],
      employee: {
        deletedAt: null,
        status: { not: 'LEAVED' },
        assignments: {
          some: {
            assignmentType: 'PRIMARY',
            startedAt: { lte: at },
            OR: [{ endedAt: null }, { endedAt: { gt: at } }],
            organization: { status: 'ENABLED', OR: [{ id: org.id }, { path: { startsWith: org.path + '/' } }] },
          },
        },
      },
    },
    select: {
      id: true,
      username: true,
      employee: { select: { id: true, name: true, type: true } },
      userRoles: {
        where: effectiveUserRoleWhere(at),
        select: {
          role: {
            select: {
              id: true,
              name: true,
              code: true,
              dataScopes: { select: { dataScope: { select: { scopeType: true, organizationId: true } } } },
            },
          },
        },
      },
    },
    orderBy: { username: 'asc' },
  });
}
export async function audit(tx: Tx, actor: string, id: string, action: string, changes: unknown) {
  await tx.operationLog.create({
    data: { userId: actor, targetId: id, targetType: 'BRANCH', action, newValues: JSON.stringify(changes) },
  });
}
export class BranchService {
  constructor(
    readonly db: PrismaClient,
    readonly actor: AuthorizationContext,
  ) {
    check(actor.isSystemSuperAdmin, '仅系统超级管理员可以配置分所', 403);
  }
  async list() {
    const branches = await this.db.organization.findMany({
      where: { type: 'BRANCH', status: 'ENABLED', isHeadquarters: false },
      orderBy: { sort: 'asc' },
      select: { id: true, name: true, code: true },
    });
    const profiles = await this.db.branchProfile.findMany();
    const smart = process.env.SMART_CASE_PUBLIC_URL;
    return {
      statementUrl: smart ? new URL('/api/billing/branch-statement', smart).href : null,
      latest,
      templates,
      posts: Object.entries(posts).map(([key, [department, name]]) => ({ key, department, name })),
      modules: Object.values(modules).map((m) => m[0]),
      branches: branches.map((o) => {
        const p = profiles.find((p) => p.organizationId === o.id);
        return {
          ...o,
          revision: p?.revision ?? 0,
          template: p?.template ?? 0,
          edition: (p?.structure as unknown as Structure)?.rollout?.version ?? p?.template ?? 0,
          configured: !!(p?.settings as Settings)?.members,
        };
      }),
    };
  }
  async preview(id: string) {
    const org = await organization(this.db, id);
    const [p, users, departments, policy, hq, workspaces] = await Promise.all([
      this.db.branchProfile.findUnique({ where: { organizationId: id } }),
      members(this.db, org),
      this.db.organization.findMany({
        where: { parentId: id },
        select: { id: true, name: true, status: true, type: true },
      }),
      this.db.officePolicy.findUnique({ where: { organizationId: id } }),
      this.db.organization.findMany({ where: { type: 'BRANCH', isHeadquarters: true, status: 'ENABLED' } }),
      this.db.collabWorkspace.count({ where: { organizationId: id, moduleParentId: null } }),
    ]);
    const settings = (p?.settings ?? {}) as Settings;
    const warnings: string[] = [];
    const numbering = await this.db.caseNumberRule.findFirst({
      where: { effectiveAt: { lte: new Date() } },
      orderBy: [{ effectiveAt: 'desc' }, { version: 'desc' }],
    });
    if (!(numbering?.branches as { organizationId: string }[] | undefined)?.some((b) => b.organizationId === id))
      warnings.push('尚未在当前案件编号规则中找到本所代码。请核对后再开放建案。');
    if (!users.length) warnings.push('尚无在职且已绑定账号的主职员工，可先初始化组织和岗位。');
    if (!p && (policy || workspaces))
      warnings.push('存在独立工作区或行政规则，请先核对归属，系统不会覆盖或重复开通。');
    const scopeIds = await this.db.organization.findMany({
      where: { OR: [{ id }, { path: { startsWith: org.path + '/' } }] },
      select: { id: true },
    });
    const people = users.map((u) => {
      const broad = u.userRoles.filter(
        (r) =>
          r.role.code === 'SYSTEM_SUPER_ADMIN' ||
          r.role.dataScopes.some(
            ({ dataScope: d }) =>
              ['ALL', 'HQ'].includes(d.scopeType) ||
              (d.organizationId && !scopeIds.some((o) => o.id === d.organizationId)),
          ),
      );
      if (broad.length)
        warnings.push(u.username + ' 还有其他范围授权，请复核 ' + broad.map((r) => r.role.name).join('、'));
      return {
        id: u.id,
        label: u.employee!.name + ' · ' + u.username,
        lawyer: lawyerTypes.includes(u.employee!.type),
        smart: u.userRoles.some((r) => r.role.code === SMART_CASE_ROLE_CODE),
      };
    });
    for (const [key, ids] of Object.entries(settings.members ?? {}))
      for (const uid of ids)
        if (!people.some((u) => u.id === uid))
          warnings.push((posts[key]?.[1] ?? '智慧办案') + '有人员已停用或调离，请重新选择');
    if (settings.members && policy?.reviewerId !== settings.members.reviewer?.[0])
      warnings.push('行政审核人已经变化，请核对交接后的实际配置');
    const central = (await Promise.all(hq.map((o) => members(this.db, o)))).flat();
    const headOffice = [];
    for (const u of central) {
      const ctx = await new AuthorizationContextLoader(this.db).load(u.id);
      if (ctx.permissionCodes.includes('approval.read') && ctx.permissionCodes.includes('approval.process'))
        headOffice.push({ id: u.id, label: u.employee!.name + ' · ' + u.username });
    }
    return {
      id,
      revision: p?.revision ?? 0,
      template: p?.template ?? 0,
      edition: (p?.structure as unknown as Structure)?.rollout?.version ?? p?.template ?? 0,
      settings: settings.members ? settings : { ...((p?.structure as unknown as Structure)?.rollout?.defaults ?? {}), ...settings },
      mode: p?.mode ?? null,
      code: org.code,
      name: org.name,
      people,
      headOffice,
      warnings,
      blocked: !p && !!(policy || workspaces),
      departments: [...new Set(Object.values(posts).map(([name]) => name))].map((name) => ({
        name,
        exists: departments.some((d) => d.name === name),
      })),
      pending: templates.filter((t) => t.version > (p?.template ?? 0)),
      structure: p?.structure ?? null,
    };
  }
  async install(id: string, input: { revision: number; target: number; confirmed: boolean }) {
    check(input?.confirmed === true && templates.some((t) => t.version === input.target), '请确认目标版本');
    return this.db.$transaction(tx => this.installTx(tx,id,input),{isolationLevel:'Serializable',timeout:60000});
  }
  async installTx(tx:Tx,id:string,input:{revision:number; target:number}) {
    await tx.$queryRaw`SELECT id FROM organization WHERE id=${id} FOR UPDATE`;
    const org = await organization(tx, id);
    const old = await tx.branchProfile.findUnique({ where: { organizationId: id } });
    if (old?.template === input.target) return { revision: old.revision, repeated: true };
    check(
      (old?.revision ?? 0) === input.revision && input.target > (old?.template ?? 0),
      '分所配置已更新，请重新预览',
      409,
    );
    if (!old)
      check(
        !(await tx.officePolicy.count({ where: { organizationId: id } })) &&
          !(await tx.collabWorkspace.count({ where: { organizationId: id, moduleParentId: null } })),
        '已有业务配置，请先核对，禁止重复创建',
        409,
      );
    const structure = old ? (old.structure as unknown as Structure) : await createStructure(tx, org);
    if (old) {
      const plan = await inspect(tx, org, old);
      check(!plan.blockers.length, plan.blockers.join('、'), 409);
      check(old.template === 1 && input.target === 2, '请先检查更新并确认增量升级', 409);
      await ensurePosts(tx, org, structure);
    }
    if (input.target >= 2 && !structure.root) {
      check(
        !(await tx.collabWorkspace.count({ where: { organizationId: id, moduleParentId: null } })),
        '已存在独立工作区，请先核对',
        409,
      );
      await createLedgers(tx, this.actor, org, structure);
    }
    const data = { template: input.target, structure: json(structure), updatedBy: this.actor.userId };
    const saved = await tx.branchProfile.upsert({
      where: { organizationId: id },
      create: { ...data, organizationId: id, settings: {}, mode: 'TRIAL' },
      update: { ...data, revision: { increment: 1 } },
    });
    await audit(tx, this.actor.userId, id, 'BRANCH_INSTALL', {
      from: old?.template ?? 0,
      to: input.target,
      revision: saved.revision,
      structure,
    });
    return { revision: saved.revision, repeated: false };
  }
  async updates(id: string) {
    return this.db.$transaction(
      async (tx) => {
        const org = await organization(tx, id);
        const p = await tx.branchProfile.findUnique({ where: { organizationId: id } });
        check(p, '请先初始化分所', 409);
        const { changes, blockers, digest } = await inspect(tx, org, p);
        return { changes, blockers, digest, revision: p.revision, latest };
      },
      { isolationLevel: 'RepeatableRead', timeout: 30000 },
    );
  }
  async resetPreview(id: string) {
    return this.db.$transaction(
      async (tx) => {
        const org = await organization(tx, id);
        const p = await tx.branchProfile.findUnique({ where: { organizationId: id } });
        check(p, '请先初始化分所', 409);
        return { ...(await impact(tx, org, p, this.actor.userId)).preview, revision: p.revision };
      },
      { isolationLevel: 'RepeatableRead', timeout: 30000 },
    );
  }
  async maintain(
    id: string,
    action: 'upgrade' | 'reset' | 'activate',
    input: {
      confirmed: boolean;
      revision: number;
      code?: string;
      expires?: number;
      token?: string;
      digest?: string;
    },
  ) {
    check(input?.confirmed === true, '请确认本次操作');
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM organization WHERE id=${id} FOR UPDATE`;
        const org = await organization(tx, id);
        const p = await tx.branchProfile.findUnique({ where: { organizationId: id } });
        check(p && p.revision === input.revision, '分所配置已更新，请刷新', 409);
        const actor = this.actor.userId;
        const data: Prisma.BranchProfileUpdateInput = { revision: { increment: 1 }, updatedBy: actor };
        let backupId: string | undefined;
        let changes: string[];
        if (action === 'reset') {
          check(
            !!org.code && input.code === org.code && Number.isSafeInteger(input.expires),
            '请核对分所编码与重置确认',
          );
          const { backup, preview } = await impact(tx, org, p, actor, input.expires);
          check(!preview.blockers.length, preview.blockers.join('、'), 409);
          check(input.token === preview.token, '影响范围已变化，请重新预览', 409);
          changes = preview.changes;
          backupId = await retire(tx, actor, backup);
          const s = p.structure as unknown as Structure;
          s.bases = {};
          delete s.expense;
          delete s.rollout;
          await ensurePosts(tx, org, s);
          await createLedgers(tx, this.actor, org, s);
          data.structure = json(s);
          data.settings = {};
          data.template = latest;
        } else {
          const plan = await inspect(tx, org, p);
          check(!plan.blockers.length, plan.blockers.join('、'), 409);
          changes = plan.changes;
          if (action === 'activate') {
            check(p.mode === 'TRIAL' && !!org.code && input.code === org.code, '请核对分所状态和编码', 409);
            check(
              (p.settings as unknown as Settings).members && p.template === latest && !changes.length,
              '请先完成升级和岗位配置',
              409,
            );
            data.mode = 'LIVE';
          } else {
            check(action === 'upgrade' && input.digest === plan.digest, '差异已变化，请重新检查更新', 409);
            if (!changes.length && p.template === latest) return { revision: p.revision, repeated: true };
            const { s, fields } = plan;
            await ensurePosts(tx, org, s);
            await createLedgers(tx, this.actor, org, s, plan.missingTables);
            if (fields.length) {
              await tx.collabField.createMany({ data: fields });
              await tx.collabTable.updateMany({
                where: { id: { in: fields.map((f) => f.tableId) } },
                data: { schemaVersion: { increment: 1 } },
              });
            }
            data.structure = json(s);
            data.template = latest;
          }
        }
        const saved = await tx.branchProfile.update({ where: { organizationId: id }, data });
        await audit(tx, actor, id, 'BRANCH_' + action.toUpperCase(), {
          backupId,
          changes,
          revision: saved.revision,
          from: p.template,
          to: saved.template,
          mode: saved.mode,
        });
        return { revision: saved.revision, backupId, repeated: false };
      },
      { isolationLevel: 'Serializable', timeout: 60000 },
    );
  }
  async configure(id: string, input: Settings & { revision: number; confirmed: boolean }) {
    check(
      input?.confirmed === true && input.members && typeof input.members === 'object',
      '请核对并确认授权名单',
    );
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM organization WHERE id=${id} FOR UPDATE`;
        const org = await organization(tx, id);
        const p = await tx.branchProfile.findUnique({ where: { organizationId: id } });
        check(p?.template === latest && p.revision === input.revision, '请完成模板升级或刷新配置', 409);
        const structure = p.structure as unknown as Structure;
        const users = await members(tx, org);
        check(
          !(await tx.officePolicy.count({
            where: {
              organizationId: {
                in: (await tx.organization.findMany({ where: { path: { startsWith: org.path + '/' } } })).map(
                  (o) => o.id,
                ),
              },
              enabled: true,
            },
          })),
          '分所下级存在独立审批规则，请先核对再配置',
          409,
        );
        const selection: Members = {};
        const keys = [...Object.keys(posts), 'smart'];
        check(
          Object.keys(input.members).every((k) => keys.includes(k)),
          '未知岗位',
        );
        for (const key of keys) {
          const ids = input.members[key] ?? [];
          check(
            Array.isArray(ids) && ids.length <= 500 && ids.every((i) => typeof i === 'string'),
            '无效成员名单',
          );
          selection[key] = [...new Set(ids)].sort();
          for (const uid of selection[key]) {
            const u = users.find((u) => u.id === uid);
            check(
              u && uid !== this.actor.userId && (await primaryOffice(tx, u.employee!.id))?.id === id,
              '仅允许选择本分所有效主职账号，不得给自己授权',
              403,
            );
            check(
              !['lawyer', 'smart'].includes(key) || lawyerTypes.includes(u.employee!.type),
              '仅律师类员工可以开通律师和智慧办案资格',
              403,
            );
          }
        }
        check(selection.reviewer.length === 1 && selection.director.length === 1, '须各选择一名行政审核人和主任');
        const reviewerId = selection.reviewer[0],
          directorId = selection.director[0];
        check(
          reviewerId !== directorId &&
            !selection.front.some((uid) => [reviewerId, directorId].includes(uid)) &&
            !selection.finance.some((uid) => [directorId, reviewerId, ...selection.front].includes(uid)),
          '盘点、行政审核、主任复核和财务付款须分岗',
        );
        const threshold = amount(input.threshold);
        const hqReviewer = input.hqReviewer || undefined;
        check(!!hqReviewer === !!threshold, '请同时设置总所复核人和触发金额');
        if (hqReviewer) {
          const a = await new AuthorizationContextLoader(tx).load(hqReviewer);
          check(
            (await primaryOffice(tx, a.employeeId))?.isHeadquarters &&
              a.permissionCodes.includes('approval.process') &&
              a.permissionCodes.includes('approval.read'),
            '总所复核人必须具有在职总所身份和审批权限',
          );
        }
        const libraries = input.libraries ?? [];
        check(
          Array.isArray(libraries) &&
            libraries.length <= 100 &&
            libraries.every((x) => typeof x === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(x)),
          '知识库标识格式无效',
        );
        const settings: Settings = {
          members: selection,
          hqReviewer,
          threshold,
          monthlyLimit: amount(input.monthlyLimit),
          personalLimit: amount(input.personalLimit),
          libraries: [...new Set(libraries)].sort(),
        };
        const previous = p.settings as unknown as Settings;
        for (const uid of [
          previous.members?.reviewer?.[0],
          previous.members?.director?.[0],
          previous.hqReviewer,
        ]) {
          if (!uid || [reviewerId, directorId, hqReviewer].includes(uid)) continue;
          check(
            !(await tx.workflowInstance.count({
              where: {
                businessType: { in: ['REIMBURSEMENT', 'OFFICE_SUPPLIES'] },
                status: 'PENDING',
                OR: [
                  { tasks: { some: { assigneeId: uid, status: { in: ['PENDING', 'WAITING'] } } } },
                  { snapshot: { path: ['nodes'], array_contains: [{ rule: { type: 'USER', ids: [uid] } }] } },
                ],
              },
            })) &&
              !(await tx.stockDocument.count({
                where: { reviewerId: uid, baseId: structure.bases.INVENTORY_ITEMS, status: 'PENDING' },
              })),
            '原审核人尚有待办，请先办理或交接',
            409,
          );
        }
        const tag = grantTag(id);
        const grants = await tx.userRole.findMany({ where: { reason: tag, revokedAt: null } });
        const desired = new Map<string, string[]>();
        for (const key of Object.keys(posts)) desired.set(structure.roles[key], selection[key]);
        if (selection.smart.length) {
          const role = await tx.role.findFirst({
            where: { code: SMART_CASE_ROLE_CODE, status: 'ENABLED', type: 'BUSINESS' },
            include: { permissions: { include: { permission: true } } },
          });
          check(
            role &&
              role.permissions.length === 1 &&
              role.permissions[0].permission.code === SMART_CASE_PERMISSION,
            '请先检查智慧办案独立角色',
            409,
          );
          desired.set(role.id, selection.smart);
        }
        for (const g of grants)
          if (!desired.get(g.roleId)?.includes(g.userId)) {
            await tx.userRole.update({
              where: { id: g.id },
              data: {
                revokedAt: new Date(),
                revokeReason: '分所岗位授权名单已调整，撤销原岗位授权',
                revokedByUserId: this.actor.userId,
                version: { increment: 1 },
              },
            });
          }
        for (const [roleId, ids] of desired) {
          const role = await tx.role.findUnique({ where: { id: roleId } });
          check(role?.status === 'ENABLED', '岗位角色已停用，请先核对', 409);
          for (const uid of ids) {
            const existing = await tx.userRole.findFirst({
              where: {
                userId: uid,
                roleId,
                revokedAt: null,
                OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
              },
            });
            if (existing)
              check(
                !existing.validUntil && existing.validFrom <= new Date(),
                '存在临时或未生效授权，请先处理',
                409,
              );
            else
              await tx.userRole.create({
                data: { userId: uid, roleId, reason: tag, grantedByUserId: this.actor.userId },
              });
          }
        }
        const policy = await tx.officePolicy.findUnique({ where: { organizationId: id } });
        const data = {
          reviewerId,
          suppliesBaseId: structure.bases.INVENTORY_ITEMS,
          expenseTableId: structure.expense,
          updatedBy: this.actor.userId,
        };
        check(
          !policy ||
            (policy.enabled &&
              policy.suppliesBaseId === data.suppliesBaseId &&
              policy.expenseTableId === data.expenseTableId),
          '原行政台账已改变，请先核对',
          409,
        );
        if (policy && policy.reviewerId !== reviewerId)
          await tx.officePolicy.update({
            where: { id: policy.id },
            data: { reviewerId, updatedBy: this.actor.userId, version: { increment: 1 } },
          });
        if (!policy) await tx.officePolicy.create({ data: { organizationId: id, ...data } });
        const saved = await tx.branchProfile.update({
          where: { organizationId: id },
          data: { settings: json(settings), updatedBy: this.actor.userId, revision: { increment: 1 } },
        });
        await audit(tx, this.actor.userId, id, 'BRANCH_CONFIGURE', {
          before: p.settings,
          settings,
          revision: saved.revision,
        });
        return { revision: saved.revision };
      },
      { isolationLevel: 'Serializable', timeout: 30000 },
    );
  }
}
