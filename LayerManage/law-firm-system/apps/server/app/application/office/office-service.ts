import type { TableRule } from '../collaboration/worksheet-roles';
import { supplyLabel, lockStock, postStock, StockService } from '../inventory/stock-service';
import { caseNumberSearch } from '../case/case-numbering';
import { createHash, randomUUID } from 'node:crypto';
import { OfficePolicy, Prisma, PrismaClient, WorkflowInstance } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { buildCaseScopeWhere } from '../case/case-scope';
import { DriveService } from '../collaboration/drive-service';
import { CostService } from '../finance/cost-service';
import { ensureExpenseSettlementFields } from '../collaboration/administrative-expenses';
import { assignInventoryNumber, officeItems } from '../collaboration/inventory-worksheets';
import { check, Values, validateValues } from '../../domain/workflow/schema';
import { routeOffice } from '../branches/route';
import { decimal, isOffice, officeFields, officeKinds, OfficeKind, officeNames, officeSchema, validateOfficeContent } from './office-schema';
type Tx = Prisma.TransactionClient;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const object = (value: unknown) => (value ?? {}) as Values;
const text = (value: unknown, max = 200) => { check(typeof value === 'string' && value.trim().length > 0 && value.length <= max, '必填内容为空或过长'); return value.trim(); };
const date = (value: unknown) => { const d = new Date(text(value, 50)); check(Number.isFinite(d.getTime()) && d.getTime() <= Date.now() + 86400000, '日期无效或晚于当前日期'); return d; };
const inPath = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');

function receiptItems(lines: Prisma.JsonValue) {
  return Array.isArray(lines) ? lines.map(line => {
    const { name, spec, itemKind } = object(line);
    return [itemKind==='CUSTOMIZED'?'定制物品':null, name, spec].filter(Boolean).join(' / ');
  }) : [];
}

export class OfficeService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private auth(permission: 'approval.read' | 'approval.apply') { new AuthorizationService().requireAction(this.actor, permission); }
  async options() {
    this.auth('approval.read');
    const organizations = await this.db.organization.findMany({ where: { status: 'ENABLED', ...(this.actor.isSystemSuperAdmin ? {} : { assignments: { some: { employeeId: this.actor.employeeId ?? '', endedAt: null, startedAt: { lte: new Date() } } } }) }, select: { id: true, name: true, path: true } });
    const policies = await this.db.officePolicy.findMany({ where: { enabled: true } });
    const orgs = await this.db.organization.findMany({ where: { id: { in: policies.map(p => p.organizationId) }, status: 'ENABLED' } });
    const allowedBases=policies.filter(p=>p.suppliesBaseId && organizations.some(o=>{const root=orgs.find(r=>r.id===p.organizationId);return root&&inPath(o.path,root.path)})).map(p=>p.suppliesBaseId!);
    const products=await this.db.inventoryItem.findMany({where:{baseId:{in:allowedBases},status:'ENABLED'},select:{id:true,baseId:true,kind:true,code:true,name:true,specification:true,unit:true}});
    const available = await this.db.stockDocument.findMany({
      where: { baseId: { in: allowedBases }, claimantId: this.actor.userId, kind: 'RECEIPT', status: 'POSTED', workflowId: null },
      select: { id: true, baseId: true, number: true, amount: true, reason: true, lines: true, occurredAt: true, supplier: true },
      orderBy: { createdAt: 'desc' },
    });
    const receipts = available.map(({ lines, ...doc }) => ({ ...doc, items: receiptItems(lines) }));
    const orgBases=Object.fromEntries(organizations.map(o=>{const root=orgs.filter(r=>inPath(o.path,r.path)).sort((a,b)=>b.path.length-a.path.length)[0];return [o.id,policies.find(p=>p.organizationId===root?.id)?.suppliesBaseId]}));
    return { products,receipts,orgBases,stockPolicies:policies.filter(p=>allowedBases.includes(p.suppliesBaseId??'')).map(p=>({organizationId:p.organizationId,baseId:p.suppliesBaseId})), organizations: organizations.filter(o => policies.some(p => { const root = orgs.find(r => r.id === p.organizationId); return root && inPath(o.path, root.path); })), fields: Object.fromEntries(officeKinds.map(k => [k, officeFields(k)])), officeItems, admin: this.actor.isSystemSuperAdmin, canApply: this.actor.permissionCodes.includes('approval.apply') };
  }
  async cases(input: { search?: string; id?: string } = {}) {
    this.auth('approval.read');
    if (!this.actor.permissionCodes.includes('case.read')) return [];
    const search = String(input.search ?? '').trim().slice(0,100);
    const rows = await this.db.case.findMany({where:{AND:[{deletedAt:null},await buildCaseScopeWhere(this.db,this.actor,'case.read'),
      input.id ? {id:input.id} : search ? {OR:[...caseNumberSearch(search),{title:{contains:search,mode:'insensitive'}},{customer:{name:{contains:search,mode:'insensitive'}}}]} : {}]},
      select:{id:true,caseNo:true,title:true,customer:{select:{name:true}}},orderBy:{createdAt:'desc'},take:30});
    return rows.map(r=>({id:r.id,name:[r.caseNo,r.customer.name,r.title].filter(Boolean).join(' · ')}));
  }
  async policies() {
    check(this.actor.isSystemSuperAdmin, '仅超级管理员可配置运营规则', 403);
    const [policies, organizations, users, tables] = await Promise.all([
      this.db.officePolicy.findMany(), this.db.organization.findMany({ where: { status: 'ENABLED' }, select: { id: true, name: true } }),
      this.db.user.findMany({ where: { status: 'ENABLED' }, select: { id: true, username: true, employee: { select: { name: true } } } }),
      this.db.collabTable.findMany({ where: { archived: false, inventoryKind: { in: ['OFFICE_REGISTER', 'ADMIN_EXPENSES'] } }, select: { id: true, name: true, baseId: true, inventoryKind: true, base: { select: { name: true } } } }),
    ]);
    return { policies, organizations, users: users.map(u => ({ id: u.id, name: `${u.employee?.name ?? u.username}（${u.username}）` })), tables };
  }
  async savePolicy(input: { organizationId: string; reviewerId: string; suppliesBaseId?: string | null; expenseTableId?: string | null; version?: number; enabled?: boolean }) {
    check(this.actor.isSystemSuperAdmin, '仅超级管理员可配置运营规则', 403);
    return this.db.$transaction(async tx => {
      const org = await tx.organization.findFirst({ where: { id: text(input.organizationId), status: 'ENABLED' } });
      check(org, '组织不可用');
      check(!await tx.branchProfile.count({where:{organizationId:{in:org.path.split('/').filter(Boolean)}}}),'该组织已由分所管理维护，请在分所管理中调整',409);
      await tx.$queryRaw`SELECT id FROM "user" WHERE id=${text(input.reviewerId)} FOR SHARE`;
      const reviewer = await tx.user.findFirst({ where: { id: text(input.reviewerId), status: 'ENABLED' } });
      check(reviewer, '审批账号不可用');
      const context = await new AuthorizationContextLoader(tx).load(reviewer.id);
      new AuthorizationService().requireAction(context, 'approval.process');
      if (input.suppliesBaseId) {
        const kinds = await tx.collabTable.findMany({ where: { baseId: input.suppliesBaseId, archived: false, inventoryKind: { in: ['OFFICE_REGISTER','OFFICE_INBOUND','OFFICE_OUTBOUND'] } } });
        check(kinds.length === 3, '请选择同时包含办公用品领用、入库、出库台账的工作表');
      }
      if (input.expenseTableId) check(await tx.collabTable.findFirst({ where: { id: input.expenseTableId, archived: false, inventoryKind: 'ADMIN_EXPENSES' } }), '费用台账无效');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`office-policy:${org.id}`},0))`;
      const old = await tx.officePolicy.findUnique({ where: { organizationId: org.id } });
      check(!old || old.version === input.version, '规则已更新，请刷新', 409);
      const data = { reviewerId: reviewer.id, suppliesBaseId: input.suppliesBaseId || null, expenseTableId: input.expenseTableId || null, enabled: input.enabled !== false, updatedBy: this.actor.userId };
      const result = old ? await tx.officePolicy.update({ where: { id: old.id }, data: { ...data, version: { increment: 1 } } }) : await tx.officePolicy.create({ data: { ...data, organizationId: org.id } });
      await tx.operationLog.create({ data: { userId: this.actor.userId, action: 'OFFICE_POLICY_SAVE', targetType: 'OFFICE_POLICY', targetId: result.id, newValues: JSON.stringify({ version: result.version, organizationId: org.id }) } });
      return result;
    });
  }
  async prepare(tx: Tx, kind: OfficeKind, organizationId: string, content: Values) {
    this.auth('approval.apply');
    check(isOffice(kind), '申请类型无效');
    const applicant = await tx.user.findFirst({ where: { id: this.actor.userId, status: 'ENABLED', employee: { deletedAt: null, status: { not: 'LEAVED' } } }, include: { employee: true } });
    check(applicant?.employee, '请先关联有效员工再发起申请');
    const org = await tx.organization.findFirst({ where: { id: organizationId, status: 'ENABLED', assignments: { some: { employeeId: applicant.employee.id, endedAt: null, startedAt: { lte: new Date() } } } } });
    check(org, '请选择本人当前任职组织', 403);
    const policies = await tx.officePolicy.findMany({ where: { enabled: true } });
    const roots = await tx.organization.findMany({ where: { id: { in: policies.map(p => p.organizationId) }, status: 'ENABLED' } });
    const root = roots.filter(r => inPath(org.path, r.path)).sort((a,b) => b.path.length - a.path.length)[0];
    const policy = root && policies.find(p => p.organizationId === root.id);
    check(policy, '该组织尚未配置申领 / 报销审批规则');
    const current = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM office_policy WHERE id=${policy.id} AND version=${policy.version} FOR SHARE`;
    check(current.length, '审核人配置已变更，请刷新后重新申请', 409);
    check(policy.reviewerId !== this.actor.userId, '不能审批本人的申请，请管理员配置其他行政审核人');
    check(kind !== 'OFFICE_SUPPLIES' || policy.suppliesBaseId, '该组织尚未关联物品台账');
    check(kind !== 'REIMBURSEMENT' || policy.expenseTableId, '该组织尚未关联费用台账');
    const values = { ...content }; delete values.approvedAmount;
    if (Array.isArray(values.lines)) values.lines=values.lines.map(l=>({...object(l)}));
    const receiptNumbers = await this.normalizeStock(tx, kind, policy, values);
    validateValues(officeFields(kind), values); validateOfficeContent(kind, values);
    await this.checkCase(tx, values);
    if (kind === 'OFFICE_SUPPLIES') for (const line of values.lines as Values[]) check(!!line.itemCode || officeItems.includes(String(line.item)), '请选择物品台账已有的物品名称');
    return { org, applicant, policy, values, receiptNumbers, schema: await routeOffice(tx,policy,kind,this.actor.userId,values.amount) };
  }
  async normalizeStock(tx: Tx, kind: OfficeKind, policy: OfficePolicy, values: Values, workflowId?:string) {
    if (kind === 'REIMBURSEMENT') {
      // Legacy in-flight requests carry a single receiptNo in their original workflow snapshot.
      check(workflowId || !Object.hasOwn(values, 'receiptLines'), '入库明细由系统生成');
      check(values.receiptNos === undefined || values.receiptNo === undefined, '不能同时提交两种入库单格式');
      const numbers: unknown = workflowId && Array.isArray(values.receiptLines)
        ? values.receiptLines.map(row => object(row).number)
        : values.receiptNos === undefined ? (values.receiptNo ? [values.receiptNo] : []) : values.receiptNos;
      check(Array.isArray(numbers) && numbers.length <= 200 && numbers.every(n => typeof n === 'string' && n.length > 0 && n.length <= 100),
        '请提交有效的采购入库单，最多200张');
      check(new Set(numbers).size === numbers.length, '同一张采购入库单不能重复选择');
      if (!workflowId) { delete values.receiptNos; delete values.receiptNo; }
      if (!numbers.length) return [];
      check(policy.suppliesBaseId, '该组织尚未关联物品台账');
      await lockStock(tx, policy.suppliesBaseId);
      const docs = await tx.stockDocument.findMany({
        where: { number: { in: numbers }, baseId: policy.suppliesBaseId, kind: 'RECEIPT',
          status: 'POSTED', claimantId: this.actor.userId },
        select: { number: true, workflowId: true, amount: true, lines: true },
      });
      check(docs.length === numbers.length, '采购入库单不可关联', 403);
      check(docs.every(d => d.workflowId === (workflowId ?? null)), '入库单已关联其他报销或关联失效，不能重复报销', 409);
      const total = docs.reduce((sum, d) => sum.add(d.amount), decimal(0));
      check(decimal(values.amount).equals(total), '报销申请金额须等于所关联采购入库单金额合计');
      if (!workflowId) {
        const byNumber = new Map(docs.map(d => [d.number, d]));
        values.receiptLines = numbers.map(number => {
          const doc = byNumber.get(number)!;
          const items = receiptItems(doc.lines);
          const summary = items.length > 3 ? items.slice(0, 3).join('、') + '等' + items.length + '项' : items.join('、');
          return { number, summary, amount: doc.amount.toNumber() };
        });
      }
      return numbers as string[];
    }
    if(kind==='OFFICE_SUPPLIES' && policy.suppliesBaseId && (await tx.collabBase.findUnique({where:{id:policy.suppliesBaseId}}))?.inventoryManaged) {
      check(Array.isArray(values.lines),'请填写申领明细');
      const selected=new Set<string>();
      for(const l of values.lines as Values[]) {
        const item=await tx.inventoryItem.findFirst({where:{baseId:policy.suppliesBaseId,status:'ENABLED',...(l.itemCode?{code:String(l.itemCode)}:{kind:'OFFICE',name:String(l.item),specification:String(l.spec),unit:String(l.unit)})}});
        check(item,'申领物品尚未建档，或规格、单位不一致');check(!selected.has(item.id),'同一物品不能重复申领，请合并数量');
        selected.add(item.id);
        if(!workflowId || l.itemCategory!==undefined) l.itemCategory=supplyLabel(item.kind);
        Object.assign(l,{itemCode:item.code,item:item.name,spec:item.specification,unit:item.unit});
      }
    }
    return [];
  }
  async checkCase(tx: Tx, values: Values) {
    if (!values.caseId) return;
    check(this.actor.permissionCodes.includes('case.read') && await tx.case.findFirst({ where: { AND: [{ id: String(values.caseId), deletedAt: null }, await buildCaseScopeWhere(this.db, this.actor, 'case.read')] }, select: { id: true } }), '关联案件不可访问', 403);
  }
  async scope(tx: Tx = this.db, write = false): Promise<Prisma.OfficeRequestWhereInput> {
    this.auth('approval.read');
    if (this.actor.isSystemSuperAdmin) return {};
    const clauses: Prisma.OfficeRequestWhereInput[] = write ? [] : [{ applicantId: this.actor.userId }];
    const policies = await tx.officePolicy.findMany({ where: { enabled: true } });
    const roots = await tx.organization.findMany({ where: { id: { in: policies.map(p => p.organizationId) }, status: 'ENABLED' } });
    const ledgers = await tx.collabTable.findMany({
      where: { baseId: { in: policies.flatMap(p => p.suppliesBaseId ? [p.suppliesBaseId] : []) },
        base: { inventoryManaged: true }, inventoryKind: 'OFFICE_OUTBOUND', archived: false },
      select: { baseId: true, rolePolicy: { select: { rules: true, invitations: true } } },
    });
    for (const policy of policies) {
      const root = roots.find(o => o.id === policy.organizationId);
      if (!root) continue;
      const path = { OR: [{ organizationPath: root.path }, { organizationPath: { startsWith: root.path.endsWith('/') ? root.path : root.path + '/' } }] };
      const ledger = ledgers.find(t => t.baseId === policy.suppliesBaseId);
      const rules = (ledger?.rolePolicy?.rules ?? {}) as unknown as Record<string, TableRule>;
      const grants = Object.keys(rules).filter(id => rules[id].level !== 'DENY' &&
        rules[id].business?.permissions.includes('inventory.outbound'));
      // Legacy ledgers without a designated issuer keep the existing reviewer workflow.
      if (policy.reviewerId === this.actor.userId) {
        if (!write) clauses.push(path);
        else if (!grants.length) clauses.push({ AND: [path, { kind: 'OFFICE_SUPPLIES' },
          { policySnapshot: { path: ['organizationId'], equals: policy.organizationId } }] });
      }
      if (!ledger || !grants.length) continue;
      const invited = object(ledger.rolePolicy?.invitations)[this.actor.userId];
      if (!grants.some(id => id === invited || this.actor.activeRoleIds?.includes(id))) continue;
      if (!await new StockService(this.db, this.actor).canIssue(ledger.baseId, tx)) continue;
      clauses.push({ AND: [path, { kind: 'OFFICE_SUPPLIES', status: { in: ['APPROVED','PARTIAL','COMPLETED'] } },
        { policySnapshot: { path: ['organizationId'], equals: policy.organizationId } },
        { policySnapshot: { path: ['suppliesBaseId'], equals: ledger.baseId } }] });
    }
    // Finance registration grants also cover reimbursement payment registration,
    // with precisely the same current organization/SELF scope as existing finance pages.
    const permissions = write ? ['cost.update', 'payment.create'] as const : ['cost.read', 'payment.read'] as const;
    for (const permission of permissions) if (this.actor.permissionCodes.includes(permission)) {
      const resolved = await new AuthorizationService(new DataScopeService(tx)).resolveScopeTargets(this.actor, permission.startsWith('cost.') ? 'cost' : 'payment', permission);
      const parts: Prisma.OfficeRequestWhereInput[] = [];
      if (resolved.all) parts.push({});
      if (resolved.employeeIds.length) parts.push({ employeeId: { in: resolved.employeeIds } });
      for (const o of resolved.organizationTargets) parts.push({ AND: [{ OR: [{ organizationPath: o.path }, ...(o.includeDescendants ? [{ organizationPath: { startsWith: o.path.endsWith('/') ? o.path : o.path + '/' } }] : [])] }, ...(o.excludedDescendantPaths ?? []).map(p => ({ NOT: { OR: [{ organizationPath: p }, { organizationPath: { startsWith: p.endsWith('/') ? p : p + '/' } }] } }))] });
      if (parts.length) clauses.push({ kind: 'REIMBURSEMENT', OR: parts });
    }
    return clauses.length ? { OR: clauses } : { id: { in: [] } };
  }
  async canRead(workflowId: string) { return !!await this.db.officeRequest.findFirst({ where: { AND: [{ workflowId }, await this.scope()] }, select: { id: true } }); }
  async list(input: { page?: string; kind?: string; issueStatus?: string; from?: string; to?: string; request?: string; workflow?: string } = {}) {
    for (const d of [input.from,input.to]) if (d) check(/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(new Date(d).getTime()), '查询日期无效');
    const range: Prisma.OfficeRequestWhereInput = { ...(isOffice(input.kind ?? '') ? { kind: input.kind } : {}), ...(input.from || input.to ? { createdAt: { ...(input.from ? { gte: new Date(input.from + 'T00:00:00+08:00') } : {}), ...(input.to ? { lte: new Date(input.to + 'T23:59:59+08:00') } : {}) } } : {}) };
    if (input.issueStatus !== undefined) {
      check(input.kind === 'OFFICE_SUPPLIES' && ['APPROVED','PARTIAL','COMPLETED'].includes(input.issueStatus), '发放状态无效');
      range.status = input.issueStatus;
    }
    const where: Prisma.OfficeRequestWhereInput = { AND: [await this.scope(), range, ...(input.request ? [{ id: input.request }] : []), ...(input.workflow ? [{ workflowId: input.workflow }] : [])] };
    const page = Number(input.page ?? 1);
    check(Number.isInteger(page) && page > 0 && page <= 100000, '页码无效');
    const [rows, total, sums, writable] = await Promise.all([
      this.db.officeRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page-1)*20, take: 20, include: { workflow: { select: { currentNode: true } }, events: { orderBy: { occurredAt: 'desc' } } } }),
      this.db.officeRequest.count({ where }),
      this.db.officeRequest.aggregate({ where, _sum: { requestedAmount: true, approvedAmount: true, paidAmount: true } }),
      this.scope(this.db, true),
    ]);
    const canExecute = await this.db.officeRequest.findMany({ where: { AND: [writable, { id: { in: rows.map(r => r.id) }, status: { in: ['APPROVED','PARTIAL'] } }] }, select: { id: true } });
    const invoiceWritable = await this.db.officeRequest.findMany({ where: { AND: [writable, { id: { in: rows.map(r => r.id) }, kind: 'REIMBURSEMENT', status: { in: ['APPROVED','PARTIAL','COMPLETED'] } }] }, select: { id: true } });
    const linkedRows = await Promise.all(rows.map(async r => {
      const links: Array<{label: string; href: string}> = [];
      // Links follow the target's current row permissions; request access never grants table access.
      const allow = async (fn: () => Promise<unknown>) => {
        try { await fn(); return true; } catch (e) {
          if ([403,404].includes(Number((e as {status?:number}).status))) return false;
          throw e;
        }
      };
      const ledgerIds = [r.ledgerRecordId, ...r.events.flatMap(e => (object(e.payload).ledgerIds as string[] | undefined) ?? [])].filter((id): id is string => !!id);
      const records = await this.db.collabRecord.findMany({ where: { id: { in: ledgerIds }, archived: false }, include: { table: true } });
      for (const record of records) {
        if (await allow(() => new DriveService(this.db, this.actor).record(record.tableId, record.id)))
          links.push({ label: record.table.name, href: `/workspaces?base=${record.table.baseId}&table=${record.tableId}&record=${record.id}` });
      }
      if (r.costEntryId && await allow(() => new CostService(this.db, { actorUserId: this.actor.userId }, this.actor).getCostEntry(r.costEntryId!)))
        links.push({ label: '财务成本记录', href: `/costs/${r.costEntryId}` });
      const invoice = [...r.events].sort((a,b) => b.createdAt.getTime()-a.createdAt.getTime()).find(e => e.kind === 'INVOICE');
      return { ...r, links, unpaidAmount: r.approvedAmount.sub(r.paidAmount).toFixed(2), invoiceReceived: invoice ? object(invoice.payload).received === true : false,
        canRegisterInvoice: invoiceWritable.some(w => w.id === r.id), status: r.status === 'PENDING' && r.workflow.currentNode === 'start' ? 'RETURNED' : r.status,
        canExecute: canExecute.some(w => w.id === r.id) };
    }));
    const scope = await this.scope();
    const dates = range.createdAt;
    const financial = { AND: [scope, { kind: 'REIMBURSEMENT' }, ...(input.request ? [{id:input.request}] : []), ...(input.workflow ? [{workflowId:input.workflow}] : [])] };
    const [approved, paid, outstanding] = await Promise.all([
      this.db.officeRequest.aggregate({where:{AND:[financial, {approvedAt:dates as Prisma.DateTimeNullableFilter}]},_sum:{approvedAmount:true,officeCost:true,customizedCost:true}}),
      this.db.officeExecution.aggregate({where:{kind:'PAY',request:financial,occurredAt:dates as Prisma.DateTimeFilter},_sum:{amount:true}}),
      this.db.officeRequest.aggregate({where:financial,_sum:{approvedAmount:true,paidAmount:true}}),
    ]);
    return { rows: linkedRows, total, page, totals: { officeCost: approved._sum.officeCost ?? 0, customizedCost: approved._sum.customizedCost ?? 0, requested: sums._sum.requestedAmount ?? 0, approved: approved._sum.approvedAmount ?? 0, paid: paid._sum.amount ?? 0, unpaid: (outstanding._sum.approvedAmount ?? decimal(0)).sub(outstanding._sum.paidAmount ?? 0) } };
  }
  async execute(id: string, input: { version: number; occurredAt: string; action?: 'INVOICE'; received?: boolean; amount?: unknown; method?: string; account?: string; proofIds?: string[]; quantities?: Record<string, unknown>; note?: string }, key: string) {
    text(key,150);
    check(input.action === undefined || input.action === 'INVOICE', '办理类型无效');
    const requestKey = `${this.actor.userId}:office:${key}`;
    const requestHash = createHash('sha256').update(JSON.stringify({ id, ...input })).digest('hex');
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey},0))`;
      await tx.$queryRaw`SELECT id FROM office_request WHERE id=${id} FOR UPDATE`;
      const r = await tx.officeRequest.findFirst({ where: { AND: [{ id }, await this.scope(tx,true)] } });
      check(r, '没有办理该申请的权限', 403);
      const replay = await tx.officeExecution.findUnique({ where: { requestKey } });
      if (replay) { check(replay.requestHash === requestHash, '请求编号已用于其他内容', 409); return replay; }
      check(r.version === input.version, '台账已更新，请刷新后操作',409);
      check((input.action === 'INVOICE' ? ['APPROVED','PARTIAL','COMPLETED'] : ['APPROVED','PARTIAL']).includes(r.status), '仅最终审批通过且未办完的申请可办理',409);
      const when = date(input.occurredAt), content = object(r.content), policy = r.policySnapshot as unknown as OfficePolicy;
      check(!r.approvedAt || when >= new Date(r.approvedAt.toISOString().slice(0,10)), '办理日期不能早于审批通过日期');
      const executionId = randomUUID();
      let status: string;
      let amount = decimal(0), payload: Values = { note: input.note ?? '' };
      if (input.action === 'INVOICE') {
        check(r.kind === 'REIMBURSEMENT' && typeof input.received === 'boolean', '请选择报销发票状态');
        const proofIds = [...new Set(input.proofIds ?? [])];
        check(!input.received || proofIds.length > 0, '确认收到发票时请上传发票附件');
        check(proofIds.length <= 20 && await tx.workflowFile.count({ where: { id: { in: proofIds }, ownerId: this.actor.userId } }) === proofIds.length, '发票附件不可用');
        check(r.ledgerRecordId, '该报销尚未生成行政费用记录');
        const record = await tx.collabRecord.findFirst({ where: { id: r.ledgerRecordId, officeRequestId: r.id, archived: false }, include: { table: { include: { fields: { where: { archived: false } } } } } });
        check(record && !record.table.archived, '关联台账已停用');
        const field = record.table.fields.find(f => object(f.options).inventoryKey === '发票是否收到');
        check(field, '关联台账缺少发票状态字段');
        const before = object(record.values)[field.id] ?? null, after = input.received ? '是' : '否';
        await tx.collabRecord.update({ where: { id: record.id }, data: { values: json({ ...object(record.values), [field.id]: after }), updatedBy: this.actor.userId, version: { increment: 1 } } });
        await tx.collabRevision.create({ data: { recordId: record.id, version: record.version+1, actorId: this.actor.userId, changes: json({ [field.id]: { before, after } }) } });
        await tx.officeRequest.update({ where: { id }, data: { version: { increment: 1 } } });
        payload = { ...payload, received: input.received, proofIds };
      } else if (r.kind === 'REIMBURSEMENT') {
        amount = decimal(input.amount); check(amount.gt(0) && amount.lte(r.approvedAmount.sub(r.paidAmount)), '付款金额须大于零且不能超过未付金额');
        const proofIds = [...new Set(input.proofIds ?? [])];
        check(proofIds.length > 0 && proofIds.length <= 20 && await tx.workflowFile.count({ where: { id: { in: proofIds }, ownerId: this.actor.userId } }) === proofIds.length, '请上传本次付款凭证');
        payload = { ...payload, method: text(input.method), account: text(input.account), proofIds };
        status = r.paidAmount.add(amount).equals(r.approvedAmount) ? 'COMPLETED' : 'PARTIAL';
        await tx.officeRequest.update({ where: { id }, data: { status, paidAmount: { increment: amount }, version: { increment:1 } } });
      } else {
        const quantities = input.quantities ?? {}, lines = content.lines as Values[], fulfilled = object(r.fulfilled);
        check(Object.keys(quantities).length > 0 && Object.keys(quantities).every(k => /^(0|[1-9]\d*)$/.test(k) && Number(k) < lines.length), '请选择有效申领明细');
        const issues = Object.entries(quantities).map(([k,v]) => ({ k, line: lines[Number(k)], quantity: decimal(v,3) })).filter(x => x.quantity.gt(0));
        check(issues.length > 0, '请填写本次实际领用数量');
        for (const issue of issues) check(issue.quantity.lte(decimal(issue.line.quantity,3).sub(decimal(fulfilled[issue.k] ?? 0,3))), '领用数量超过未发数量');
        const tables = await tx.collabTable.findMany({ where: { baseId: policy.suppliesBaseId!, inventoryKind: { in: ['OFFICE_REGISTER','OFFICE_INBOUND','OFFICE_OUTBOUND'] }, archived: false }, include: { fields: true }, orderBy: { id:'asc' } });
        check(tables.length === 3, '办公用品台账已停用，请管理员核对');
        const base = await tx.collabBase.findUniqueOrThrow({where:{id:policy.suppliesBaseId!}});
        await tx.$queryRaw`SELECT id FROM collab_workspace WHERE id=${base.workspaceId} FOR SHARE`;
        // Serialize stock decisions with manual ledger mutations.
        await tx.$queryRaw`SELECT id FROM collab_base WHERE id=${policy.suppliesBaseId} FOR UPDATE`;
        const inbound = tables.find(t => t.inventoryKind === 'OFFICE_INBOUND')!, outbound = tables.find(t => t.inventoryKind === 'OFFICE_OUTBOUND')!, register = tables.find(t => t.inventoryKind === 'OFFICE_REGISTER')!;
        const ledgerIds: string[] = [];
        if(base.inventoryManaged) {
          for(const x of issues) {
            const item=await tx.inventoryItem.findFirst({where:{baseId:base.id,...(x.line.itemCode?{code:String(x.line.itemCode)}:{kind:'OFFICE',name:String(x.line.item),specification:String(x.line.spec),unit:String(x.line.unit)})}});
            check(item,'申领物品未关联统一库存');
            ledgerIds.push(await postStock(tx,item,x.quantity.negated(),'OUTBOUND',this.actor.userId,when,`申领 ${r.id} / 发放 ${executionId}`,{officeRequestId:r.id,employeeId:r.employeeId,employeeName:r.applicantName,organizationId:r.organizationId,organizationPath:r.organizationPath,organizationName:r.organizationName}));
            fulfilled[x.k]=decimal(fulfilled[x.k]??0,3).add(x.quantity).toString();
          }
        } else {
        const pending = new Map<string, Prisma.Decimal>();
        const stockKey = (item: unknown, spec: unknown, unit: unknown) => JSON.stringify([item, spec, unit]);
        for (const x of issues) {
          const key = stockKey(x.line.item, x.line.spec, x.line.unit);
          pending.set(key, (pending.get(key) ?? decimal(0)).add(x.quantity));
        }
        const balance = new Map<string, Prisma.Decimal>();
        for (const t of [inbound,outbound]) {
          const name = t.fields.find(f => object(f.options).inventoryKey === '产品名称')?.id, qty = t.fields.find(f => object(f.options).inventoryKey === (t.id === inbound.id ? '入库数量':'出库数量'))?.id;
          const spec = t.fields.find(f => object(f.options).inventoryKey === '产品规格')?.id;
          const unit = t.fields.find(f => object(f.options).inventoryKey === '单位')?.id;
          check(name && qty && spec && unit, '库存台账缺少必要字段');
          const records = await tx.collabRecord.findMany({ where: { tableId: t.id, archived:false }, select: { values:true } });
          for (const row of records) { const v = object(row.values), product = stockKey(v[name], v[spec], v[unit]); if (pending.has(product)) balance.set(product, (balance.get(product) ?? decimal(0)).add(new Prisma.Decimal(String(v[qty] ?? 0)).mul(t.id === inbound.id ? 1 : -1))); }
        }
        for (const [item,n] of pending) check((balance.get(item) ?? decimal(0)).gte(n), `${JSON.parse(item).join(" / ")} 库存不足，本次未出库`,409);

        for (const x of issues) {
          ledgerIds.push(await writeOfficeLedger(tx, outbound.id, { '日期': when.toISOString(), '产品名称':x.line.item,'产品规格':x.line.spec,'单位':x.line.unit,'出库数量':x.quantity.toNumber(),'出库人':r.applicantName,'备注':`申请 ${r.id} / 执行 ${executionId}` }, this.actor.userId, r.id));
          fulfilled[x.k] = decimal(fulfilled[x.k] ?? 0,3).add(x.quantity).toString();
        }
        }
        const usage: Values = { '领取日期':when.toISOString(),'领取部门':r.organizationName,'领用人':r.applicantName };
        for (const x of issues) {
          const item = String(x.line.item);
          usage[item] = decimal(usage[item] ?? 0, 3).add(x.quantity).toNumber();
        }
        if(!base.inventoryManaged)ledgerIds.push(await writeOfficeLedger(tx, register.id, usage, this.actor.userId, r.id));
        status = lines.every((l,k) => decimal(fulfilled[k] ?? 0,3).equals(decimal(l.quantity,3))) ? 'COMPLETED':'PARTIAL';
        payload = { ...payload, quantities: Object.fromEntries(issues.map(x=>[x.k,x.quantity.toString()])), ledgerIds };
        await tx.officeRequest.update({ where: { id }, data: { status, fulfilled:json(fulfilled),version:{increment:1} } });
      }
      if (status === 'COMPLETED' && input.action !== 'INVOICE') {
        await tx.notification.updateMany({
          where: { type: 'TASK', relatedType: 'OFFICE_REQUEST', relatedId: id,
            deduplicationKey: { startsWith: `office-ready:${id}:` } },
          data: { isRead: true, title: r.kind === 'OFFICE_SUPPLIES' ? '办公用品已发放' : '报销已付款' },
        });
      }
      if (r.kind === 'REIMBURSEMENT' && r.ledgerRecordId) {
        const ledger = await tx.collabRecord.findUniqueOrThrow({ where: { id: r.ledgerRecordId }, include: { table: true } });
        await ensureExpenseSettlementFields(tx, ledger.tableId);
        await tx.collabEvent.create({ data: { baseId: ledger.table.baseId, kind: 'record.updated' } });
      }
      const event = await tx.officeExecution.create({ data: { id:executionId,requestId:id,kind:input.action === 'INVOICE'?'INVOICE':r.kind === 'REIMBURSEMENT'?'PAY':'ISSUE',requestKey,requestHash,payload:json(payload),amount,occurredAt:when,actorId:this.actor.userId } });
      await tx.operationLog.create({ data: { userId:this.actor.userId,action:'OFFICE_EXECUTE',targetType:'OFFICE_REQUEST',targetId:id,newValues:JSON.stringify({executionId,kind:event.kind,amount:amount.toString()}) } });
      return event;
    }, { timeout:30000 });
  }
}

// Only domain actions call this adapter. Staff never receive worksheet edit/automation rights.
export async function writeOfficeLedger(tx: Tx, tableId: string, values: Values, actorId: string, requestId: string) {
  const table = await tx.collabTable.findFirst({ where: { id:tableId,archived:false }, include:{fields:{where:{archived:false}}} });
  check(table, '关联台账已停用');
  const base = await tx.collabBase.findUniqueOrThrow({where:{id:table.baseId}});
  await tx.$queryRaw`SELECT id FROM collab_workspace WHERE id=${base.workspaceId} FOR SHARE`;
  const mapped: Values = {};
  for (const [key,value] of Object.entries(values)) {
    const field = table.fields.find(f => object(f.options).inventoryKey === key);
    check(field, `关联台账缺少字段：${key}`);
    // Department is a historical label, not an identity or permission key.
    mapped[field.id] = value;
  }
  for (const field of table.fields) check(!field.required || field.type === 'AUTONUMBER' || field.type === 'FORMULA' || mapped[field.id] !== undefined, `关联台账必填字段未映射：${field.name}`);
  await assignInventoryNumber(tx,tableId,table.fields,mapped);
  const row = await tx.collabRecord.create({data:{tableId,officeRequestId:requestId,values:json(mapped),createdBy:actorId,ownerId:actorId,updatedBy:actorId}});
  await tx.collabRevision.create({data:{recordId:row.id,version:1,actorId,changes:json(Object.fromEntries(Object.entries(mapped).map(([k,v])=>[k,{before:null as unknown,after:v}])))}});
  await tx.collabEvent.create({data:{baseId:table.baseId,kind:'record.created'}});
  return row.id;
}
export async function finalizeOffice(tx: Tx, i: WorkflowInstance) {
  if (!isOffice(i.businessType)) return false;
  const r = await tx.officeRequest.findUnique({where:{workflowId:i.id}}); check(r,'运营申请不存在');
  check(r.status === 'PENDING','运营申请状态不正确',409);
  const content = object(i.content), kind = i.businessType as OfficeKind;
  validateOfficeContent(kind,content,true);
  let officeCost:Prisma.Decimal|null=null, customizedCost:Prisma.Decimal|null=null;
  const approvedAt = new Date(); let costEntryId: string | null = null, ledgerRecordId: string | null = null;
  const amount = kind === 'REIMBURSEMENT' ? decimal(content.approvedAmount) : decimal(0);
  if (kind === 'REIMBURSEMENT') {
    const receipts = await tx.stockDocument.findMany({where:{workflowId:i.id,kind:'RECEIPT',status:'POSTED'},select:{lines:true,amount:true}});
    if (receipts.length) {
      const total = receipts.reduce((sum,d)=>sum.add(d.amount),decimal(0));
      check(total.eq(decimal(content.amount)) && total.gt(0),'入库金额与报销金额不一致');
      const custom = receipts.flatMap(d=>d.lines as Values[]).filter(l=>l.itemKind==='CUSTOMIZED')
        .reduce((sum,l)=>sum.add(decimal(l.amount)),decimal(0));
      // Allocate the approved amount once; the residual cent stays on the office portion.
      customizedCost = amount.mul(custom).div(total).toDecimalPlaces(2);
      officeCost = amount.sub(customizedCost);
    }
    const split = officeCost && customizedCost ? '；办公用品 '+officeCost.toFixed(2)+' 元，定制物品 '+customizedCost.toFixed(2)+' 元' : '';
    const cost = await tx.costEntry.create({data:{sourceWorkflowId:i.id,organizationId:r.organizationId,organizationPath:r.organizationPath,category:'OFFICE',amount,occurredAt:approvedAt,note:`${officeNames[kind]}：${content.category}；${content.reason}${split}`,caseId:content.caseId ? String(content.caseId):null,createdBy:r.applicantId}});
    costEntryId=cost.id;
    const policy=r.policySnapshot as unknown as OfficePolicy;
    await ensureExpenseSettlementFields(tx, policy.expenseTableId!);
    ledgerRecordId = await writeOfficeLedger(tx,policy.expenseTableId!,{'采购日期':String(content.date),'申请人':r.applicantName,'费用类型':['办公费','差旅费','招待费'].includes(String(content.category)) ? content.category : '其他','产品名称':content.reason,'单位':'笔','数量':1,'单价':amount.toNumber(),'发票是否收到':'否','备注':`费用类别：${content.category}；审批核准成本；审批 ${i.id}；实际付款在报销台账单独登记${split}`},i.decidedBy ?? r.applicantId, r.id);
  }
  await tx.officeRequest.update({where:{id:r.id},data:{content:json(content),approvedAmount:amount,requestedAmount:kind==='REIMBURSEMENT'?decimal(content.amount):decimal(0),status:kind==='REIMBURSEMENT'&&amount.isZero()?'COMPLETED':'APPROVED',approvedAt,costEntryId,ledgerRecordId,officeCost,customizedCost,version:{increment:1}}});
  await tx.workflowInstance.update({where:{id:i.id},data:{syncStatus:'SYNCED',syncError:null}});
  // Resolve current scoped executors; a role name or an old snapshot is not an authorization.
  if (kind === 'OFFICE_SUPPLIES' || amount.gt(0)) {
    const users = await tx.user.findMany({where:{status:'ENABLED'},select:{id:true}});
    for (const user of users) {
      const actor = await new AuthorizationContextLoader(tx).load(user.id);
      if (!actor.permissionCodes.includes('approval.read')) continue;
      const service = new OfficeService(tx as PrismaClient, actor);
      const allowed = await tx.officeRequest.findFirst({where:{AND:[{id:r.id},await service.scope(tx,true)]},select:{id:true}});
      if (!allowed) continue;
      await tx.notification.upsert({where:{deduplicationKey:`office-ready:${r.id}:${user.id}`},update:{},create:{userId:user.id,type:'TASK',title:kind === 'OFFICE_SUPPLIES'?'办公用品待发放':'报销待付款',content:`${r.applicantName}的${officeNames[kind]}已审批通过`,relatedId:r.id,relatedType:'OFFICE_REQUEST',routeUrl:`/office-operations?kind=${kind}&request=${r.id}`,deduplicationKey:`office-ready:${r.id}:${user.id}`}});
    }
  }
  return true;
}
