import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { MasterDataError } from '../../domain/master-data/master-data-errors';
import { FlowNode, recipientRules } from '../../domain/workflow/schema';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';

type Tx = Prisma.TransactionClient;
type Selection = Record<string, unknown>;
const open = ['PENDING', 'WAITING'];
const conflict = () => new MasterDataError('APPROVAL_HANDOVER_CHANGED', 409);
const nodes = (data: Prisma.JsonValue) => {
  const value = (data as { nodes?: FlowNode[] } | null)?.nodes;
  return Array.isArray(value) ? value.filter(Boolean) : [];
};
function copied(data: Prisma.JsonValue, id: string, selected: Selection = {}, content: Selection = {}) {
  return nodes(data).some(n => n.type === 'CC' && recipientRules(n).some(rule =>
    (rule.type === 'USER' && rule.ids?.includes(id)) ||
    (rule.type === 'FIELD' && content[rule.field!] === id) ||
    (rule.type === 'SELECT' && Array.isArray(selected[n.id]) && (selected[n.id] as string[]).includes(id))));
}
function fixed(data: Prisma.JsonValue, id: string) {
  return nodes(data).filter(n => n.type === 'APPROVAL' && n.rule?.type === 'USER' && Array.isArray(n.rule.ids) && n.rule.ids.includes(id));
}
function legacyRule(value: Prisma.JsonValue, id: string): boolean {
  const r = value as { type?: string; userIds?: string[] } | null;
  return r?.type === 'USER' && !!r.userIds?.includes(id);
}

// Keep submitted schemas immutable. Only override routing for a future visit to an approval node.
export function routedIds(selections: Selection, node: string, ids: string[]) {
  const routes = selections._employeeHandover as Record<string, Record<string, string>> | undefined;
  return ids.map(id => routes?.[node]?.[id] ?? id);
}

async function plan(tx: Tx, userId: string) {
  const related = await tx.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM workflow_instance i WHERE i.status='PENDING' AND (
      i."applicantId"=${userId} OR EXISTS (SELECT 1 FROM workflow_task t WHERE t."instanceId"=i.id
        AND t."assigneeId"=${userId} AND t.status IN ('PENDING','WAITING'))
      OR strpos(i.snapshot::text, ${userId}) > 0 OR strpos(i.selections::text, ${userId}) > 0
      OR strpos(i.content::text, ${userId}) > 0)`;
  const [pending, policies, stock, templates, legacy, oldTasks, invoices, voids] = await Promise.all([
    tx.workflowInstance.findMany({ where: { status: 'PENDING', id: { in: related.map(r => r.id) } }, select: {
      id: true, version: true, applicantId: true, currentNode: true, visit: true, businessType: true,
      snapshot: true, selections: true, content: true, title: true, caseRefundRecordId: true,
      tasks: { select: { id: true, assigneeId: true, status: true, visit: true }, orderBy: { id: 'asc' } },
    }, orderBy: { id: 'asc' } }),
    tx.officePolicy.findMany({ where: { enabled: true, reviewerId: userId }, orderBy: { id: 'asc' } }),
    tx.stockDocument.findMany({ where: { kind: 'COUNT', status: 'PENDING', reviewerId: userId },
      select: { id: true, createdBy: true, version: true, number: true }, orderBy: { id: 'asc' } }),
    tx.workflowDefinition.findMany({ where: { managedType: null, enabled: true }, orderBy: { id: 'asc' } }),
    tx.approvalDefinition.findMany({ where: { status: 'ACTIVE' }, select: { name: true, approverRule: true, nodeSchema: true } }),
    tx.approvalTask.count({ where: { assigneeId: userId, status: 'PENDING', instance: { status: 'PENDING' } } }),
    tx.invoiceRequest.count({ where: { reviewerId: userId, status: 'PENDING' } }),
    tx.payrollVoidRequest.findMany({ where: { reviewerIds: { has: userId }, status: 'PENDING' }, select: { approvedBy: true } }),
  ]);
  const manual: string[] = [];
  const routes=await tx.branchProfile.findMany({select:{settings:true}});
  if(routes.some(p=>{
    const s=p.settings as {members?:Record<string,string[]>;hqReviewer?:string};
    return s.hqReviewer===userId || ['director','reviewer'].some(k=>s.members?.[k]?.includes(userId));
  }))manual.push('请先在分所管理中更换行政审核人、主任或总所复核人');
  const assigned = { OR: [{ directorId: userId }, { exceptionReviewerId: userId }, { financeIds: { has: userId } }] };
  const [firmRoutes, localRoutes, adjustments, settlements] = await Promise.all([
    tx.casePayFirmRouting.count({ where: assigned }),
    tx.casePayPolicy.count({ where: { ...assigned, routingInherited: false } }),
    tx.casePayAdjustment.count({ where: { reviewerId: userId, status: { in: ['SUBMITTED', 'REVIEW'] } } }),
    tx.caseSettlement.count({ where: { status: { in: ['SUBMITTED', 'EXCEPTION_REVIEW'] },
      snapshot: { path: ['exceptionReviewerId'], equals: userId } } }),
  ]);
  if (firmRoutes || localRoutes) manual.push('请在案件绩效中更换固定的审核、主任或财务人员');
  if (adjustments || settlements) manual.push('请先办结或退回案件绩效审核 ' + (adjustments + settlements) + ' 项');
  const excluded = new Set([userId, ...stock.map(s => s.createdBy)]);
  for (const d of templates) {
    if (copied(d.published, userId)) manual.push('请在流程设计中调整固定抄送人 · ' + d.name);
  }
  const definitions = templates.filter(d => fixed(d.published, userId).length);
  for (const d of definitions) {
    for (const n of [...fixed(d.published, userId), ...fixed(d.draft, userId)]) {
      n.rule!.ids!.forEach(id => excluded.add(id));
    }
  }
  const flows = pending.flatMap(i => {
    const tasks = i.tasks.filter(t => t.assigneeId === userId && open.includes(t.status));
    const selections = i.selections as Selection;
    if (copied(i.snapshot, userId, selections, i.content as Selection))
      manual.push('在途流程包含指定抄送人，请先办结或撤回 · ' + i.title);
    const routes = nodes(i.snapshot).filter(n => n.type === 'APPROVAL').flatMap(n => {
      const raw = n.rule?.type === 'USER' ? n.rule.ids : n.rule?.type === 'SELECT' ? selections[n.id]
        : n.rule?.type === 'FIELD' ? [(i.content as Selection)[n.rule.field!]] : [];
      if (!Array.isArray(raw)) return [];
      const ids = routedIds(selections, n.id, raw);
      return ids.includes(userId) ? [{ node: n.id, raw, ids }] : [];
    });
    if (i.applicantId === userId) {
      manual.push('本人发起的申请尚未结束，请先办结或撤回 · ' + i.title);
      return [];
    }
    if (!tasks.length && !routes.length) return [];
    if (!['CUSTOM', 'OFFICE_SUPPLIES', 'REIMBURSEMENT'].includes(i.businessType) || i.caseRefundRecordId) {
      manual.push('专项审批请在原业务中办结或撤回 · ' + i.title);
      return [];
    }
    excluded.add(i.applicantId);
    if (tasks.length) i.tasks.filter(t => (t.visit === i.visit || i.businessType !== 'CUSTOM') && t.status !== 'CANCELLED')
      .forEach(t => excluded.add(t.assigneeId));
    routes.forEach(r => r.ids.forEach(id => excluded.add(id)));
    return [{ i, tasks, routes }];
  });
  for (const d of legacy) {
    if (legacyRule(d.approverRule, userId) || (Array.isArray(d.nodeSchema) &&
      d.nodeSchema.some(n => legacyRule((n as Prisma.JsonObject)?.approverRule, userId)))) {
      manual.push('请在原审批类型中更换固定审批人 · ' + d.name);
    }
  }
  if (oldTasks) manual.push('请先办结旧版审批待办 ' + oldTasks + ' 项');
  if (invoices) manual.push('请在开票管理中改派或办结 ' + invoices + ' 项审核');
  if (voids.some(v => !v.approvedBy.includes(userId))) manual.push('请先办结工资表作废审核');
  const items = [
    ...flows.map(({ i, tasks }) => (tasks.length ? '审批待办' : '在途流程的指定审批人') + ' · ' + i.title),
    ...stock.map(s => '盘点审核 · ' + s.number),
    ...policies.map(() => '行政审核人 · 办公用品申领、报销及关联库存盘点'),
    ...definitions.map(d => '流程固定审批人 · ' + d.name),
  ];
  const revision = createHash('sha256').update(JSON.stringify([userId,
    flows.map(({ i, tasks }) => [i.id, i.version, tasks]), stock, policies.map(p => [p.id, p.version]),
    definitions.map(d => [d.id, d.revision])])).digest('hex');
  return { userId, items, manual, revision, excluded, flows, policies, stock, definitions };
}

export async function approvalOverview(tx: Tx, userId: string) {
  const p = await plan(tx, userId);
  const orgs = await tx.organization.findMany({ where: { id: { in: p.policies.map(d => d.organizationId) } }, select: { id: true, name: true } });
  p.policies.forEach((d, index) => {
    p.items[p.flows.length + p.stock.length + index] += '（' + (orgs.find(o => o.id === d.organizationId)?.name ?? d.organizationId) + '）';
  });
  return { items: p.items, manual: p.manual, revision: p.revision, excluded: [...p.excluded] };
}

export async function requireApprovalsCleared(tx: Tx, employeeId: string) {
  const [account] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "user" WHERE "employeeId"=${employeeId} FOR UPDATE`;
  if (!account) return;
  const p = await plan(tx, account.id);
  if (p.manual.length || p.items.length) throw new MasterDataError('APPROVAL_HANDOVER_REQUIRED', 409);
}

export async function transferApprovals(tx: Tx, employeeId: string, actor: string, target: string, revision: string) {
  const users = await tx.$queryRaw<{ id: string; employeeId: string }[]>`SELECT id, "employeeId" FROM "user"
    WHERE "employeeId"=${employeeId} OR id=${target} ORDER BY id FOR UPDATE`;
  const from = users.find(u => u.employeeId === employeeId)?.id;
  if (!from || from === actor || from === target) throw conflict();
  const p = await plan(tx, from);
  if (!p.items.length || revision !== p.revision) throw conflict();
  const recipient = await tx.user.findFirst({ where: { id: target, status: 'ENABLED',
    OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }],
    employee: { deletedAt: null, status: { not: 'LEAVED' } } } });
  if (!recipient || p.excluded.has(target)) throw new MasterDataError('APPROVAL_RECIPIENT_INVALID', 409);
  const context = await new AuthorizationContextLoader(tx).load(target);
  if (!context.permissionCodes.includes('approval.read') || !context.permissionCodes.includes('approval.process'))
    throw new MasterDataError('APPROVAL_RECIPIENT_INVALID', 409);
  for (const { i, tasks, routes } of p.flows) {
    const selections = i.selections as Prisma.JsonObject;
    const overrides = { ...selections._employeeHandover as Record<string, Record<string, string>> };
    for (const route of routes) {
      const map = { ...overrides[route.node] };
      route.ids.forEach((id, j) => { if (id === from) map[route.raw[j]] = target; });
      overrides[route.node] = map;
    }
    const changed = await tx.workflowInstance.updateMany({ where: { id: i.id, version: i.version, status: 'PENDING' },
      data: { version: { increment: 1 }, selections: { ...selections, _employeeHandover: overrides } } });
    if (!changed.count) throw conflict();
    for (const t of tasks) {
      const moved = await tx.workflowTask.updateMany({ where: { id: t.id, assigneeId: from, status: t.status }, data: { assigneeId: target } });
      if (!moved.count) throw conflict();
      if (t.status !== 'PENDING') continue;
      const prefix = 'workflow:' + i.id + ':' + t.id + ':';
      await tx.notification.updateMany({ where: { relatedType: 'WORKFLOW', relatedId: i.id, type: 'APPROVAL',
        OR: [{ deduplicationKey: prefix + from }, { deduplicationKey: { startsWith: 'workflow:timeout:' + t.id + ':' } }] },
        data: { isRead: true, title: '审批待办已交接' } });
      const notice = { userId: target, type: 'APPROVAL', title: '有新的审批待办', content: i.title, isRead: false,
        relatedId: i.id, relatedType: 'WORKFLOW', routeUrl: '/approvals?instance=' + i.id, deduplicationKey: prefix + target };
      await tx.notification.upsert({ where: { deduplicationKey: prefix + target }, create: notice, update: notice });
    }
    await tx.workflowLog.create({ data: { instanceId: i.id, nodeId: i.currentNode, actorId: actor,
      action: 'HANDOVER', remark: '离职审批交接给 ' + recipient.username, changes: { from, target } } });
  }
  for (const d of p.stock) {
    const moved = await tx.stockDocument.updateMany({ where: { id: d.id, status: 'PENDING', version: d.version, reviewerId: from },
      data: { reviewerId: target, version: { increment: 1 } } });
    if (!moved.count) throw conflict();
    const key = 'stock-count:' + d.id;
    await tx.notification.upsert({ where: { deduplicationKey: key }, update: { userId: target, isRead: false },
      create: { userId: target, type: 'TASK', title: '耗材盘点待审核', content: '请核对实盘数量与差异原因',
        relatedId: d.id, relatedType: 'STOCK_DOCUMENT', routeUrl: '/office-operations?stockCount=' + d.id, deduplicationKey: key } });
  }
  for (const d of p.policies) {
    const moved = await tx.officePolicy.updateMany({ where: { id: d.id, reviewerId: from, version: d.version },
      data: { reviewerId: target, version: { increment: 1 }, updatedBy: actor } });
    if (!moved.count) throw conflict();
  }
  for (const d of p.definitions) {
    for (const data of [d.published, d.draft]) {
      for (const n of fixed(data, from)) n.rule!.ids = n.rule!.ids!.map(id => id === from ? target : id);
    }
    const moved = await tx.workflowDefinition.updateMany({ where: { id: d.id, revision: d.revision },
      data: { published: d.published as Prisma.InputJsonValue, draft: d.draft as Prisma.InputJsonValue,
        revision: { increment: 1 }, version: { increment: 1 } } });
    if (!moved.count) throw conflict();
  }
  await tx.operationLog.create({ data: { userId: actor, action: 'EMPLOYEE_APPROVAL_HANDOVER', targetType: 'EMPLOYEE', targetId: employeeId,
    oldValues: JSON.stringify({ from }), newValues: JSON.stringify({ target, flows: p.flows.map(f => f.i.id),
      policies: p.policies.map(d => d.id), stock: p.stock.map(d => d.id), definitions: p.definitions.map(d => d.id) }) } });
}
