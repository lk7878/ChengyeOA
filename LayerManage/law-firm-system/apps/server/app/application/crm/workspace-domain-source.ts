import { caseReceiptFilter, caseReceiptRollup, paymentRefunds } from '../finance/case-net-receipts';
import { handlingLawyers } from '../case/handling-lawyer';
import { ownRegistrationDraftWhere } from '../case/own-registration-draft';
import { contractInvoiceProjection } from '../finance/invoice-worksheet-projection';
import { qualityCaseScope } from '../quality/quality-scope';
import { sopTaskScope } from '../sop/execution-scope';
import { channelScope } from '../channel/channel-scope';
import { inventoryScope } from '../inventory/inventory-scope';
import { performanceScope } from '../performance/performance-scope';
import { creatorIdsInOrganizations } from '../authorization/creator-organization';
import { buildFinancialRecordScopeWhere } from '../finance/financial-record-scope';
import { cancellablePaymentVersions } from '../finance/payment-cancellation-service';
import { archivableCancelledPaymentVersions } from '../finance/cancelled-payment-trash';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { buildCostScopeWhere, costCreatorIds } from '../finance/cost-scope';
import { INTAKE_FIELDS, ATTACHMENT_CATEGORIES } from '../case/intake-contract';
import { buildCaseScopeWhere } from '../case/case-scope';
import { CollabField, CollabRecord, CollabTable, Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { FieldProjectionService } from '../authorization/field-projection-service';
import {
  buildContractScopeWhere,
  buildCustomerVisibilityWhere,
  buildNegotiationScopeWhere,
} from '../contract/contract-scope';
import { PermissionCode } from '../../domain/authorization/authorization-types';
import type { Access } from '../collaboration/collaboration-service';
import { fail, object } from '../collaboration/collaboration-policy';
import { maskLeadPhone, maskLeadWechat } from './lead-projection';
import { auditRawL3Access } from './lead-audit';

export const domainSources = {
  QUALITY_ANALYSES:{resource:'case',edit:'quality.analysis.manage',table:'special_analysis',columns:[['name','专项分析','TEXT'],['status','分析状态','TEXT'],['createdBy','创建人','CREATED_BY'],['createdAt','创建时间','CREATED_AT'],['updatedAt','更新时间','UPDATED_AT']]},
  QUALITY_REVIEWS: {resource:'case',edit:'quality.inspection.record',table:'quality_sampling_item',columns:[['name','抽检记录','TEXT'],['status','检查状态','TEXT'],['inspectorUserId','检查人','CREATED_BY'],['createdBy','创建人','CREATED_BY'],['createdAt','创建时间','CREATED_AT'],['updatedAt','更新时间','UPDATED_AT']]},
  QUALITY_ISSUES: {resource:'case',edit:'quality.issue.manage',table:'quality_issue',columns:[['name','问题名称','TEXT'],['status','整改状态','TEXT'],['assigneeUserId','整改负责人','CREATED_BY'],['dueAt','整改期限','DATETIME'],['createdBy','创建人','CREATED_BY'],['createdAt','创建时间','CREATED_AT'],['updatedAt','更新时间','UPDATED_AT']]},

  SOP_TASKS: {resource:'sop_task',edit:'sop.task.manage',table:'case_task',columns:[
    ['name','节点任务','TEXT'],['status','执行状态','TEXT'],['assigneeUserId','负责人','CREATED_BY'],['dueDate','到期时间','DATETIME'],['remark','办理备注','LONG_TEXT'],['createdBy','创建人','CREATED_BY'],['createdAt','创建时间','CREATED_AT'],['updatedAt','更新时间','UPDATED_AT'],
  ]},
  CHANNELS: {
    resource: 'channel',
    edit: 'channel.update',
    table: 'channel',
    columns: [
      ['code', '渠道编号', 'TEXT'],
      ['name', '渠道名称', 'TEXT'],
      ['type', '渠道类型', 'TEXT'],
      ['accountInfo', '渠道说明', 'LONG_TEXT'],
      ['cost', '渠道成本', 'CURRENCY'],
      ['status', '渠道状态', 'TEXT'],
      ['branchId', '所属组织', 'ORGANIZATION'],
      ['createdBy', '登记人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  INVENTORY_ITEMS: {
    resource: 'inventory',
    edit: 'inventory.manage',
    table: 'inventory_item',
    columns: [
      ['code', '物品编号', 'TEXT'],
      ['name', '物品名称', 'TEXT'],
      ['kind', '物品类型', 'TEXT'],
      ['category', '物品分类', 'TEXT'],
      ['unit', '计量单位', 'TEXT'],
      ['specification', '规格型号', 'TEXT'],
      ['location', '存放位置', 'TEXT'],
      ['stock', '当前库存', 'NUMBER'],
      ['minimumStock', '预警下限', 'NUMBER'],
      ['status', '物品状态', 'TEXT'],
      ['createdBy', '登记人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  INVENTORY_MOVEMENTS: {
    resource: 'inventory',
    edit: 'inventory.manage',
    table: 'inventory_movement',
    columns: [
      ['documentNo', '出入库编号', 'TEXT'],
      ['itemId', '关联物品', 'TEXT'],
      ['itemName', '物品名称', 'TEXT'],
      ['itemKind', '物品类型', 'TEXT'],
      ['unit', '计量单位', 'TEXT'],
      ['action', '业务类型', 'TEXT'],
      ['quantity', '变动数量', 'NUMBER'],
      ['beforeStock', '变动前库存', 'NUMBER'],
      ['afterStock', '变动后库存', 'NUMBER'],
      ['employeeName', '领用人快照', 'TEXT'],
      ['organizationPath', '领用组织快照', 'TEXT'],
      ['source', '来源供应商', 'TEXT'],
      ['reason', '用途原因', 'LONG_TEXT'],
      ['occurredAt', '业务日期', 'DATETIME'],
      ['createdBy', '登记人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
    ],
  },
  INVENTORY_STOCKTAKES: {
    resource: 'inventory',
    edit: 'inventory.manage',
    table: 'inventory_stocktake',
    columns: [
      ['documentNo', '盘点编号', 'TEXT'],
      ['itemId', '关联物品', 'TEXT'],
      ['itemName', '物品名称', 'TEXT'],
      ['unit', '计量单位', 'TEXT'],
      ['bookStock', '账面库存', 'NUMBER'],
      ['actualStock', '实际库存', 'NUMBER'],
      ['difference', '盘点差异', 'NUMBER'],
      ['reason', '差异原因', 'LONG_TEXT'],
      ['occurredAt', '业务日期', 'DATETIME'],
      ['createdBy', '登记人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
    ],
  },
  PERFORMANCES: {
    resource: 'performance',
    edit: 'performance.update',
    table: 'performance',
    columns: [
      ['employeeId', '被考核人', 'USER'],
      ['period', '考核周期', 'TEXT'],
      ['type', '考核类型', 'TEXT'],
      ['status', '考核状态', 'TEXT'],
      ['goal', '考核目标', 'LONG_TEXT'],
      ['score', '绩效分数', 'CURRENCY'],
      ['bonus', '奖金', 'CURRENCY'],
      ['selfScore', '自评分数', 'NUMBER'],
      ['selfComment', '自评说明', 'LONG_TEXT'],
      ['managerScore', '主管评分', 'NUMBER'],
      ['managerComment', '主管评议', 'LONG_TEXT'],
      ['remark', '备注', 'LONG_TEXT'],
      ['createdBy', '登记人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },

  PAYMENTS: {
    resource: 'payment',
    edit: 'payment.confirm',
    table: 'payment',
    columns: [
      ['paymentNo', '收款编号', 'TEXT'],
      ['contractId', '关联合同', 'TEXT'],
      ['caseId', '案件编号', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['amount', '收款金额', 'CURRENCY'],
      ['method', '收款方式', 'TEXT'],
      ['account', '收款账户', 'TEXT'],
      ['paidAt', '收款日期', 'DATETIME'],
      ['invoiceNo', '发票号码', 'TEXT'],
      ['invoiceStatus', '开票状态', 'TEXT'],
      ['voucherFiles', '发票／收款凭证', 'FILE'],
      ['status', '收款状态', 'TEXT'],
      ['confirmedBy', '确认人', 'TEXT'],
      ['confirmedAt', '确认时间', 'DATETIME'],
      ['remark', '备注', 'LONG_TEXT'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  INVOICES: {
    resource: 'invoice',
    edit: 'invoice.create',
    table: 'invoice_request',
    columns: [
      ['requestNo', '开票申请编号', 'TEXT'],
      ['contractId', '关联合同', 'TEXT'],
      ['caseId', '案件编号', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['amount', '开票金额', 'CURRENCY'],
      ['status', '开票状态', 'TEXT'],
      ['invoiceNo', '发票号码', 'TEXT'],
      ['reason', '申请说明', 'LONG_TEXT'],
      ['approvedBy', '审批人', 'TEXT'],
      ['completedAt', '开具时间', 'DATETIME'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  REFUNDS: {
    resource: 'refund',
    edit: 'refund.execute',
    table: 'refund_request',
    columns: [
      ['requestNo', '申请编号', 'TEXT'],
      ['type', '业务类型', 'TEXT'],
      ['contractId', '关联合同', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['paymentId', '关联收款', 'TEXT'],
      ['planId', '关联计划', 'TEXT'],
      ['amount', '申请金额', 'CURRENCY'],
      ['status', '退款减免状态', 'TEXT'],
      ['reason', '申请理由', 'LONG_TEXT'],
      ['executedAt', '执行时间', 'DATETIME'],
      ['actualAmount', '实际退费金额', 'CURRENCY'],
      ['paidAt', '退费时间', 'DATETIME'],
      ['voucherFiles', '退费凭证', 'FILE'],
      ['recipientName', '退款人姓名', 'TEXT'],
      ['recipientBank', '开户行', 'TEXT'],
      ['recipientAccount', '银行卡账号', 'TEXT'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  COSTS: {
    resource: 'cost',
    edit: 'cost.update',
    table: 'cost_entry',
    columns: [
      ['category', '成本类别', 'TEXT'],
      ['amount', '成本金额', 'CURRENCY'],
      ['occurredAt', '发生日期', 'DATETIME'],
      ['caseId', '关联案件', 'TEXT'],
      ['channelId', '关联渠道', 'TEXT'],
      ['sourceApprovalId', '来源审批', 'TEXT'],
      ['note', '说明', 'LONG_TEXT'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  CASES: {
    resource: 'case',
    edit: 'case.update',
    table: '"case"',
    columns: [
      ['caseNo', '案件编号', 'TEXT'],
      ['contractDisplayId', '历史序号', 'TEXT'],
      ['receiptDetails', '收款明细', 'LONG_TEXT'],
      ['receiptTotal', '累计确认到账', 'CURRENCY'],
      ['refundTotal', '累计已退费', 'CURRENCY'],
      ['netReceiptTotal', '累计净到账', 'CURRENCY'],
      ['receiptFiles', '收款凭证（同步）', 'FILE'],
      ...ATTACHMENT_CATEGORIES.map(category => ['files.' + category, category, 'FILE'] as const),
      ['isClosed', '是否结案', 'BOOLEAN'],
      ['closedAt', '结案日期', 'DATETIME'],
      ['contractNo', '合同编号（同步）', 'TEXT'],
      ['contractAmount', '合同金额（同步）', 'CURRENCY'],
      ['customerName', '客户名称（同步）', 'TEXT'],
      ['title', '案件名称', 'TEXT'],
      ['caseType', '案由', 'TEXT'],
      ['status', '案件状态', 'TEXT'],
      ['priority', '优先级', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['contractId', '关联合同', 'TEXT'],
      ['lawyerId', '主办律师', 'USER'],
      ['fee', '案件费用', 'CURRENCY'],
      ...INTAKE_FIELDS.map(
        ([key, label, kind]) =>
          [
            'intake.' + key,
            label,
            kind === 'money' || kind === 'formulaMoney'
              ? 'CURRENCY'
              : kind === 'datetime'
                ? 'DATETIME'
                : kind === 'multi' ? 'MULTI_SELECT'
                  : kind === 'select' || kind === 'source' ? 'SINGLE_SELECT'
                    : kind === 'boolean' ? 'BOOLEAN'
                      : kind === 'user' ? 'USER'
                        : ['number', 'ratio', 'integerRatio', 'formulaNumber', 'formulaRatio'].includes(kind)
                          ? 'NUMBER'
                          : kind === 'department' ? 'ORGANIZATION' : 'TEXT',
          ] as const,
      ),
      ['branchId', '案件归属组织', 'ORGANIZATION'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  CUSTOMERS: {
    resource: 'customer',
    edit: 'customer.update',
    table: 'customer',
    columns: [
      ['customerNo', '客户编号', 'TEXT'],
      ['address', '地址', 'TEXT'],
      ['name', '客户名称', 'TEXT'],
      ['phone', '联系电话', 'PHONE'],
      ['wechat', '微信', 'TEXT'],
      ['customerType', '客户类型', 'TEXT'],
      ['status', '客户状态', 'TEXT'],
      ['sourceLeadId', '来源线索', 'TEXT'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  NEGOTIATIONS: {
    resource: 'negotiation',
    edit: 'negotiation.update',
    table: 'negotiation',
    columns: [
      ['negotiationNo', '谈案编号', 'TEXT'],
      ['customerName', '客户名称（同步）', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['negotiatorEmployeeId', '谈案人', 'USER'],
      ['quotedAmount', '报价金额', 'CURRENCY'],
      ['status', '谈案状态', 'TEXT'],
      ['branchId', '所属组织', 'ORGANIZATION'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
  CONTRACTS: {
    resource: 'contract',
    edit: 'contract.update',
    table: 'contract',
    columns: [
      ['contractNo', '合同编号', 'TEXT'],
      ['negotiationId', '关联谈案', 'TEXT'],
      ['negotiationNo', '谈案编号（同步）', 'TEXT'],
      ['quotedAmount', '谈案报价（同步）', 'CURRENCY'],
      ['customerName', '客户名称（同步）', 'TEXT'],
      ['title', '合同名称', 'TEXT'],
      ['contractType', '合同类型', 'TEXT'],
      ['customerId', '关联客户', 'TEXT'],
      ['amount', '合同金额', 'CURRENCY'],
      ['receivedAmount', '已收金额', 'CURRENCY'],
      ['status', '合同状态', 'TEXT'],
      ['branchId', '所属组织', 'ORGANIZATION'],
      ['createdBy', '创建人', 'CREATED_BY'],
      ['createdAt', '创建时间', 'CREATED_AT'],
      ['updatedAt', '更新时间', 'UPDATED_AT'],
    ],
  },
} as const;
export type DomainSource = keyof typeof domainSources;
export function isDomainSource(source: string): source is DomainSource {
  return Object.prototype.hasOwnProperty.call(domainSources, source);
}

/** The SQL identifiers and scope shapes below are exclusively server-owned. */
export class WorkspaceDomainSource {
  private readonly authorization: AuthorizationService;
  constructor(
    private readonly db: PrismaClient,
    private readonly actor: AuthorizationContext,
  ) {
    this.authorization = new AuthorizationService(new DataScopeService(db));
  }
  authorize(source: DomainSource, action = 'read') {
    const permission =
      source === 'INVENTORY_STOCKTAKES' ? (action === 'read' ? 'hr.worksheet.read' : 'hr.worksheet.manage') :
      source === 'PAYMENTS' && action === 'delete' ? 'payment.void' : action === 'update'
        ? domainSources[source].edit
        : (source === 'QUALITY_ANALYSES' ? 'quality.analysis.read' : source === 'QUALITY_REVIEWS' ? 'quality.inspection.read' : source === 'QUALITY_ISSUES' ? 'quality.issue.read' : source === 'SOP_TASKS' ? 'sop.task.read' : `${domainSources[source].resource}.${action}` as PermissionCode);
    if (!this.actor.permissionCodes.includes(permission)) fail('COLLAB_FORBIDDEN', 403);
    return permission;
  }
  permissions() {
    const projection = new FieldProjectionService();
    return {
      phone: projection.fieldCapability(this.actor, 'customer', 'customer.phone', 'customer.read').readLevel,
      wechat: projection.fieldCapability(this.actor, 'customer', 'customer.wechat', 'customer.read')
        .readLevel,
    };
  }
  visibleFields(source: DomainSource, fields: CollabField[]) {
    this.authorize(source);
    const permissions = this.permissions();
    return fields.filter(
      (f) =>
        (source !== 'CASES' || object(f.options).businessKey !== 'intake.customerPhone' ||
          (this.actor.permissionCodes.includes('customer.read') && permissions.phone !== 'NONE')) &&
        (source !== 'CUSTOMERS' ||
        !['phone', 'wechat'].some(
          (key) => object(f.options).businessKey === key && permissions[key as 'phone' | 'wechat'] === 'NONE',
        )),
    );
  }
  private compile(raw: unknown, alias: 'b' | 'l' | 'c' | 'k' | 'i' | 'ft' = 'b', costScope = false): Prisma.Sql {
    const clauses = Object.entries(object(raw)).map(([key, value]): Prisma.Sql => {
      if (key === 'AND' || key === 'OR') {
        const children = Array.isArray(value) ? value : [value];
        if (!children.length) return key === 'AND' ? Prisma.sql`TRUE` : Prisma.sql`FALSE`;
        return Prisma.sql`(${Prisma.join(
          children.map((child) => this.compile(child, alias, costScope)),
          key === 'AND' ? ' AND ' : ' OR ',
        )})`;
      }
      // Only cost scopes use the immutable organization snapshot of an approved reimbursement.
      if (costScope && alias === 'b') {
        if (key === 'NOT' && value && typeof value === 'object' && !Array.isArray(value))
          return Prisma.sql`NOT (${this.compile(value, alias, true)})`;
        if (key === 'sourceWorkflowId') {
          if (value === null) return Prisma.sql`b."sourceWorkflowId" IS NULL`;
          const predicate = object(value);
          if (Object.keys(predicate).length === 1 && predicate.not === null)
            return Prisma.sql`b."sourceWorkflowId" IS NOT NULL`;
          fail('COLLAB_UNSUPPORTED_SCOPE', 403);
        }
        if (key === 'organizationPath') {
          if (typeof value === 'string') return Prisma.sql`b."organizationPath" = ${value}`;
          const predicate = object(value);
          if (Object.keys(predicate).length === 1 && typeof predicate.startsWith === 'string' && predicate.startsWith.endsWith('/'))
            return Prisma.sql`starts_with(b."organizationPath", ${predicate.startsWith})`;
          fail('COLLAB_UNSUPPORTED_SCOPE', 403);
        }
      }
      if (key === 'sourceLead' && alias === 'b') return this.compile(value, 'l');
      if (key === 'contract' && alias === 'b') return this.compile(value, 'c');
      if (key === 'case' && (alias === 'b' || alias === 'ft')) return this.compile(value, 'k');
      if (key === 'financeTask' && alias === 'b') return this.compile(value, 'ft');
      if (key === 'item' && alias === 'b') return this.compile(value, 'i');
      if (
        ![
          'id',
          'caseId',
          'contractId',
          'status',
          'sourceLeadId',
          'employeeId',
          'createdBy',
          'branchId',
          'professionalTeamId',
          'negotiatorEmployeeId',
          'lawyerId',
          'deletedAt',
        ].includes(key)
      )
        fail('COLLAB_UNSUPPORTED_SCOPE', 403);
      const column = Prisma.raw(alias + '."' + key + '"');
      if (value === null) return Prisma.sql`${column} IS NULL`;
      if (typeof value === 'string') return Prisma.sql`${column} = ${value}`;
      const predicate = object(value);
      if (
        Object.keys(predicate).length !== 1 ||
        !Array.isArray(predicate.in) ||
        predicate.in.some((v) => typeof v !== 'string')
      )
        fail('COLLAB_UNSUPPORTED_SCOPE', 403);
      return predicate.in.length
        ? Prisma.sql`${column} IN (${Prisma.join(predicate.in as string[])})`
        : Prisma.sql`FALSE`;
    });
    return clauses.length ? Prisma.sql`(${Prisma.join(clauses, ' AND ')})` : Prisma.sql`TRUE`;
  }
  // A migrated finance ledger may be hosted by one department. Only an explicit
  // worksheet grant for its own HQ may include reimbursements of sibling departments.
  private async reimbursementUnits(access: Access, path: string, local: string[]) {
    const scopes = access.rules?.flatMap(rule =>
      rule.business?.permissions.includes('cost.read') ? rule.business.scopeIds : []) ?? [];
    if (!scopes.length) return local;
    const office = await this.db.organization.findFirst({
      where: { type: 'BRANCH', id: { in: path.split('/').filter(Boolean) } },
      orderBy: { path: 'desc' },
      select: { id: true, path: true, isHeadquarters: true, status: true },
    });
    if (!office?.isHeadquarters || office.status !== 'ENABLED') return local;
    const explicit = await this.db.dataScope.findFirst({
      where: { id: { in: scopes }, status: 'ENABLED', scopeType: 'ORG', organizationId: office.id, includeDescendants: true },
      select: { id: true },
    });
    if (!explicit) return local;
    const units = await this.db.organization.findMany({
      where: { path: { startsWith: office.path.replace(/\/$/, '') + '/' } },
      select: { id: true, path: true, type: true, status: true },
    });
    const branches = new Set(units.filter(unit => unit.type === 'BRANCH').map(unit => unit.id));
    return [office.id, ...units.filter(unit =>
      unit.status === 'ENABLED' && !unit.path.split('/').some(id => branches.has(id))).map(unit => unit.id)];
  }

  async scope(source: DomainSource, access: Access, action = 'read') {
    const permission = this.authorize(source, action);
    if(source==='QUALITY_REVIEWS'||source==='QUALITY_ISSUES'||source==='QUALITY_ANALYSES') {
      const root=await this.db.organization.findUnique({where:{id:access.organizationId}});if(!root||root.status!=='ENABLED')fail('COLLAB_FORBIDDEN',403);
      const orgs=await this.db.organization.findMany({where:{status:'ENABLED',OR:[{id:root.id},{path:{startsWith:root.path.replace(/\/$/,'')+'/'}}]},select:{id:true}});
      const where={case:{AND:[await qualityCaseScope(this.db,this.actor,permission),{branchId:{in:orgs.map(o=>o.id)}}]},...(access.selfOnly?{createdBy:this.actor.userId}:{})};
      const rows=source==='QUALITY_ANALYSES'?await this.db.specialAnalysis.findMany({where,select:{id:true}}):source==='QUALITY_REVIEWS'?await this.db.qualitySamplingItem.findMany({where,select:{id:true}}):await this.db.qualityIssue.findMany({where,select:{id:true}});
      return rows.length?Prisma.sql`b.id IN (${Prisma.join(rows.map(r=>r.id))})`:Prisma.sql`FALSE`;
    }
    if(source==='SOP_TASKS') {
      const root=await this.db.organization.findUnique({where:{id:access.organizationId}});if(!root||root.status!=='ENABLED')fail('COLLAB_FORBIDDEN',403);
      const now=new Date();
      const where:Prisma.CaseTaskWhereInput={AND:[await sopTaskScope(this.db,this.actor,permission),{sopInstance:{templateVersion:{template:{organization:{status:'ENABLED',OR:[{id:root.id},{path:{startsWith:root.path.replace(/\/$/,'')+'/'}}]}}}}},...(access.selfOnly?[{OR:[{createdBy:this.actor.userId},{sopAccesses:{some:{principalUserId:this.actor.userId,revokedAt:null,validFrom:{lte:now},OR:[{validUntil:null},{validUntil:{gt:now}}]}}}]}]:[])]};
      const rows=await this.db.caseTask.findMany({where,select:{id:true}});
      return rows.length?Prisma.sql`b.id IN (${Prisma.join(rows.map(row=>row.id))})`:Prisma.sql`FALSE`;
    }
    const financial = source === 'PAYMENTS' || source === 'INVOICES' || source === 'REFUNDS';
    const inventory = source.startsWith('INVENTORY_');
    const immutable = source === 'INVENTORY_MOVEMENTS' || source === 'INVENTORY_STOCKTAKES';
    const domain =
      source === 'CHANNELS'
        ? await channelScope(this.db, this.actor, permission)
        : inventory
          ? await inventoryScope(
              this.db,
              this.actor,
              permission,
              source === 'INVENTORY_ITEMS'
                ? 'items'
                : source === 'INVENTORY_MOVEMENTS'
                  ? 'movements'
                  : 'stocktakes',
            )
          : source === 'PERFORMANCES'
            ? await performanceScope(this.db, this.actor, permission)
            : financial
              ? await buildFinancialRecordScopeWhere(
                  this.db,
                  this.authorization,
                  this.actor,
                  permission,
                  domainSources[source].resource,
                )
              : source === 'COSTS'
                ? await buildCostScopeWhere(this.db, this.actor, permission)
                : source === 'CASES'
                  ? await buildCaseScopeWhere(this.db, this.actor, permission, this.db, { includeWorksheetLead: action === 'read' || action === 'update' })
                  : source === 'CUSTOMERS'
                    ? await buildCustomerVisibilityWhere(this.db, this.authorization, this.actor, permission)
                    : source === 'NEGOTIATIONS'
                      ? await buildNegotiationScopeWhere(this.db, this.authorization, this.actor, permission)
                      : await buildContractScopeWhere(this.db, this.authorization, this.actor, permission);
    const root = await this.db.organization.findUnique({ where: { id: access.organizationId } });
    if (!root || root.status !== 'ENABLED') fail('COLLAB_FORBIDDEN', 403);
    const organizations = await this.db.organization.findMany({
      where: {
        status: 'ENABLED',
        OR: [{ id: root.id }, { path: { startsWith: root.path.replace(/\/$/, '') + '/' } }],
      },
      select: { id: true },
    });
    const ids = organizations.map((o) => o.id);
    let organization = Prisma.sql`${Prisma.raw(source === 'PAYMENTS' ? 'COALESCE(c."branchId",ft."branchId")' : financial ? 'c."branchId"' : 'b."branchId"')} IN (${Prisma.join(ids)})`;
    if (['CONTRACTS', 'NEGOTIATIONS', 'CASES'].includes(source) || financial) {
      // Optional organization fields must not hide newly created business records.
      // Financial worksheets anchor through the contract, not the financial operator.
      const creators = await creatorIdsInOrganizations(this.db, ids);
      const workspace = await this.db.collabWorkspace.findUnique({
        where: { id: access.workspaceId },
        select: { ownerId: true, owner: { select: { employeeId: true } } },
      });
      if (workspace && !workspace.owner.employeeId && !creators.includes(workspace.ownerId))
        creators.push(workspace.ownerId);
      const branchColumn = Prisma.raw(source === 'PAYMENTS' ? 'COALESCE(c."branchId",ft."branchId")' : financial ? 'c."branchId"' : 'b."branchId"');
      const creatorColumn = Prisma.raw(source === 'PAYMENTS' ? 'COALESCE(c."createdBy",ft."createdBy")' : financial ? 'c."createdBy"' : 'b."createdBy"');
      organization = Prisma.sql`(${organization} OR (${branchColumn} IS NULL AND
        ${creators.length ? Prisma.sql`${creatorColumn} IN (${Prisma.join(creators)})` : Prisma.sql`FALSE`}))`;
      // Canonical business permissions and data scopes remain intersected below.
    }
    if (inventory) {
      const creators = await creatorIdsInOrganizations(this.db, ids);
      const column = Prisma.raw((immutable ? 'i' : 'b') + '."createdBy"');
      organization = creators.length
        ? Prisma.sql`${column} IN (${Prisma.join(creators)})`
        : Prisma.sql`FALSE`;
    }
    if (source === 'PERFORMANCES') {
      const now = new Date();
      const people = await this.db.employee.findMany({
        where: {
          deletedAt: null,
          status: { not: 'LEAVED' },
          assignments: {
            some: {
              organizationId: { in: ids },
              position: { status: 'ENABLED' },
              startedAt: { lte: now },
              OR: [{ endedAt: null }, { endedAt: { gt: now } }],
            },
          },
        },
        select: { id: true },
      });
      organization = people.length
        ? Prisma.sql`b."employeeId" IN (${Prisma.join(people.map((p) => p.id))})`
        : Prisma.sql`FALSE`;
    }
    if (source === 'COSTS') {
      const reimbursementIds = action === 'read' ? await this.reimbursementUnits(access, root.path, ids) : ids;
      const creators = await costCreatorIds(this.db, ids);
      const workspace = await this.db.collabWorkspace.findUnique({
        where: { id: access.workspaceId }, select: { ownerId: true, owner: { select: { employeeId: true } } },
      });
      if (workspace && !workspace.owner.employeeId && !creators.includes(workspace.ownerId))
        creators.push(workspace.ownerId);
      organization = Prisma.sql`((b."sourceWorkflowId" IS NOT NULL AND b."organizationId" IN (${Prisma.join(reimbursementIds)})) OR
        (b."sourceWorkflowId" IS NULL AND (k."branchId" IN (${Prisma.join(ids)}) OR (b."caseId" IS NULL AND ${creators.length ? Prisma.sql`b."createdBy" IN (${Prisma.join(creators)})` : Prisma.sql`FALSE`})) ))
        AND ${action === 'read' ? Prisma.sql`TRUE` : Prisma.sql`b."sourceWorkflowId" IS NULL`}`;
    }
    if (source === 'CUSTOMERS') {
      const now = new Date();
      const creators = await this.db.user.findMany({
        where: {
          status: 'ENABLED',
          employee: {
            deletedAt: null,
            status: { not: 'LEAVED' },
            assignments: {
              some: {
                organizationId: { in: ids },
                position: { status: 'ENABLED' },
                startedAt: { lte: now },
                OR: [{ endedAt: null }, { endedAt: { gt: now } }],
              },
            },
          },
        },
        select: { id: true },
      });
      // Workspace owners can create customers without an employee appointment (root admin).
      // This only supplies the workspace anchor; the customer.read scope above still applies.
      const workspace = await this.db.collabWorkspace.findUnique({
        where: { id: access.workspaceId }, select: { ownerId: true, owner: { select: { employeeId: true } } },
      });
      if (workspace && !workspace.owner.employeeId && !creators.some((user) => user.id === workspace.ownerId))
        creators.push({ id: workspace.ownerId });
      // Direct customers have no lead branch. Keep the creator's own new records visible,
      // and let system super admins see the same set as the customer management page.
      organization = this.actor.isSystemSuperAdmin
        ? Prisma.sql`TRUE`
        : Prisma.sql`(l."branchId" IN (${Prisma.join(ids)}) OR
        (b."sourceLeadId" IS NULL AND (${creators.length ? Prisma.sql`b."createdBy" IN (${Prisma.join(creators.map((u) => u.id))})` : Prisma.sql`FALSE`}
          OR b."createdBy" = ${this.actor.userId})))`;
    }
    return Prisma.sql`${this.compile(domain, 'b', source === 'COSTS')} AND ${['CHANNELS', 'CASES', 'INVOICES', 'REFUNDS', 'PERFORMANCES', 'INVENTORY_ITEMS', 'INVENTORY_MOVEMENTS', 'INVENTORY_STOCKTAKES'].includes(source) ? Prisma.sql`TRUE` : Prisma.sql`b."deletedAt" IS NULL`} AND ${source === 'PAYMENTS' ? Prisma.sql`((c.id IS NOT NULL AND c."deletedAt" IS NULL) OR (ft.id IS NOT NULL AND k."deletedAt" IS NULL))` : financial ? Prisma.sql`c."deletedAt" IS NULL` : Prisma.sql`TRUE`} AND ${organization}
      AND ${access.selfOnly ? Prisma.sql`b."createdBy" = ${this.actor.userId}` : Prisma.sql`TRUE`}`;
  }
  from(source: DomainSource) {
    if (source === 'INVENTORY_MOVEMENTS' || source === 'INVENTORY_STOCKTAKES')
      return Prisma.sql`${Prisma.raw(domainSources[source].table)} b JOIN inventory_item i ON i.id = b."itemId"`;
    if (source === 'PAYMENTS') return Prisma.sql`payment b LEFT JOIN contract c ON c.id=b."contractId" LEFT JOIN case_finance_task ft ON ft.id=b."financeTaskId" LEFT JOIN "case" k ON k.id=ft."caseId"`;
    if (source === 'INVOICES' || source === 'REFUNDS')
      return Prisma.sql`${Prisma.raw(domainSources[source].table)} b JOIN contract c ON c.id = b."contractId"`;
    if (source === 'COSTS') return Prisma.sql`cost_entry b LEFT JOIN "case" k ON k.id = b."caseId"`;
    return source === 'CUSTOMERS'
      ? Prisma.sql`customer b LEFT JOIN lead l ON l.id = b."sourceLeadId"`
      : Prisma.sql`${Prisma.raw(domainSources[source].table)} b`;
  }
  async sourceSql(table: CollabTable, access: Access, fields: CollabField[]) {
    if (!isDomainSource(table.source)) fail('COLLAB_INVALID_SOURCE');
    const definition = domainSources[table.source];
    const immutable = table.source === 'INVENTORY_MOVEMENTS' || table.source === 'INVENTORY_STOCKTAKES';
    const inventory = table.source.startsWith('INVENTORY_');
    const linked: Record<string, Prisma.Sql> = {};
    if (['CASES', 'CONTRACTS', 'NEGOTIATIONS'].includes(table.source)) {
      if (this.actor.permissionCodes.includes('customer.read'))
        linked.customerName = Prisma.sql`(SELECT u.name FROM (SELECT b.id,b.name FROM customer b LEFT JOIN lead l ON l.id=b."sourceLeadId" WHERE ${await this.scope('CUSTOMERS', access)}) u WHERE u.id=b."customerId")`;
      else linked.customerName = Prisma.sql`NULL::text`;
    }
    // Seal reviewers may read the customer's name on case rows they can already access.
    // Case row/organization scope and worksheet field masking still apply; this grants
    // neither customer-directory access nor phone/address fields.
    if (table.source === 'CASES' && this.actor.permissionCodes.includes('case.seal.manage')) {
      linked.customerName = Prisma.sql`(SELECT c.name FROM customer c WHERE c.id=b."customerId" AND c."deletedAt" IS NULL)`;
    }
    if (table.source === 'PAYMENTS' || table.source === 'INVOICES') {
      linked.caseId = Prisma.sql`COALESCE(b."caseId", (SELECT fc.id FROM "case" fc WHERE fc."contractId"=b."contractId"), ${table.source === 'PAYMENTS' ? Prisma.sql`ft."caseId"` : Prisma.sql`NULL::text`})`;
    }
    if (table.source === 'PAYMENTS') {
      const invoice = contractInvoiceProjection(Prisma.sql`b."contractId"`);
      linked.invoiceStatus = Prisma.sql`CASE WHEN b."contractId" IS NULL THEN b."invoiceStatus" ELSE ${invoice.status} END`;
      linked.invoiceNo = Prisma.sql`CASE WHEN b."contractId" IS NULL THEN b."invoiceNo" ELSE ${invoice.numbers} END`;
    }
    if (table.source === 'CASES') {
      linked['intake.businessDepartment'] = Prisma.sql`COALESCE(NULLIF(b."intakeData"->>'businessDepartment',''),
        (SELECT o.name FROM organization o WHERE o.id = b."branchId"))`;
      const invoice = contractInvoiceProjection(Prisma.sql`p."contractId"`);
      // Authorized case rows expose read-only receipts for their contract, never finance write access.
      const filter = caseReceiptFilter(Prisma.sql`b.id`, Prisma.sql`b."contractId"`);
      const rollup = caseReceiptRollup(Prisma.sql`b.id`, Prisma.sql`b."contractId"`);
      linked.receiptTotal = Prisma.sql`(SELECT t.gross FROM (${rollup}) t)`;
      linked.refundTotal = Prisma.sql`(SELECT t.refunded FROM (${rollup}) t)`;
      linked.netReceiptTotal = Prisma.sql`(SELECT t.net FROM (${rollup}) t)`;
      linked.receiptDetails = Prisma.sql`(SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',p.id,'number',p."paymentNo",'amount',p.amount::text,'paidAt',p."paidAt",
        'refunds',(SELECT COALESCE(jsonb_agg(jsonb_build_object('number',x."requestNo",'amount',x.amount::text,'paidAt',x."refundedAt")
          ORDER BY x."refundedAt",x."requestNo"),'[]'::jsonb) FROM (${paymentRefunds}) x),
        'invoiceNo',CASE WHEN p."contractId" IS NULL THEN p."invoiceNo" ELSE ${invoice.numbers} END,
        'invoiceStatus',CASE WHEN p."contractId" IS NULL THEN p."invoiceStatus" ELSE ${invoice.status} END,
        'files',${fields.some(f=>object(f.options).businessKey==='receiptFiles')?Prisma.sql`p."voucherFiles"`:Prisma.sql`'[]'::jsonb`}
      ) ORDER BY p."paidAt" NULLS LAST,p."createdAt",p.id),'[]'::jsonb) FROM payment p WHERE ${filter})`;
      linked.receiptFiles = Prisma.sql`(SELECT COALESCE(jsonb_agg(f.value),'[]'::jsonb) FROM payment p
        CROSS JOIN LATERAL jsonb_array_elements(p."voucherFiles") f WHERE ${filter})`;
      // Linked cases read the authorized customer; unlinked cases keep their manual contact value.
      linked['intake.customerPhone'] = this.actor.permissionCodes.includes('customer.read')
        ? Prisma.sql`CASE WHEN b."contractId" IS NULL OR EXISTS(SELECT 1 FROM case_seal_request csr WHERE csr."caseId"=b.id) THEN b."intakeData"->>'customerPhone' ELSE (SELECT u.phone FROM (SELECT b.id,b.phone FROM customer b LEFT JOIN lead l ON l.id=b."sourceLeadId" WHERE ${await this.scope('CUSTOMERS', access)}) u WHERE u.id=b."customerId") END`
        : Prisma.sql`NULL::text`;
      linked.contractDisplayId = Prisma.sql`CASE WHEN b."contractDisplayId" < 1000 THEN lpad(b."contractDisplayId"::text, 3, '0') ELSE b."contractDisplayId"::text END`;
      linked.isClosed = Prisma.sql`b.status IN ('CLOSED', 'ARCHIVED')`;
      const fileScope = this.actor.permissionCodes.includes('case.file.read')
        ? await this.scope('CASES', access, 'file.read') : Prisma.sql`FALSE`;
      for (const category of ATTACHMENT_CATEGORIES) {
        linked['files.' + category] = Prisma.sql`(
          SELECT jsonb_agg('case-file:' || jsonb_build_object(
            'id', f.id, 'name', f."fileName", 'mimeType', f."fileType"
          )::text ORDER BY f."createdAt", f.id)
          FROM case_file f WHERE f."caseId" = b.id AND f.category = ${category} AND f."retiredAt" IS NULL
          AND f."caseId" IN (SELECT b.id FROM "case" b WHERE ${fileScope})
        )`;
      }
      const permitted = this.actor.permissionCodes.includes('contract.read')
        ? await this.scope('CONTRACTS', access)
        : Prisma.sql`FALSE`;
      linked['intake.signedDate'] = Prisma.sql`CASE WHEN b."contractId" IS NULL OR EXISTS(SELECT 1 FROM case_seal_request csr WHERE csr."caseId"=b.id) THEN ${intakeTime('signedDate')} ELSE (SELECT u."signDate" AT TIME ZONE 'UTC' FROM (SELECT b.id,b."signDate" FROM contract b WHERE ${permitted}) u WHERE u.id=b."contractId") END`;
      const customerScope = this.actor.permissionCodes.includes('customer.read') ? await this.scope('CUSTOMERS', access) : Prisma.sql`FALSE`;
      linked['intake.region'] = Prisma.sql`CASE WHEN b."contractId" IS NULL OR EXISTS(SELECT 1 FROM case_seal_request csr WHERE csr."caseId"=b.id) THEN b."intakeData"->>'region' ELSE (SELECT u.address FROM (SELECT b.id,b.address FROM customer b LEFT JOIN lead l ON l.id=b."sourceLeadId" WHERE ${customerScope}) u WHERE u.id=b."customerId") END`;
      linked.contractNo = Prisma.sql`(SELECT u."contractNo" FROM (SELECT b.id,b."contractNo" FROM contract b WHERE ${permitted}) u WHERE u.id=b."contractId")`;
      linked['intake.contractNumber'] = Prisma.sql`CASE WHEN b."contractId" IS NULL THEN b."intakeData"->>'contractNumber' ELSE ${linked.contractNo} END`;
      linked.contractAmount = Prisma.sql`(SELECT u.amount FROM (SELECT b.id,b.amount FROM contract b WHERE ${permitted}) u WHERE u.id=b."contractId")`;
    }
    if (table.source === 'CONTRACTS') {
      const permitted = this.actor.permissionCodes.includes('negotiation.read')
        ? await this.scope('NEGOTIATIONS', access)
        : Prisma.sql`FALSE`;
      linked.negotiationNo = Prisma.sql`(SELECT u."negotiationNo" FROM (SELECT b.id,b."negotiationNo" FROM negotiation b WHERE ${permitted}) u WHERE u.id=b."negotiationId")`;
      linked.quotedAmount = Prisma.sql`(SELECT u."quotedAmount" FROM (SELECT b.id,b."quotedAmount" FROM negotiation b WHERE ${permitted}) u WHERE u.id=b."negotiationId")`;
    }
    const pairs = fields.flatMap((f) => {
      const key = object(f.options).businessKey;
      if (key && !definition.columns.some((c) => c[0] === key)) fail('COLLAB_INVALID_FIELD');
      const column =
        typeof key === 'string' && linked[key]
          ? linked[key]
          : typeof key === 'string' && table.source === 'CASES' && key.startsWith('intake.')
            ? f.type === 'MULTI_SELECT'
              ? Prisma.sql`CASE
                  WHEN b."intakeData" ->> ${key.slice(7)} LIKE '[%' THEN (b."intakeData" ->> ${key.slice(7)})::jsonb
                  WHEN b."intakeData" ->> ${key.slice(7)} IS NULL THEN NULL
                  ELSE jsonb_build_array(b."intakeData" ->> ${key.slice(7)}) END`
              : f.type === 'BOOLEAN' ? Prisma.sql`(b."intakeData" ->> ${key.slice(7)})::boolean`
                : f.type === 'DATETIME' ? intakeTime(key.slice(7))
                  : Prisma.sql`b."intakeData" ->> ${key.slice(7)}`
            : key
              ? Prisma.raw('b."' + key + '"')
              : null;
      const value = column
        ? ['DATETIME', 'CREATED_AT', 'UPDATED_AT'].includes(f.type)
          ? table.source === 'CASES' && typeof key === 'string' && key.startsWith('intake.')
            ? Prisma.sql`to_jsonb(${column})`
            : Prisma.sql`to_jsonb(${column} AT TIME ZONE 'UTC')`
          : f.type === 'CURRENCY' || (inventory && f.type === 'NUMBER')
            ? Prisma.sql`to_jsonb(${column}::text)`
            : Prisma.sql`to_jsonb(${column})`
        : Prisma.sql`e."values" -> ${f.id}`;
      return [Prisma.sql`${f.id}::text`, value];
    });
    const chunks: Prisma.Sql[] = [];
    for (let i = 0; i < pairs.length; i += 100)
      chunks.push(Prisma.sql`jsonb_build_object(${Prisma.join(pairs.slice(i, i + 100))})`);
    const values = chunks.length ? Prisma.sql`(${Prisma.join(chunks, ' || ')})` : Prisma.sql`'{}'::jsonb`;
    return Prisma.sql`SELECT b.id, ${table.id}::text AS "tableId", ${values} AS "values",
      ${table.source === 'COSTS' ? Prisma.sql`(SELECT o.id FROM office_request o WHERE o."workflowId"=b."sourceWorkflowId") AS "officeRequestId",` : Prisma.empty}
      ${immutable ? Prisma.sql`1` : Prisma.sql`b.version`} + COALESCE(e.version, 0) AS version,
      ${table.source === 'PAYMENTS' ? Prisma.sql`b.version AS "paymentVersion", b.status NOT IN ('PENDING', 'CONFIRMED') AS "paymentDeleteBlocked",` : Prisma.empty}
      b."createdBy", b."createdBy" AS "ownerId",
      b."createdAt", ${immutable ? Prisma.sql`b."createdAt"` : Prisma.sql`b."updatedAt"`} AS "updatedAt", COALESCE(e."updatedBy", ${inventory ? Prisma.sql`b."createdBy"` : Prisma.sql`b."updatedBy"`}, b."createdBy") AS "updatedBy", false AS archived
      FROM ${this.from(table.source)} LEFT JOIN collab_extension e ON e."tableId" = ${table.id} AND e."recordId" = b.id
      WHERE ${await this.scope(table.source, access)}`;
  }
  async target(
    source: DomainSource,
    access: Access,
    recordId: string,
    tx: Prisma.TransactionClient,
    action = 'update',
  ) {
    const rows = await tx.$queryRaw<
      Array<{ version: number }>
    >(Prisma.sql`SELECT ${source === 'INVENTORY_MOVEMENTS' || source === 'INVENTORY_STOCKTAKES' ? Prisma.sql`1` : Prisma.sql`b.version`} AS version FROM ${this.from(source)}
      WHERE b.id = ${recordId} AND ${await this.scope(source, access)} AND ${await this.scope(source, access, action)}`);
    if (!rows.length) fail('COLLAB_NOT_FOUND', 404);
    return rows[0];
  }
  async project(
    source: DomainSource,
    access: Access,
    fields: CollabField[],
    rows: (CollabRecord & { paymentVersion?: number; paymentDeleteBlocked?: boolean })[],
    recordId?: string,
  ) {
    if (source === 'CUSTOMERS' || source === 'CASES') {
      const permissions = this.permissions();
      for (const key of ['phone', 'wechat'] as const) {
        const field = source === 'CASES'
          ? (key === 'phone' ? fields.find((f) => object(f.options).businessKey === 'intake.customerPhone') : undefined)
          : fields.find((f) => object(f.options).businessKey === key);
        if (!field) {
          permissions[key] = 'NONE';
          continue;
        }
        for (const row of rows) {
          const values = object(row.values);
          if (values[field.id] != null && permissions[key] !== 'READ')
            values[field.id] =
              permissions[key] === 'NONE'
                ? null
                : key === 'phone'
                  ? maskLeadPhone(String(values[field.id]))
                  : maskLeadWechat();
        }
      }
      await auditRawL3Access(
        this.db,
        { actorUserId: this.actor.userId },
        'CUSTOMER',
        recordId ?? 'LIST',
        'customer',
        permissions,
        rows.length,
        source === 'CASES' ? 'workspace.cases.customer-phone' : 'workspace.customers',
        // A scheduled worksheet read can already be inside an interactive transaction.
        typeof this.db.$transaction === 'function' ? undefined : this.db,
      );
    }
    let editable: Array<{ id: string }> = [];
    if (rows.length && access.level >= 2 && this.actor.permissionCodes.includes(domainSources[source].edit))
      editable = await this.db.$queryRaw(Prisma.sql`SELECT b.id FROM ${this.from(source)} WHERE
        b.id IN (${Prisma.join(rows.map((r) => r.id))}) AND ${await this.scope(source, access, 'update')}
        AND ${source === 'NEGOTIATIONS' ? Prisma.sql`b.status = 'NEGOTIATING'` : source === 'CONTRACTS' ? Prisma.sql`b.status = 'DRAFT'` : source === 'REFUNDS' ? Prisma.sql`b.status = 'APPROVED' AND b.type = 'REFUND'` : source === 'PAYMENTS' ? Prisma.sql`b.status IN ('PENDING','CONFIRMED')` : Prisma.sql`TRUE`}`);
    const ids = new Set(editable.map((r) => r.id));
    const currentPaymentActor = source === 'PAYMENTS' && rows.length && access.level >= 2 && !this.actor.previewRoleId
      ? await new AuthorizationContextLoader(this.db).load(this.actor.userId)
      : null;
    const paymentIds = rows.map(row => row.id);
    const [cancelVersions, archiveVersions] = currentPaymentActor
      ? await Promise.all([
        cancellablePaymentVersions(this.db, currentPaymentActor, paymentIds),
        archivableCancelledPaymentVersions(this.db, currentPaymentActor, paymentIds),
      ])
      : [new Map<string, number>(), new Map<string, number>()];
    if (source === 'CASES' && ids.size) {
      const pending = await this.db.caseRegistration.findMany({ where: { caseId: { in: [...ids] }, status: 'PENDING' }, select: { caseId: true } });
      pending.forEach(r => ids.delete(r.caseId));
      const sealing=await this.db.caseSealRequest.findMany({where:{caseId:{in:[...ids]},status:'PENDING'},select:{caseId:true}});
      sealing.forEach(r=>ids.delete(r.caseId));
    }
    const linkedCases = source === 'CASES' && rows.length
      ? await this.db.case.findMany({ where: { id: { in: rows.map(r => r.id) }, contractId: { not: null } }, select: { id: true } }) : [];
    const linkedIds = new Set(linkedCases.map(r => r.id));
    const ownDraftIds = new Set(source === 'CASES' && ids.size
      ? (await this.db.case.findMany({ where: { AND: [{ id: { in: [...ids] } }, ownRegistrationDraftWhere(this.actor.userId)] }, select: { id: true } })).map(r => r.id)
      : []);
    const linkedFieldIds = fields.filter(f => ['intake.contractNumber', 'intake.signedDate', 'intake.region', 'intake.customerPhone'].includes(String(object(f.options).businessKey))).map(f => f.id);
    const customerField = fields.find((f) => object(f.options).businessKey === 'customerId');
    const labels = new Map<string, string>();
    if (customerField && rows.length && this.actor.permissionCodes.includes('customer.read')) {
      const customerIds = rows
        .map((row) => object(row.values)[customerField.id])
        .filter((id): id is string => typeof id === 'string');
      const customers = customerIds.length
        ? await this.db.$queryRaw<Array<{ id: string; customerNo: string; name: string }>>(
            Prisma.sql`SELECT b.id, b."customerNo", b.name FROM ${this.from('CUSTOMERS')}
          WHERE b.id IN (${Prisma.join(customerIds)}) AND ${await this.scope('CUSTOMERS', access)}`,
          )
        : [];
      for (const customer of customers) labels.set(customer.id, customer.customerNo + ' · ' + customer.name);
    }
    const relatedLabels: Record<string, Map<string, string>> = {};
    if (source === 'CASES') {
      const lawyerFields = fields.filter(f => ['lawyerId', 'intake.handlingLawyer'].includes(String(object(f.options).businessKey)));
      const lawyers = await handlingLawyers(this.db, rows.flatMap(row => lawyerFields.map(f => object(row.values)[f.id])));
      const names = new Map([...lawyers].map(([id, person]) => [id, person.name]));
      for (const field of lawyerFields) relatedLabels[field.id] = names;
    }
    for (const [key, permission] of [
      ['contractId', 'contract.read'],
      ['caseId', 'case.read'],
      ['paymentId', 'payment.read'],
    ] as const) {
      const field = fields.find((f) => object(f.options).businessKey === key);
      if (!field || !rows.length || object(field.options).worksheetMasked) continue;
      if ((source === 'PAYMENTS' || source === 'INVOICES') && (key === 'contractId' || key === 'caseId')) {
        // Recheck the financial row scope; related business detail permissions are intentionally separate.
        const targets = await this.db.$queryRaw<Array<{ targetId: string; label: string }>>(Prisma.sql`
          SELECT ${key === 'contractId' ? Prisma.sql`c.id` : Prisma.sql`fc.id`} AS "targetId",
                 ${key === 'contractId' ? Prisma.sql`c."contractNo"` : Prisma.sql`fc."caseNo"`} AS label
          FROM ${this.from(source)}
          LEFT JOIN "case" fc ON fc.id=COALESCE(b."caseId",(SELECT cc.id FROM "case" cc WHERE cc."contractId"=b."contractId"),${source === 'PAYMENTS' ? Prisma.sql`ft."caseId"` : Prisma.sql`NULL::text`}) AND fc."deletedAt" IS NULL
          WHERE b.id IN (${Prisma.join(rows.map(r => r.id))}) AND ${await this.scope(source, access)}`);
        const labels = new Map(targets.filter(t => t.targetId && t.label).map(t => [t.targetId, t.label]));
        // Never fall back to a raw foreign key when a link is unavailable.
        for (const row of rows) { const id = object(row.values)[field.id]; if (typeof id === 'string' && !labels.has(id)) labels.set(id, '关联记录不可用'); }
        relatedLabels[field.id] = labels;
        continue;
      }
      if (!this.actor.permissionCodes.includes(permission)) continue;
      const targetIds = rows
        .map((row) => object(row.values)[field.id])
        .filter((id): id is string => typeof id === 'string');
      if (!targetIds.length) continue;
      const labels = new Map<string, string>();
      if (key === 'contractId') {
        const targets = await this.db.contract.findMany({
          where: {
            AND: [
              { id: { in: targetIds }, deletedAt: null },
              await buildContractScopeWhere(this.db, this.authorization, this.actor, 'contract.read'),
            ],
          },
          select: { id: true, contractNo: true, title: true },
        });
        targets.forEach((target) => labels.set(target.id, target.contractNo + ' · ' + target.title));
      } else if (key === 'caseId') {
        const targets = await this.db.case.findMany({
          where: {
            AND: [{ id: { in: targetIds } }, await buildCaseScopeWhere(this.db, this.actor, 'case.read')],
          },
          select: { id: true, caseNo: true, title: true },
        });
        targets.forEach((target) => labels.set(target.id, target.caseNo + ' · ' + target.title));
      } else {
        const targets = await this.db.payment.findMany({
          where: {
            AND: [
              { id: { in: targetIds }, deletedAt: null, contract: { deletedAt: null } },
              await buildFinancialRecordScopeWhere(
                this.db,
                this.authorization,
                this.actor,
                'payment.read',
                'payment',
              ),
            ],
          },
          select: { id: true, paymentNo: true },
        });
        targets.forEach((target) => labels.set(target.id, target.paymentNo));
      }
      relatedLabels[field.id] = labels;
    }
    const itemField = fields.find((f) => object(f.options).businessKey === 'itemId');
    if (itemField && rows.length && source.startsWith('INVENTORY_')) {
      const targetIds = rows.map((row) => String(object(row.values)[itemField.id]));
      const items = await this.db.inventoryItem.findMany({
        where: {
          AND: [
            { id: { in: targetIds } },
            await inventoryScope(this.db, this.actor, 'inventory.read', 'items'),
          ],
        },
        select: { id: true, code: true, name: true },
      });
      relatedLabels[itemField.id] = new Map(items.map((item) => [item.id, item.code + ' · ' + item.name]));
    }
    return rows.map(({ paymentVersion, paymentDeleteBlocked, ...row }) => {
      const label = customerField && labels.get(String(object(row.values)[customerField.id]));
      const displayValues = {
        ...(customerField && label ? { [customerField.id]: label } : {}),
        ...Object.fromEntries(
          Object.entries(relatedLabels).flatMap(([fieldId, labels]) => {
            const text = labels.get(String(object(row.values)[fieldId]));
            return text ? [[fieldId, text]] : [];
          }),
        ),
      };
      return {
        ...row,
        writable: ids.has(row.id),
        ...(source === 'CASES' ? { canDeleteOwnDraft: ownDraftIds.has(row.id) } : {}),
        ...(paymentVersion !== undefined && cancelVersions.get(row.id) === paymentVersion ? { cancelPaymentVersion: paymentVersion } : {}),
        ...(paymentVersion !== undefined && archiveVersions.get(row.id) === paymentVersion ? { archiveCancelledPaymentVersion: paymentVersion } : {}),
        ...(paymentDeleteBlocked ? { paymentDeleteBlocked: true } : {}),
        readonlyFields: linkedIds.has(row.id) ? linkedFieldIds : [],
        ...(Object.keys(displayValues).length ? { displayValues } : {}),
      };
    });
  }
}

// Intake holds either a calendar day or an offset-bearing instant. Never strip the offset in JSON.
function intakeTime(key: string) {
  const value = Prisma.sql`NULLIF(b."intakeData" ->> ${key}, '')`;
  return Prisma.sql`CASE WHEN length(${value}) = 10 THEN ${value}::timestamp AT TIME ZONE 'Asia/Shanghai'
    ELSE ${value}::timestamptz END`;
}
