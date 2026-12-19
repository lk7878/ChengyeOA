import { BranchProfile, Organization, Prisma } from '@prisma/client';
import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SMART_CASE_ROLE_CODE } from '../../domain/smart-case/access-role';
import { check } from '../../domain/workflow/schema';
import { businessFields } from '../crm/workspace-business-table';
import { expenseFields, expenseKind } from '../collaboration/administrative-expenses';
import { inventoryFields, officeInventoryKinds } from '../collaboration/inventory-worksheets';
import { hash, latest, modules, permissions, posts, roleId, Structure, Tx } from './template';

export async function inspect(tx: Tx, org: Organization, p: BranchProfile) {
  const s = p.structure as unknown as Structure;
  const changes: string[] = [],
    blockers: string[] = [],
    missingTables: string[] = [];
  const fields: Prisma.CollabFieldCreateManyInput[] = [];
  const scopes = await tx.dataScope.findMany({ where: { id: { in: [s.scope, s.self] }, status: 'ENABLED' } });
  check(
    scopes.some((d) => d.id === s.scope && d.organizationId === org.id && d.scopeType === 'BRANCH') &&
      scopes.some((d) => d.id === s.self && d.scopeType === 'SELF'),
    '分所授权范围异常',
    409,
  );
  check(p.template <= latest, '当前程序版本低于分所模板，禁止降级', 409);
  const departments = await tx.organization.findMany({ where: { parentId: org.id } });
  const positions = await tx.position.findMany({
    where: { organizationId: { in: departments.map((d) => d.id) }, deletedAt: null },
  });
  const roles = await tx.role.findMany({
    where: { id: { in: Object.keys(posts).map((k) => roleId(org.id, k)) } },
    include: { permissions: { include: { permission: true } }, dataScopes: true },
  });
  const catalog = await tx.permission.findMany({
    where: { code: { in: Object.keys(posts).flatMap(permissions) }, status: 'ENABLED' },
  });
  for (const [key, [dept, title]] of Object.entries(posts)) {
    const d = s.departments[dept];
    if (d)
      check(
        departments.some((o) => o.id === d && o.type === 'DEPARTMENT' && o.status === 'ENABLED'),
        '部门归属或状态异常，请先核对 ' + dept,
        409,
      );
    else changes.push('补齐部门 ' + dept);
    const candidates = positions.filter((x) => x.organizationId === d && x.name === title);
    const standard = candidates.find((x) => x.code === 'STD_' + key.toUpperCase());
    if (!standard && candidates.length > 1) blockers.push(title + '岗位重名，请先核对');
    const position = standard ?? candidates[0];
    if (!position) changes.push('补齐岗位 ' + title);
    else if (position.status !== 'ENABLED') blockers.push(title + '岗位已停用');
    const role = roles.find((r) => r.id === roleId(org.id, key));
    check(!s.roles[key] || s.roles[key] === roleId(org.id, key), '岗位角色归属异常', 409);
    if (!role) changes.push('新增角色 ' + title);
    else if (role.id !== s.roles[key] || role.status !== 'ENABLED' || role.type !== 'BUSINESS')
      blockers.push(title + '角色冲突或已停用');
    const expected = ['lawyer', 'sales'].includes(key) ? s.self : s.scope;
    for (const code of permissions(key)) {
      const perm = catalog.find((c) => c.code === code);
      if (!perm) {
        blockers.push('缺少可用权限 ' + code);
        continue;
      }
      if (!role?.permissions.some((g) => g.permissionId === perm.id)) changes.push(title + ' 新增权限 ' + code);
      if (!role) continue;
      const scopes = role.dataScopes.filter((g) => g.resource === perm.resource);
      if (!scopes.length) changes.push(title + ' 补齐数据范围 ' + perm.resource);
      if (scopes.some((g) => g.dataScopeId !== expected))
        blockers.push(title + ' 的 ' + perm.resource + ' 数据范围已经自定义，请核对');
    }
  }
  if (s.root)
    check(
      await tx.collabWorkspace.count({ where: { id: s.root, organizationId: org.id, moduleParentId: null } }),
      '根工作区归属异常',
      409,
    );
  else
    check(
      p.template === 1 &&
        !Object.keys(s.bases).length &&
        !(await tx.collabWorkspace.count({ where: { organizationId: org.id, moduleParentId: null } })),
      '已有其他工作区或缺少根工作区',
      409,
    );
  const ids = Object.values(s.bases);
  const bases = await tx.collabBase.findMany({
    where: { id: { in: ids } },
    include: { workspace: true, driveNode: true },
  });
  check(
    bases.length === ids.length &&
      bases.every(
        (b) =>
          b.moduleSource &&
          s.bases[b.moduleSource] === b.id &&
          Object.hasOwn(modules, b.moduleSource) &&
          b.workspace.organizationId === org.id &&
          b.workspace.moduleParentId === s.root &&
          b.driveNode &&
          !b.driveNode.deletedAt,
      ),
    '业务表归属异常或已移入回收站，请先核对',
    409,
  );
  const tables = await tx.collabTable.findMany({
    where: { baseId: { in: ids } },
    include: { fields: true },
    orderBy: { id: 'asc' },
  });
  for (const [source, [label]] of Object.entries(modules)) {
    const id = s.bases[source];
    if (!id) {
      if (
        s.root &&
        (await tx.collabBase.count({
          where: { workspace: { moduleParentId: s.root }, moduleSource: source, driveNode: { deletedAt: null } },
        }))
      )
        blockers.push(label + ' 已有未关联的工作表');
      else changes.push('新增业务表 ' + label);
      continue;
    }
    const kinds =
      source === 'INVENTORY_ITEMS'
        ? officeInventoryKinds
        : source === 'INVENTORY_MOVEMENTS'
          ? [expenseKind]
          : [null];
    for (const kind of kinds) {
      const matches = tables.filter(
        (t) => t.baseId === id && !t.archived && (kind ? t.inventoryKind === kind : t.source === source),
      );
      if (
        !kind &&
        !matches.length &&
        !tables.some((t) => t.baseId === id && (t.source === source || t.name === '业务记录'))
      ) {
        changes.push(label + ' 新增业务记录表');
        missingTables.push(source);
        continue;
      }
      if (matches.length !== 1) {
        blockers.push(label + ' 的标准表缺失或重复，请先核对 ' + (kind ?? ''));
        continue;
      }
      const t = matches[0];
      const defs =
        kind === expenseKind
          ? expenseFields()
          : kind
            ? inventoryFields(kind as (typeof officeInventoryKinds)[number])
            : businessFields(source);
      let position = Math.max(-1, ...t.fields.map((f) => f.position)) + 1;
      const key = kind ? 'inventoryKey' : 'businessKey';
      for (const f of defs) {
        const value = (f.options as Record<string, unknown>)[key];
        const prior = t.fields.find(
          (g) => value && (g.options as Record<string, unknown> | null)?.[key] === value,
        );
        if (prior) {
          if (prior.archived || prior.type !== f.type)
            blockers.push(label + ' / ' + t.name + ' / ' + f.name + ' 已归档或类型不同');
          continue;
        }
        if (!value || t.fields.some((g) => g.name === f.name)) {
          blockers.push(label + ' 字段冲突 ' + f.name);
          continue;
        }
        fields.push({ ...f, tableId: t.id, position: position++ });
        changes.push(label + ' / ' + t.name + ' 新增字段 ' + f.name);
      }
    }
  }
  const plan = { changes: [...new Set(changes)], blockers: [...new Set(blockers)] };
  return {
    ...plan,
    digest: hash([org.id, p.revision, p.template, latest, plan, fields]),
    fields,
    s,
    bases,
    tables,
    missingTables,
  };
}

function secret(purpose: string) {
  const root = Buffer.from(process.env.MFA_ENCRYPTION_KEY_V1 ?? '', 'base64');
  check(root.length === 32, '缺少有效的备份密钥，已禁止重置', 409);
  return createHmac('sha256', root)
    .update('chengye-oa:branch:' + purpose + ':v1')
    .digest();
}
export async function impact(
  tx: Tx,
  org: Organization,
  p: BranchProfile,
  actor: string,
  expires = Date.now() + 300000,
) {
  check(p.mode === 'TRIAL', '正式运营分所禁止重新初始化', 409);
  check(expires > Date.now() && expires <= Date.now() + 300000, '确认已过期，请重新预览', 409);
  const { s, bases, tables, blockers, changes, digest } = await inspect(tx, org, p);
  const tableIds = tables.map((t) => t.id);
  const officeIds = (
    await tx.organization.findMany({
      where: { OR: [{ id: org.id }, { path: { startsWith: org.path + '/' } }] },
      select: { id: true },
    })
  ).map((d) => d.id);
  const ids = { in: officeIds };
  const policy = await tx.officePolicy.findUnique({ where: { organizationId: org.id } });
  const baseId = s.bases.INVENTORY_ITEMS;
  if (
    policy &&
    (!baseId || !s.expense || policy.suppliesBaseId !== baseId || policy.expenseTableId !== s.expense)
  )
    blockers.push('行政台账关联已变化');
  if (await tx.case.count({ where: { branchId: ids, deletedAt: null } })) blockers.push('存在案件');
  if (await tx.costEntry.count({ where: { organizationId: ids, deletedAt: null } }))
    blockers.push('存在财务成本');
  if (await tx.officeRequest.count({ where: { organizationId: ids } })) blockers.push('存在申领或报销单');
  if (await tx.branchStatement.count({ where: { organizationId: ids } })) blockers.push('存在智慧办案账单');
  if (
    tables.some((t) => t.originBaseId && t.originBaseId !== t.baseId) ||
    (await tx.collabTable.count({
      where: { originBaseId: { in: Object.values(s.bases) }, baseId: { notIn: Object.values(s.bases) } },
    }))
  )
    blockers.push('存在跨表移动的工作表');
  if (
    await tx.collabRelation.count({
      where: {
        OR: [
          { source: { tableId: { in: tableIds } }, target: { tableId: { notIn: tableIds } } },
          { target: { tableId: { in: tableIds } }, source: { tableId: { notIn: tableIds } } },
        ],
      },
    })
  )
    blockers.push('存在与其他台账的记录关联');
  if (
    await tx.collabRecord.count({
      where: {
        tableId: { in: tableIds },
        OR: [
          { officeRequestId: { not: null } },
          { hrEmployeeId: { not: null } },
          { financialRefund: { isNot: null } },
        ],
      },
    })
  )
    blockers.push('工作表关联了报销、员工或退款记录');
  const grants = await tx.userRole.findMany({
    where: { reason: '分所开通 ' + org.id, revokedAt: null },
    orderBy: { id: 'asc' },
  });
  const smart = await tx.role.findUnique({ where: { code: SMART_CASE_ROLE_CODE } });
  check(
    grants.every((g) => Object.keys(posts).some((k) => g.roleId === roleId(org.id, k)) || g.roleId === smart?.id),
    '分所授权标记冲突，请先核对',
    409,
  );
  const count = await tx.collabRecord.count({ where: { tableId: { in: tableIds } } });
  if (count > 10000) blockers.push('工作表记录超过在线备份上限');
  const documents = baseId ? await tx.stockDocument.findMany({ where: { baseId }, orderBy: { id: 'asc' } }) : [];
  if (documents.some((d) => d.status === 'PENDING' || d.workflowId))
    blockers.push('存在待审核或已关联审批的库存单据');
  const inventory = baseId
    ? await tx.inventoryItem.findMany({
        where: { baseId },
        include: { movements: { orderBy: { id: 'asc' } }, stocktakes: { orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      })
    : [];
  const summary = {
    tables: tables.filter((t) => !t.archived).length,
    records: count,
    items: inventory.length,
    documents: documents.length,
    grants: grants.length,
  };
  const backup = {
    profile: p,
    policy,
    grants,
    bases: bases.sort((a, b) => a.id.localeCompare(b.id)),
    tables: tables.map((t) => ({ ...t, fields: t.fields.sort((a, b) => a.id.localeCompare(b.id)) })),
    inventory,
    documents,
    records:
      count > 10000
        ? []
        : await tx.collabRecord.findMany({ where: { tableId: { in: tableIds } }, orderBy: { id: 'asc' } }),
    views: await tx.collabView.findMany({ where: { tableId: { in: tableIds } }, orderBy: { id: 'asc' } }),
    rules: await tx.worksheetRolePolicy.findMany({
      where: { tableId: { in: tableIds } },
      orderBy: { tableId: 'asc' },
    }),
  };
  const token = createHmac('sha256', secret('confirm'))
    .update(hash([org.id, org.code, org.name, actor, expires, latest, digest, backup]))
    .digest('hex');
  return { backup, preview: { name: org.name, code: org.code, expires, token, summary, blockers, changes } };
}

export async function retire(tx: Tx, actor: string, backup: Awaited<ReturnType<typeof impact>>['backup']) {
  const { profile: p, bases, tables, grants, policy } = backup;
  const id = randomUUID(),
    iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret('backup'), iv);
  cipher.setAAD(Buffer.from(id));
  const bytes = cipher.update(gzipSync(JSON.stringify(backup)));
  const final = cipher.final();
  await tx.branchBackup.create({
    data: {
      id,
      organizationId: p.organizationId,
      revision: p.revision,
      createdBy: actor,
      ciphertext: Buffer.concat([iv, cipher.getAuthTag(), bytes, final]),
    },
  });
  const tableId = { in: tables.map((t) => t.id) };
  // Retain the original IDs and foreign keys for recovery. No shared entity is hard deleted.
  await tx.worksheetRolePolicy.updateMany({
    where: { tableId },
    data: { rules: {}, invitations: {}, version: { increment: 1 } },
  });
  await tx.collabTable.updateMany({
    where: { id: tableId },
    data: { archived: true, schemaVersion: { increment: 1 } },
  });
  await tx.collabRecord.updateMany({
    where: { tableId, archived: false },
    data: { archived: true, version: { increment: 1 } },
  });
  for (const base of bases) {
    await tx.collabBase.update({
      where: { id: base.id },
      data: { inventoryManaged: false, name: '试运行归档-' + base.id, version: { increment: 1 } },
    });
    await tx.driveNode.update({
      where: { id: base.driveNode!.id },
      data: { deletedAt: new Date(), deletedBy: actor, version: { increment: 1 } },
    });
  }
  if (policy) await tx.officePolicy.delete({ where: { id: policy.id } });
  await tx.userRole.updateMany({
    where: { id: { in: grants.map((g) => g.id) } },
    data: {
      revokedAt: new Date(),
      revokedByUserId: actor,
      revokeReason: '分所试运行重新初始化，撤销原岗位授权',
      version: { increment: 1 },
    },
  });
  return id;
}
