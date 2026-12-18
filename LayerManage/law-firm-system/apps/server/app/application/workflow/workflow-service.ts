import { localApprovers } from '../branches/route';
import { registrationRiskFields, registrationRiskValue, usesRiskAgency } from '../case/registration-agency';
import { recordFieldLevel } from '../collaboration/worksheet-roles';
import { isPrintContractField } from '../case/seal-service';
import { approvalContractAmount, caseRegistrationAmount, recordedContractAmount } from '../case/registration-fee';
import { leaveDateFields, leaveDateRange } from '../../domain/workflow/leave-dates';
import { applyRefundChanges, correctableRefund, prepareRefundChanges } from './case-refund-correction';
import { caseRefundField, lockCaseRefundRecord, refreshCaseRefundRecord } from './case-refund-review';
import { caseRefundMissingFields, caseRefundRequiredFields } from '../../domain/workflow/case-refund-fields';
import { registrationRecallInfo } from '../case/registration-recall';
import { OfficeService, finalizeOffice } from '../office/office-service';
import { OfficeKind, isOffice, officeNames, decimal, validateOfficeContent } from '../office/office-schema';
import { relationSnapshot, type RelationSnapshots, type RelationRecord } from '../../domain/workflow/relation-display';
import { checkSettlementApprovals } from '../performance/settlement-approval';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Prisma, PrismaClient, WorkflowInstance } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { routedIds } from '../master-data/employee-approval-handover';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { worksheetContext } from '../collaboration/worksheet-business-grants';
import { CollaborationService } from '../collaboration/collaboration-service';
import {
  guardManagedReview,
  isManagedReview,
  lockManagedReview,
  managedScope,
  syncManagedReview,
} from './managed-reviews';
import { freezeSopReviewChecklist } from '../sop/review-policy';
import { attachPayroll, preparePayroll } from './payroll-workflow';
import { validateApprovalFile } from '../../domain/approval/approval-file-validation';
import {
  check,
  fieldMode,
  matches,
  matchesEdge,
  conditionalEdge,
  canSubmit,
  validateSchema,
  validateWorkflowName,
  recipientRules,
  validateValues,
  WorkflowError,
  WorkflowLocation,
  WorkflowSchema,
  FlowNode,
  Values,
  FormField,
} from '../../domain/workflow/schema';

type Tx = Prisma.TransactionClient;

// A departure takes the opposite lock before checking the queue. Cover later nodes too.
async function lockParticipants(tx: Tx, schema: WorkflowSchema, applicant?: string, selections: Values = {}, content: Values = {}) {
  const ids = new Set<string>(applicant ? [applicant] : []);
  for (const node of schema.nodes) {
    for (const rule of recipientRules(node)) {
      const values = rule.type === 'USER' ? rule.ids : rule.type === 'SELECT' ? selections[node.id]
        : rule.type === 'FIELD' ? [content[rule.field!]] : [];
      if (Array.isArray(values)) for (const id of values) if (typeof id === 'string' && id) ids.add(id);
    }
  }
  if (!ids.size) return;
  const active = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "user" WHERE id IN (${Prisma.join([...ids])})
    AND status='ENABLED' ORDER BY id FOR SHARE`;
  check(active.length === ids.size, '流程包含已停用或离职账号，请重新选择处理人');
}
const json = (x: unknown) => JSON.parse(JSON.stringify(x)) as Prisma.InputJsonValue;
const str = (x: unknown, max = 100) => {
  check(typeof x === 'string' && x.trim().length > 0 && x.length <= max, '输入内容为空或过长');
  return x.trim();
};
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const snapshot = (i: WorkflowInstance) => i.snapshot as unknown as WorkflowSchema;
const computed = (f: FormField) => ['formula', 'moneyUpper'].includes(f.type);

export class WorkflowService {
  constructor(
    readonly db: PrismaClient,
    readonly actor: AuthorizationContext,
  ) {}
  private require(code: 'approval.read' | 'approval.apply' | 'approval.process' | 'approval.manage') {
    new AuthorizationService().requireAction(this.actor, code);
  }
  private async roles(tx: Tx = this.db) {
    const now = new Date();
    return (
      await tx.userRole.findMany({
        where: {
          userId: this.actor.userId,
          revokedAt: null,
          validFrom: { lte: now },
          OR: [{ validUntil: null }, { validUntil: { gt: now } }],
          role: { status: 'ENABLED' },
        },
        select: { roleId: true },
      })
    ).map((r) => r.roleId);
  }
  async definitions(manage = false) {
    this.require(manage ? 'approval.manage' : 'approval.apply');
    const rows = await this.db.workflowDefinition.findMany({
      where: { managedType: null, ...(manage ? {} : { enabled: true, version: { gt: 0 } }) },
      orderBy: { updatedAt: 'desc' },
    });
    const roles = await this.roles();
    return rows
      .filter((d) => manage || canSubmit(d.published as unknown as WorkflowSchema, this.actor.userId, roles))
      .map(({ draft, published, ...d }) => ({ ...d, schema: manage ? draft : published }));
  }
  async saveDefinition(
    id: string | undefined,
    input: { name: string; schema: WorkflowSchema; revision?: number; publish?: boolean; enabled?: boolean },
  ) {
    this.require('approval.manage');
    const name = validateWorkflowName(input.name);
    check(input.schema && JSON.stringify(input.schema).length <= 200000, '流程配置过大');
    if (input.publish) {
      validateSchema(input.schema);
      await this.validateLinks(input.schema);
    }
    return this.db.$transaction(async (tx) => {
      let old = id ? await tx.workflowDefinition.findUnique({ where: { id } }) : null;
      check(!old?.managedType, '业务审核流程由原业务规则生成，不允许修改', 403);
      if (id) check(old && old.revision === input.revision, '流程已被修改，请刷新后重试', 409);
      if (input.publish) await lockParticipants(tx, input.schema);
      else if (input.enabled && old?.published) await lockParticipants(tx, validateSchema(old.published));
      if (input.publish && old?.published) {
        const prior = await caseRefundField(tx, old.published as unknown as WorkflowSchema);
        if (prior) check((await caseRefundField(tx, input.schema))?.tableId === prior.tableId,
          '案件退费流程须保留原退费管理表', 409);
      }
      const data = {
        name,
        draft: json(input.schema),
        ...(input.publish
          ? { published: json(input.schema), version: (old?.version ?? 0) + 1, enabled: true }
          : input.enabled !== undefined
            ? { enabled: input.enabled }
            : {}),
      };
      check(
        !('enabled' in data && data.enabled) || input.publish || (old?.version ?? 0) > 0,
        '请先发布有效流程',
      );
      if (old) {
        const changed = await tx.workflowDefinition.updateMany({
          where: { id, revision: input.revision },
          data: { ...data, revision: { increment: 1 } },
        });
        check(changed.count === 1, '流程已被修改，请刷新后重试', 409);
      } else {
        old = await tx.workflowDefinition.create({ data: { ...data, createdBy: this.actor.userId } });
        id = old.id;
      }
      await tx.operationLog.create({
        data: {
          userId: this.actor.userId,
          action: input.publish ? 'WORKFLOW_PUBLISH' : 'WORKFLOW_DRAFT',
          targetType: 'WORKFLOW_DEFINITION',
          targetId: id!,
          newValues: JSON.stringify({
            version: 'version' in data ? data.version : old?.version,
          }),
        },
      });
      return tx.workflowDefinition.findUniqueOrThrow({ where: { id } });
    });
  }
  private async validateLinks(s: WorkflowSchema) {
    let location: WorkflowLocation = { section: 'settings', label: '多维表格与自动化' };
    try {
      const collab = new CollaborationService(this.db, this.actor);
      for (const f of s.fields.filter((f) => f.type === 'relation')) {
        location = { section: 'form', label: `表单字段：${f.label}`, field: f.key };
        const described = await collab.describe(f.tableId!);
        check([...(f.displayFieldIds ?? []), ...(f.referenceFieldIds ?? [])].every(id =>
          described.fields.some(field => field.id === id)), '关联显示或引用字段不存在、已停用或无权访问');
      }
      location = { section: 'settings', label: '多维表格与自动化' };
      const refundField = await caseRefundField(this.db, s);
      if (refundField) check(refundField.required && !refundField.visibleWhen && !s.binding,
        '案件退费须始终关联一条退费记录，审批结果由退费业务同步');
      if (s.binding) {
        const d = await collab.describe(s.binding.tableId);
        check((await collab.tableAccess(s.binding.tableId, this.db, 2)).access.automate !== false, '当前角色无自动化权限');
        check(
          s.binding.mode !== 'CREATE' || (d.table.source === 'CUSTOM' && !d.table.lifecycleKind),
          '正式业务表需关联现有记录；新增业务请使用对应业务模块',
        );
        for (const m of s.binding.mappings)
          check(
            d.fields.some((f) => f.id === m.target && f.writable),
            '回写字段不存在、只读或未获写权限',
          );
      }
      if (s.webhook) check(Object.keys(hookConfiguration()).includes(s.webhook), '自动化接口尚未配置');
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (error instanceof Error && typeof status === 'number' && status >= 400 && status < 500) {
        const contextual = new WorkflowError(error.message, status);
        contextual.location = location;
        throw contextual;
      }
      throw error;
    }
  }
  async options() {
    this.require('approval.read');
    const [users, roles] = await Promise.all([
      this.db.user.findMany({
        where: { status: 'ENABLED' },
        select: { id: true, username: true, employee: { select: { name: true } } },
        orderBy: { username: 'asc' },
        take: 2000,
      }),
      this.db.role.findMany({
        where: { status: 'ENABLED' },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    return {
      users: users.map((u) => ({
        id: u.id,
        name: u.employee?.name ? `${u.employee.name} (${u.username})` : u.username,
      })),
      roles,
      ownRoles: await this.roles(),
      hooks: this.actor.permissionCodes.includes('approval.manage') ? Object.keys(hookConfiguration()) : [],
    };
  }
  async start(
    input: {
      definitionId: string;
      title: string;
      content: Values;
      selections?: Record<string, string[]>;
      targetRecordId?: string;
      correctionOf?: string;
      caseRefundVersion?: number;
      caseRefundChanges?: Values;
      payrollBatchId?: string;
      payrollVersion?: number;
    },
    key: string,
  ) {
    this.require('approval.apply');
    this.require('approval.read');
    key = str(key, 150);
    const requestKey = this.actor.userId + ':' + key,
      requestHash = digest(input);
    return this.db
      .$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey},0))`;
          const old = await tx.workflowInstance.findUnique({ where: { requestKey } });
          if (old) {
            check(old.requestHash === requestHash, '同一请求编号不能提交不同内容', 409);
            return old.id;
          }
          await tx.$queryRaw`SELECT id FROM workflow_definition WHERE id=${input.definitionId} FOR SHARE`;
          const d = await tx.workflowDefinition.findFirst({
            where: { id: input.definitionId, enabled: true, version: { gt: 0 } },
          });
          check(d, '流程不存在或已停用', 404);
          check(!d.managedType, '请从对应业务记录发起审核', 403);
          let original: WorkflowInstance | null = null;
          if (input.correctionOf) {
            await tx.$queryRaw`SELECT id FROM workflow_instance WHERE id=${input.correctionOf} FOR UPDATE`;
            original = await tx.workflowInstance.findUnique({ where: { id: input.correctionOf } });
            check(
              original &&
                original.applicantId === this.actor.userId &&
                original.definitionId === d.id &&
                original.status === 'APPROVED',
              '只能更正本人已通过的申请',
              403,
            );
            check(snapshot(original).settings?.allowCorrection !== false, '该流程未开放更正申请', 403);
            check(
              !snapshot(original).binding || original.syncStatus === 'SYNCED',
              '请先处理原申请的回写异常',
            );
            const child = await tx.workflowInstance.findFirst({
              where: {
                selections: { path: ['_corrects'], equals: original.id },
                status: { in: ['PENDING', 'APPROVED'] },
              },
            });
            check(!child, '该申请已有处理中或已通过的更正，请打开最新更正单', 409);
          }
          const s = validateSchema(original ? original.snapshot : d.published),
            start = s.nodes.find((n) => n.type === 'START')!;
          check(!original || !input.payrollBatchId, '工资表请复制新草稿后提交');
          const payroll = input.payrollBatchId
            ? await preparePayroll(tx, this.actor, str(input.payrollBatchId), input.payrollVersion, s)
            : null;
          check(
            canSubmit(validateSchema(d.published), this.actor.userId, await this.roles(tx)),
            '你不在此流程的提交范围内',
            403,
          );
          check(canSubmit(s, this.actor.userId, await this.roles(tx)), '你不在原流程的提交范围内', 403);
          if (original && s.binding) {
            check(original.targetRecordId, '原申请缺少关联业务记录');
            s.binding.mode = 'UPDATE';
          }
          const targetRecordId = original?.targetRecordId ?? input.targetRecordId;
          const content = await this.merge(
            tx,
            s,
            start,
            original ? (original.content as Values) : {},
            input.content,
          );
          const refundField = await caseRefundField(tx, s);
          const caseRefund = refundField ? await this.prepareCaseRefund(tx, refundField, content, input.caseRefundVersion) : null;
          let refundChanges: Values | undefined;
          if (caseRefund && refundField) {
            if (original) {
              check(original.caseRefundRecordId === caseRefund.id && original.caseRefundVersion === caseRefund.version,
                '请从当前版本的原退费审批发起更正', 409);
              await correctableRefund(tx, caseRefund.id, caseRefund.version);
              refundChanges = await this.refundChanges(this.actor, refundField.tableId!, caseRefund.id, input.caseRefundChanges);
            }
            check(!s.binding && !payroll, '案件退费审批须使用退费业务联动');
            const duplicate = await tx.workflowInstance.findFirst({ where: { OR: [
              { caseRefundRecordId: caseRefund.id, status: 'PENDING' },
              ...(!refundChanges ? [{ caseRefundRecordId: caseRefund.id, caseRefundVersion: caseRefund.version, status: 'APPROVED' }] : []),
              { definitionId: d.id, caseRefundRecordId: null, status: 'PENDING',
                content: { path: [refundField.key], equals: caseRefund.id } },
            ] }, select: { id: true } });
            check(!duplicate, '这条退费记录已有进行中或当前版本已通过的案件退费审批', 409);
          }
          const selections: Values = {};
          if (payroll) Object.assign(content, await attachPayroll(tx, payroll, s));
          if (original) selections._corrects = original.id;
          for (const [node, ids] of Object.entries(input.selections ?? {})) {
            check(
              node !== '_employeeHandover' && s.nodes.some((n) => n.id === node && recipientRules(n).some((r) => r.type === 'SELECT')) &&
                Array.isArray(ids) &&
                ids.length > 0 &&
                ids.length <= 50,
              '自选审批人配置无效',
            );
            selections[node] = ids.map((id) => str(id));
          }
          check(input.caseRefundChanges === undefined || refundChanges, '只有退费更正申请可提交更正字段');
          if (refundChanges) selections._caseRefundChanges = refundChanges;
          selections._relationSnapshots = await this.captureRelations(s, content, content, {}, refundField?.key, refundChanges);
          if (s.binding) {
            const c = new CollaborationService(this.db, this.actor);
            check((await c.tableAccess(s.binding.tableId, tx, 2)).access.automate !== false, '当前角色无自动化权限');
            if (s.binding.mode === 'UPDATE') {
              check(targetRecordId, '请选择回写业务记录');
              const r = await c.record(s.binding.tableId, targetRecordId);
              selections._targetVersion = r.record.version;
            }
            // Capture the schema version too; a later schema change needs explicit reconciliation.
            selections._schemaVersion = (await c.describe(s.binding.tableId)).table.schemaVersion;
          }
          await lockParticipants(tx, s, this.actor.userId, selections, content);
          const i = await tx.workflowInstance.create({
            data: {
              definitionId: d.id,
              businessType: payroll ? 'PAYROLL' : 'CUSTOM',
              definitionVersion: original?.definitionVersion ?? d.version,
              title: str(input.title, 200),
              snapshot: json(s),
              content: json(content),
              selections: json(selections),
              applicantId: this.actor.userId,
              currentNode: start.id,
              targetRecordId: targetRecordId ?? null,
              ...(caseRefund ? { caseRefundRecordId: caseRefund.id, caseRefundVersion: caseRefund.version } : {}),
              requestKey,
              requestHash,
            },
          });
          if (payroll)
            await tx.payrollBatch.update({
              where: { id: payroll.id },
              data: { workflowInstanceId: i.id, version: { increment: 1 } },
            });
          await this.log(tx, i, 'APPLY');
          if (original) {
            await this.log(tx, i, 'CORRECTION', `更正原申请：${original.id}`);
            await this.log(tx, original, 'CORRECTION_STARTED', `更正申请：${i.id}`);
          }
          await this.advance(tx, i, this.next(s, start.id, content));
          if (refundChanges && i.caseRefundRecordId) await refreshCaseRefundRecord(tx, i.caseRefundRecordId, this.actor.userId);
          return i.id;
        },
        { timeout: 30000 },
      )
      .then((id) => this.detail(id));
  }
  /** Called only by domain adapters inside their existing business transaction. */
  async startOffice(input: { kind: OfficeKind; organizationId: string; content: Values }, key: string) {
    this.require('approval.apply'); this.require('approval.read');
    const requestKey = this.actor.userId + ':office:' + str(key, 150), requestHash = digest(input);
    const id = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey},0))`;
      const old = await tx.workflowInstance.findUnique({ where: { requestKey } });
      if (old) { check(old.requestHash === requestHash, '同一请求编号不能提交不同内容', 409); return old.id; }
      await tx.$queryRaw`SELECT id FROM "user" WHERE id=${this.actor.userId} FOR SHARE`;
      const { org, applicant, policy, values, receiptNumbers, schema } = await new OfficeService(this.db, this.actor).prepare(tx, input.kind, input.organizationId, input.content);
      validateSchema(schema);
      if (!schema.nodes.some(n=>n.id==='followup')) await lockParticipants(tx,schema,this.actor.userId);
      // Seed read-only receipt details exclusively from the validated stock documents.
      const { receiptLines, ...editable } = values;
      const content = await this.merge(tx, schema, schema.nodes[0], receiptLines ? { receiptLines } : {}, editable);
      const title = officeNames[input.kind] + ' · ' + applicant.employee!.name;
      const d = await tx.workflowDefinition.create({ data: { name: title, managedType: input.kind, draft: json(schema), published: json(schema), version: 1, createdBy: this.actor.userId } });
      const i = await tx.workflowInstance.create({ data: { definitionId: d.id, definitionVersion: 1, businessType: input.kind, title, snapshot: json(schema), content: json(content), selections: {}, applicantId: this.actor.userId, currentNode: 'start', requestKey, requestHash } });
      await tx.officeRequest.create({ data: { workflowId: i.id, kind: input.kind, applicantId: this.actor.userId, employeeId: applicant.employee!.id, applicantName: applicant.employee!.name, organizationId: org.id, organizationName: org.name, organizationPath: org.path, policySnapshot: json(policy), content: json(content), requestedAmount: input.kind === 'REIMBURSEMENT' ? decimal(content.amount) : 0 } });
      if (receiptNumbers.length) {
        const bound = await tx.stockDocument.updateMany({
          where: { number: { in: receiptNumbers }, workflowId: null, claimantId: this.actor.userId,
            baseId: policy.suppliesBaseId!, kind: 'RECEIPT', status: 'POSTED' },
          data: { workflowId: i.id },
        });
        check(bound.count === receiptNumbers.length, '入库单已被关联，请刷新后重试', 409);
      }
      await this.log(tx, i, 'APPLY'); await this.advance(tx, i, 'review'); return i.id;
    }, { timeout: 30000 });
    return this.detail(id);
  }
  async startManaged(
    tx: Tx,
    input: {
      businessType: 'SOP_REVIEW' | 'QUALITY_ANALYSIS' | 'CASE_REGISTRATION';
      sourceId: string;
      title: string;
      reviewerId: string;
      content: Values;
      fields: FormField[];
    },
  ) {
    this.require('approval.apply');
    this.require('approval.read');
    check(this.actor.userId !== input.reviewerId, '不能审核本人提交的业务', 403);
    const fields = Object.fromEntries(input.fields.map((f) => [f.key, 'READ' as const]));
    const schema: WorkflowSchema = {
      description: '由业务记录发起，保留业务权限、材料版本及审核校验。',
      fields: input.fields,
      settings: { audience: { mode: 'NONE' }, allowWithdraw: true, allowCorrection: false },
      nodes: [
        { id: 'start', name: '提交业务审核', type: 'START', x: 0, y: 0, fields },
        {
          id: 'review',
          name: input.title,
          type: 'APPROVAL',
          x: 0,
          y: 160,
          rule: { type: 'USER', ids: [input.reviewerId] },
          mode: 'ALL',
          fields,
          actions: { forward: false, add: false, return: false },
          timeoutHours: 72,
          timeoutAction: 'REMIND',
        },
        { id: 'end', name: '更新业务状态', type: 'END', x: 0, y: 320 },
      ],
      edges: [
        { id: 'start-review', from: 'start', to: 'review' },
        { id: 'review-end', from: 'review', to: 'end' },
      ],
    };
    validateSchema(schema);
    validateValues(schema.fields, input.content);
    const requestKey = `managed:${input.businessType}:${input.sourceId}`;
    const definition = await tx.workflowDefinition.create({
      data: {
        name: input.title,
        managedType: input.businessType,
        draft: json(schema),
        published: json(schema),
        version: 1,
        createdBy: this.actor.userId,
      },
    });
    await lockParticipants(tx, schema, this.actor.userId);
    const instance = await tx.workflowInstance.create({
      data: {
        definitionId: definition.id,
        definitionVersion: 1,
        businessType: input.businessType,
        title: input.title,
        snapshot: json(schema),
        content: json(input.content),
        selections: {},
        applicantId: this.actor.userId,
        currentNode: 'start',
        requestKey,
        requestHash: digest(input),
      },
    });
    if (input.businessType === 'SOP_REVIEW')
      await tx.qualityReview.update({
        where: { submissionId: input.sourceId },
        data: {
          workflowInstanceId: instance.id,
          reviewerUserId: input.reviewerId,
          status: 'PENDING',
          version: { increment: 1 },
        },
      });
    else if (input.businessType === 'CASE_REGISTRATION')
      await tx.caseRegistration.update({ where: { id: input.sourceId }, data: { workflowInstanceId: instance.id } });
    else
      await tx.analysisCloseRequest.update({
        where: { id: input.sourceId },
        data: { workflowInstanceId: instance.id },
      });
    await guardManagedReview(tx, this.actor, instance.id, 'READ');
    await this.log(tx, instance, 'APPLY');
    await this.advance(tx, instance, 'review');
    return instance.id;
  }
  private next(s: WorkflowSchema, id: string, values: Values) {
    const edges = s.edges
      .filter((e) => e.from === id)
      .sort((a, b) => (a.priority ?? 160) - (b.priority ?? 160));
    const e =
      edges.find((e) => conditionalEdge(e) && matchesEdge(e, values)) ??
      edges.find((e) => !conditionalEdge(e));
    check(e, '没有可用的后续节点');
    return e.to;
  }
  private async recipients(tx: Tx, n: FlowNode, i: WorkflowInstance, advancing = false) {
    if (n.type === 'CC' && n.ccRules !== undefined) {
      const all: string[] = [];
      for (const [index, rule] of n.ccRules.entries()) {
        all.push(
          ...(await this.recipients(
            tx,
            { ...n, name: `${n.name} / 抄送对象 ${index + 1}`, ccRules: undefined, rule },
            i,
          )),
        );
      }
      const ids = [...new Set(all)];
      check(ids.length > 0 && ids.length <= 100, `${n.name}合并后的抄送人数须为1至100人`);
      return ids;
    }
    const rule = n.rule!;
    const now = new Date();
    let ids: string[] = [];
    if (rule.type === 'SELF') ids = [i.applicantId];
    if (rule.type === 'USER') ids = rule.ids!;
    if (rule.type === 'ROLE')
      ids = (
        await tx.userRole.findMany({
          where: {
            roleId: { in: rule.ids },
            user: { status: 'ENABLED', OR: [{ employeeId: null }, { employee: { deletedAt: null, status: { not: 'LEAVED' } } }] },
            role: { status: 'ENABLED' },
            revokedAt: null,
            validFrom: { lte: now },
            OR: [{ validUntil: null }, { validUntil: { gt: now } }],
          },
        })
      ).map((r) => r.userId);
    if (rule.type==='ROLE' && n.type==='APPROVAL') ids=await localApprovers(tx,i.applicantId,ids);
    if (rule.type === 'SELECT') ids = (i.selections as Record<string, string[]>)[n.id] ?? [];
    if (rule.type === 'FIELD') ids = [String((i.content as Values)[rule.field!] ?? '')];
    if (['MANAGER', 'SUPERVISOR'].includes(rule.type)) {
      const u = await tx.user.findUnique({ where: { id: i.applicantId } });
      check(u?.employeeId, '发起人未绑定员工，无法解析负责人');
      let employee = u.employeeId;
      if (rule.type === 'MANAGER') {
        const a = await tx.employeeAssignment.findMany({
          where: {
            employeeId: employee,
            endedAt: null,
            startedAt: { lte: now },
            organization: { status: 'ENABLED' },
          },
          include: { organization: true },
        });
        const managers = [...new Set(a.map((x) => x.organization.managerEmployeeId).filter(Boolean))];
        check(managers.length === 1, '部门负责人缺失或存在多个，请完善任职信息');
        employee = managers[0]!;
        ids = (await tx.user.findMany({ where: { employeeId: employee, status: 'ENABLED' } })).map(
          (u) => u.id,
        );
      } else
        for (let level = 0; level < (rule.levels ?? 1); level++) {
          const line = await tx.employeeReportingLine.findFirst({
            where: { employeeId: employee, endedAt: null, startedAt: { lte: now } },
          });
          check(line, '所需层级主管未配置');
          employee = line.managerEmployeeId;
          const manager = await tx.user.findFirst({
            where: {
              employeeId: employee,
              status: 'ENABLED',
              employee: { deletedAt: null, status: { not: 'LEAVED' } },
            },
          });
          check(manager, '主管没有可用账号');
          ids.push(manager.id);
        }
    }
    if (advancing && n.type === 'APPROVAL' && ['USER', 'SELECT', 'FIELD'].includes(rule.type))
      ids = routedIds(i.selections as Values, n.id, ids);
    ids = [...new Set(ids)];
    if ((i.caseRefundRecordId || i.businessType === 'PAYROLL' || isOffice(i.businessType)) && n.type === 'APPROVAL')
      check(!ids.includes(i.applicantId), '不能由提交人本人审批', 403);
    check(ids.length > 0 && ids.length <= 100, `${n.name}没有可用处理人`);
    await tx.$queryRaw`SELECT id FROM "user" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
    const users = await tx.user.findMany({
      where: {
        id: { in: ids },
        status: 'ENABLED',
        OR: [{ employeeId: null }, { employee: { deletedAt: null, status: { not: 'LEAVED' } } }],
      },
    });
    check(users.length === ids.length, `${n.name}包含已停用或离职账号`);
    for (const id of ids) {
      const context = await new AuthorizationContextLoader(tx).load(id);
      new AuthorizationService().requireAction(context, 'approval.read');
      new AuthorizationService().requireAction(
        context,
        n.type === 'CC' ? 'approval.read' : 'approval.process',
      );
    }
    return ids;
  }
  private async log(
    tx: Tx,
    i: WorkflowInstance,
    action: string,
    remark?: string,
    requestKey?: string,
    changes?: unknown,
    actorId = this.actor.userId,
  ) {
    return tx.workflowLog.create({
      data: {
        instanceId: i.id,
        nodeId: i.currentNode,
        actorId,
        action,
        remark: remark?.slice(0, 2000),
        requestKey,
        changes: changes ? json(changes) : undefined,
      },
    });
  }
  private resultTitle(i: WorkflowInstance, result: string) {
    const name = officeNames[i.businessType as OfficeKind];
    return name ? `您的${name}${result}` : `审批${result}`;
  }

  // Settle only the tasks leaving this visit. Later rounds, CCs and result notices stay independent.
  private async settleNotices(
    tx: Tx, i: WorkflowInstance, action: string, current: {id: string; assigneeId: string} | null, any: boolean,
  ) {
    if (action === 'ADD') return;
    const closeVisit = ['WITHDRAW', 'REJECT', 'RETURN'].includes(action) || (action === 'APPROVE' && any);
    const tasks = closeVisit
      ? await tx.workflowTask.findMany({
          where: { instanceId: i.id, visit: i.visit, status: 'PENDING' },
          select: { id: true, assigneeId: true },
        })
      : current ? [current] : [];
    if (!tasks.length) return;
    const keys = tasks.map(t => `workflow:${i.id}:${t.id}:${t.assigneeId}`);
    if (tasks.some(t => t.assigneeId === i.applicantId))
      keys.push(`workflow:${i.id}:return:${i.visit}:${i.applicantId}`);
    await tx.notification.updateMany({
      where: {
        relatedId: i.id, relatedType: 'WORKFLOW', type: 'APPROVAL',
        OR: [
          { deduplicationKey: { in: keys } },
          ...tasks.map(t => ({ deduplicationKey: { startsWith: `workflow:timeout:${t.id}:` } })),
        ],
      },
      data: {
        isRead: true,
        title: action === 'WITHDRAW' ? '该申请已撤回，无需审批'
          : action === 'RESUBMIT' ? '已修改并重新提交'
          : action === 'RETURN' ? '该申请已退回'
          : action === 'REJECT' ? '该申请已驳回'
          : action === 'FORWARD' ? '该审批已转办' : '审批待办已处理',
      },
    });
  }

  private async notify(tx: Tx, i: WorkflowInstance, userId: string, tag: string, title: string, remark?: string) {
    await tx.notification.upsert({
      where: { deduplicationKey: `workflow:${i.id}:${tag}:${userId}` },
      create: {
        userId,
        type: 'APPROVAL',
        title,
        content: remark?.trim() ? `${i.title}\n审批意见：${remark.trim()}` : i.title,
        relatedId: i.id,
        relatedType: 'WORKFLOW',
        routeUrl: `/approvals?instance=${i.id}`,
        deduplicationKey: `workflow:${i.id}:${tag}:${userId}`,
      },
      update: {},
    });
  }
  private async advance(tx: Tx, i: WorkflowInstance, id: string, returnRemark?: string) {
    const s = snapshot(i);
    if (isOffice(i.businessType) && id === 'followup' && !((i.selections as Values).followup as string[] | undefined)?.length) id = 'end';
    let steps = 0;
    while (++steps <= s.nodes.length + 1) {
      const n = s.nodes.find((n) => n.id === id);
      check(n, '流程节点不存在');
      i.currentNode = id;
      i.visit++;
      await tx.workflowInstance.update({ where: { id: i.id }, data: { currentNode: id, visit: i.visit } });
      if (n.type === 'END') {
        if (i.caseRefundRecordId) {
          const restart = await tx.workflowTask.findFirst({
            where: { instanceId: i.id, status: 'APPROVED', assigneeId: i.applicantId,
              nodeId: s.nodes.find(node => node.type === 'START')!.id },
            orderBy: { visit: 'desc' }, select: { visit: true },
          });
          check(await tx.workflowTask.count({ where: {
            instanceId: i.id, status: 'APPROVED', assigneeId: { not: i.applicantId },
            visit: { gt: restart?.visit ?? 0 },
            nodeId: { in: s.nodes.filter(node => node.type === 'APPROVAL').map(node => node.id) },
          } }), '案件退费必须经过人工审批', 409);
        }
        if (i.businessType === 'PAYROLL')
          check(
            await tx.workflowTask.count({
              where: { instanceId: i.id, status: 'APPROVED', assigneeId: { not: i.applicantId } },
            }),
            '工资表必须经过人工审核',
            409,
          );
        if (i.businessType === 'PAYROLL') await checkSettlementApprovals(tx, i.id, true);
        validateValues(s.fields, i.content as Values);
        const refundChanges = (i.selections as Values)._caseRefundChanges as Values | undefined;
        if (i.caseRefundRecordId && refundChanges) {
          const field = await caseRefundField(tx, s);
          check(field && i.caseRefundVersion !== null, '退费更正缺少原记录', 409);
          const owner = await new AuthorizationContextLoader(tx).load(i.applicantId);
          const collab = new CollaborationService(this.db, owner);
          const schema = await collab.describe(field.tableId!);
          const { record } = await collab.record(field.tableId!, i.caseRefundRecordId);
          const changes = prepareRefundChanges(schema.fields, record, refundChanges);
          i.caseRefundVersion = await applyRefundChanges(tx, {
            recordId: i.caseRefundRecordId, version: i.caseRefundVersion, workflowId: i.id,
            actorId: this.actor.userId, changes, fields: schema.fields,
          });
          const selections = i.selections as Values;
          const references = selections._relationSnapshots as RelationSnapshots;
          references[field.key].version = i.caseRefundVersion;
          i.selections = json(selections) as Prisma.JsonValue;
        }
        i.status = 'APPROVED';
        await tx.workflowInstance.update({
          where: { id: i.id },
          data: {
            status: 'APPROVED',
            finishedAt: new Date(),
            ...(i.businessType === 'PAYROLL' ? { syncStatus: 'SYNCED' } : {}),
            ...(refundChanges ? { caseRefundVersion: i.caseRefundVersion, selections: i.selections as Prisma.InputJsonValue } : {}),
          },
        });
        if (i.caseRefundRecordId) await refreshCaseRefundRecord(tx, i.caseRefundRecordId, this.actor.userId);
        await this.log(tx, i, 'COMPLETED');
        await this.sync(tx, i);
        if (s.webhook) await tx.workflowDelivery.create({ data: { instanceId: i.id, hook: s.webhook } });
        await this.notify(tx, i, i.applicantId, 'completed', this.resultTitle(i, '已通过'));
        return;
      }
      if (n.type === 'START') {
        await tx.workflowTask.create({
          data: { instanceId: i.id, nodeId: n.id, visit: i.visit, assigneeId: i.applicantId },
        });
        await this.notify(tx, i, i.applicantId, `return:${i.visit}`, this.resultTitle(i, '已退回，请修改后重新提交'), returnRemark);
        return;
      }
      if (n.type === 'BRANCH') {
        await this.log(tx, i, 'BRANCH');
        id = this.next(s, id, i.content as Values);
        continue;
      }
      if (n.type === 'APPROVAL' && n.approvalType && n.approvalType !== 'MANUAL') {
        await this.log(
          tx,
          i,
          n.approvalType === 'APPROVE' ? 'RULE_APPROVE' : 'RULE_REJECT',
          '按发布时配置的自动审批规则执行',
        );
        if (n.approvalType === 'REJECT') {
          await tx.workflowInstance.update({
            where: { id: i.id },
            data: { status: 'REJECTED', finishedAt: new Date() },
          });
          if (s.webhook) await tx.workflowDelivery.create({ data: { instanceId: i.id, hook: s.webhook } });
          await this.notify(tx, i, i.applicantId, 'rule-rejected', this.resultTitle(i, '已按配置自动驳回'));
          return;
        }
        id = this.next(s, id, i.content as Values);
        continue;
      }
      const ids = await this.recipients(tx, n, i, true);
      if (n.type === 'CC') {
        await tx.workflowTask.createMany({
          data: ids.map((assigneeId) => ({
            instanceId: i.id,
            nodeId: id,
            visit: i.visit,
            assigneeId,
            status: 'CC',
          })),
        });
        for (const user of ids) await this.notify(tx, i, user, `cc:${i.visit}`, '审批抄送');
        await this.log(tx, i, 'CC');
        id = this.next(s, id, i.content as Values);
        continue;
      }
      const done =
        n.skipRepeated && !(i.selections as Values)._repeatInvalidated
          ? (
              await tx.workflowTask.findMany({
                where: { instanceId: i.id, status: { in: ['APPROVED', 'AUTO_APPROVED'] } },
              })
            ).map((t) => t.assigneeId)
          : [];
      const skipVisit = n.mode === 'ANY' && ids.some(x => done.includes(x));
      let active = 0;
      for (const [position, assigneeId] of ids.entries()) {
        const skipped = done.includes(assigneeId);
        const sequential = n.mode === 'SEQUENTIAL' || n.rule?.type === 'SUPERVISOR';
        const status = skipped ? 'SKIPPED' : sequential && active > 0 ? 'WAITING' : 'PENDING';
        if (!skipped) active++;
        const task = await tx.workflowTask.create({
          data: {
            instanceId: i.id,
            nodeId: id,
            visit: i.visit,
            assigneeId,
            position,
            status,
            dueAt:
              status === 'PENDING' && n.timeoutHours ? new Date(Date.now() + n.timeoutHours * 3600000) : null,
            processedAt: skipped ? new Date() : null,
          },
        });
        if (status === 'PENDING' && !skipVisit)
          await this.notify(tx, i, assigneeId, task.id, '有新的审批待办', returnRemark);
      }
      await this.log(tx, i, 'ENTER');
      if (!active || skipVisit) {
        await tx.workflowTask.updateMany({
          where: { instanceId: i.id, visit: i.visit, status: { in: ['PENDING', 'WAITING'] } },
          data: { status: 'CANCELLED' },
        });
        await this.log(tx, i, 'SKIP_REPEATED');
        id = this.next(s, id, i.content as Values);
        continue;
      }
      return;
    }
    throw new WorkflowError('流程自动流转超出安全步数');
  }
  private async prepareCaseRefund(tx: Tx, field: FormField, values: Values, expectedVersion?: unknown) {
    const id = str(values[field.key]);
    const tableId = field.tableId!;
    const collab = new CollaborationService(this.db, this.actor);
    const schema = await collab.describe(tableId);
    const { record } = await collab.record(tableId, id);
    const missing = caseRefundMissingFields(schema.fields, record.values);
    check(!missing.length, '请补齐退费资料：' + missing.join('、'));
    const reviewFields = schema.fields.filter(item => field.referenceFieldIds?.includes(item.id));
    check(Object.keys(caseRefundRequiredFields).every(key =>
      reviewFields.some(item => (item.options as { lifecycleKey?: string }).lifecycleKey === key)),
    '请联系流程管理员配置退费金额、退案事由和退款账户的审批引用', 409);
    const version = await lockCaseRefundRecord(tx, tableId, id);
    check(version === record.version && (expectedVersion === undefined || expectedVersion === version),
      '退费记录已更新，请刷新资料并核对后提交', 409);
    return { id, version };
  }
  private async refundChanges(actor: AuthorizationContext, tableId: string, id: string, input: unknown) {
    const collab = new CollaborationService(this.db, actor);
    const schema = await collab.describe(tableId);
    const { record } = await collab.record(tableId, id);
    return prepareRefundChanges(schema.fields, record, input);
  }
  private async captureRelations(s: WorkflowSchema, values: Values, changed: Values, previous: RelationSnapshots = {},
    refundField?: string, refundChanges?: Values) {
    const result: RelationSnapshots = { ...previous };
    const collab = new CollaborationService(this.db, this.actor);
    for (const f of s.fields.filter(f => f.type === 'relation' && f.key in changed)) {
      delete result[f.key];
      if (!values[f.key] || !matches(f.visibleWhen, values)) continue;
      const schema = await collab.describe(f.tableId!);
      check([...(f.displayFieldIds ?? []), ...(f.referenceFieldIds ?? [])].every(id => schema.fields.some(field => field.id === id)),
        `${f.label}：关联字段已停用或无权读取，请联系流程管理员`);
      const { record } = await collab.record(f.tableId!, String(values[f.key]));
      const source = refundChanges && f.key === refundField ? {
        ...record, values: { ...record.values, ...refundChanges },
      } : record;
      result[f.key] = relationSnapshot(f, schema.fields, source as unknown as RelationRecord);
    }
    return result;
  }
  private async merge(tx: Tx, s: WorkflowSchema, n: FlowNode, old: Values, patch: Values) {
    check(patch && typeof patch === 'object' && !Array.isArray(patch), '表单数据格式错误');
    const roles = await this.roles(tx);
    const next = { ...old };
    for (const [key, value] of Object.entries(patch)) {
      const f = s.fields.find((f) => f.key === key);
      check(f && !computed(f) && fieldMode(n, key, roles) === 'EDIT', '包含只读、隐藏或未知字段', 403);
      next[key] = value;
    }
    const leave = leaveDateFields(s.fields);
    if (leave && (n.type === 'START' || [leave.start, leave.end, leave.days].some(key => Object.hasOwn(patch, key)))) {
      const range = leaveDateRange(leave, next);
      check(!range.error, range.error ?? '');
      next[leave.days] = range.days;
    }
    for (const key of Object.keys(patch))
      check(
        matches(s.fields.find((f) => f.key === key)!.visibleWhen, next),
        '不能修改当前条件下隐藏的字段',
        403,
      );
    const out = validateValues(
      s.fields,
      next,
      new Set(s.fields.filter((f) => fieldMode(n, f.key, roles) === 'EDIT').map((f) => f.key)),
    );
    for (const f of s.fields) {
      const value = out[f.key];
      if (!value) continue;
      if (f.type === 'file' && f.key in patch) {
        const existing = Array.isArray(old[f.key]) ? (old[f.key] as string[]) : [];
        const added = (value as string[]).filter((id) => !existing.includes(id));
        check(
          (await tx.workflowFile.count({ where: { id: { in: added }, ownerId: this.actor.userId } })) ===
            added.length,
          '附件不存在或无访问权限',
          403,
        );
      }
      if (f.type === 'relation' && f.key in patch)
        await new CollaborationService(this.db, this.actor).record(f.tableId!, String(value));
      if (f.type === 'user' && f.key in patch)
        check(await tx.user.count({ where: { id: String(value), status: 'ENABLED' } }), '人员账号不可用');
    }
    return out;
  }
  async act(
    id: string,
    input: {
      action: string;
      version: number;
      values?: Values;
      remark?: string;
      userIds?: string[];
      returnNode?: string;
      targetVersion?: number;
      caseRefundVersion?: number;
      caseRefundChanges?: Values;
      nextApproverIds?: string[];
      confirmedContractAmount?: string;
    },
    key: string,
    automatic = false,
  ) {
    this.require('approval.read');
    this.require(
      input.action === 'RESUBMIT' || input.action === 'WITHDRAW'
        ? 'approval.apply'
        : input.action === 'RETRY_SYNC'
          ? 'approval.read'
          : 'approval.process',
    );
    check(
      ['APPROVE', 'REJECT', 'RETURN', 'FORWARD', 'ADD', 'RESUBMIT', 'WITHDRAW', 'RETRY_SYNC'].includes(
        input.action,
      ),
      '审批操作无效',
    );
    check(!input.remark || (typeof input.remark === 'string' && input.remark.length <= 2000), '审批意见过长');
    const requestKey = this.actor.userId + ':' + str(key, 150),
      hash = digest({ id, ...input });
    await this.db.$transaction(
      async (tx) => {
        await lockManagedReview(tx, id);
        await tx.$queryRaw`SELECT id FROM workflow_instance WHERE id=${id} FOR UPDATE`;
        const i = await tx.workflowInstance.findUnique({ where: { id } });
        check(i, '审批不存在', 404);
        await guardManagedReview(tx, this.actor, id, 'READ');
        const replay = await tx.workflowLog.findUnique({ where: { requestKey } });
        if (replay) {
          check(
            replay.instanceId === id && (replay.changes as Values)?.requestHash === hash,
            '请求编号已使用',
            409,
          );
          return;
        }
        check(i.version === input.version, '审批已发生变化，请刷新后重试', 409);
        await guardManagedReview(tx, this.actor, id, input.action, input.remark);
        if (isOffice(i.businessType)) {
          check(!automatic, '运营审批必须人工处理', 403);
          check(input.action !== 'RETURN' || input.returnNode === 'start', '请退回申请人修改');
          check(input.nextApproverIds === undefined || (input.action === 'APPROVE' && i.currentNode === 'review'), '仅行政首审可选择后续审批人', 403);
        }
        if (i.businessType === 'PAYROLL') {
          check(!automatic, '工资审批必须人工处理', 403);
          if (input.action === 'APPROVE')
            check(i.applicantId !== this.actor.userId, '不能审核本人工资表', 403);
        }
        if (isManagedReview(i.businessType)) check(!automatic, '业务审核必须由指定审核人处理', 403);
        const s = snapshot(i),
          n = s.nodes.find((n) => n.id === i.currentNode)!;
        if (input.action === 'RETRY_SYNC') {
          check(
            i.status === 'APPROVED' &&
              i.syncStatus === 'FAILED' &&
              (i.applicantId === this.actor.userId || this.actor.permissionCodes.includes('approval.manage')),
            '当前不能重试同步',
            403,
          );
          if (input.targetVersion !== undefined) {
            check(Number.isSafeInteger(input.targetVersion) && input.targetVersion > 0, '记录版本无效');
            i.selections = json({
              ...(i.selections as Values),
              _targetVersion: input.targetVersion,
            }) as Prisma.JsonValue;
            await tx.workflowInstance.update({
              where: { id },
              data: { selections: i.selections as Prisma.InputJsonValue },
            });
          }
          await this.sync(tx, i);
        } else {
          check(i.status === 'PENDING', '审批已经结束', 409);
          const task = await tx.workflowTask.findFirst({
            where: { instanceId: id, visit: i.visit, status: 'PENDING', assigneeId: this.actor.userId },
          });
          if (input.action === 'WITHDRAW')
            check(i.applicantId === this.actor.userId, '只能撤回本人申请', 403);
          else check(task, '没有属于你的当前待办', 403);
          if (input.action === 'RESUBMIT')
            check(n.type === 'START' && i.applicantId === this.actor.userId, '当前不是重新提交节点', 403);
          else if (input.action !== 'WITHDRAW') check(n.type === 'APPROVAL', '当前节点不可审批');
          const actionKey = { FORWARD: 'forward', ADD: 'add', RETURN: 'return' }[input.action] as
            | 'forward'
            | 'add'
            | 'return'
            | undefined;
          if (actionKey) check(n.actions?.[actionKey] !== false, '当前节点未开放此操作', 403);
          if (input.action === 'WITHDRAW')
            check(s.settings?.allowWithdraw !== false, '该流程不允许撤回', 403);
          await this.settleNotices(tx, i, input.action, task, n.mode === 'ANY');
          if (input.action === 'APPROVE' && n.actions?.remarkRequired)
            check(input.remark?.trim(), '请填写审批意见');
          if (
            input.action === 'RETURN' ||
            Object.entries(input.values ?? {}).some(
              ([k, v]) => digest(v) !== digest((i.content as Values)[k] ?? null),
            )
          ) {
            i.selections = json({
              ...(i.selections as Values),
              _repeatInvalidated: true,
            }) as Prisma.JsonValue;
            await tx.workflowInstance.update({
              where: { id },
              data: { selections: i.selections as Prisma.InputJsonValue },
            });
          }
          if (['APPROVE', 'RESUBMIT'].includes(input.action)) {
            const values = await this.merge(tx, s, n, i.content as Values, input.values ?? {});
            const refundField = await caseRefundField(tx, s);
            let refundChanges = (i.selections as Values)._caseRefundChanges as Values | undefined;
            if (refundField) {
              const originalRecord = i.caseRefundRecordId ?? (i.content as Values)[refundField.key];
              check(values[refundField.key] === originalRecord, '请在原关联退费记录上补录资料', 409);
              if (input.action === 'RESUBMIT') {
                const refund = await this.prepareCaseRefund(tx, refundField, values, input.caseRefundVersion);
                if (refundChanges) {
                  check(i.caseRefundVersion === refund.version, '原退费审批已不是当前版本', 409);
                  await correctableRefund(tx, refund.id, refund.version);
                  refundChanges = await this.refundChanges(this.actor, refundField.tableId!, refund.id, input.caseRefundChanges ?? refundChanges);
                  i.selections = json({ ...(i.selections as Values), _caseRefundChanges: refundChanges }) as Prisma.JsonValue;
                }
                check(!await tx.workflowInstance.count({
                  where: { id: { not: i.id }, caseRefundRecordId: refund.id, OR: [
                    { status: 'PENDING' }, ...(!refundChanges ? [{ status: 'APPROVED', caseRefundVersion: refund.version }] : []),
                  ] },
                }), '这条退费记录已有进行中或当前版本已通过的案件退费审批', 409);
                i.caseRefundRecordId = refund.id;
                i.caseRefundVersion = refund.version;
              } else {
                check(!automatic && this.actor.userId !== i.applicantId, '案件退费须由其他审批人审核', 403);
                check(i.caseRefundRecordId, '此申请需先退回，由申请人补录并重新提交', 409);
                check(await lockCaseRefundRecord(tx, refundField.tableId!, i.caseRefundRecordId) === i.caseRefundVersion,
                  '退费资料版本已变化，请退回申请人重新提交', 409);
              }
            }
            if (isOffice(i.businessType)) {
              if (input.action === 'RESUBMIT') {
                if(!s.nodes.some(node=>node.id==='followup')&&i.businessType==='REIMBURSEMENT')
                  check(decimal(values.amount).eq(decimal((i.content as Values).amount)),'变更金额须重新发起申请');
                delete values.approvedAmount;
                i.selections = json({ ...(i.selections as Values), followup: [] }) as Prisma.JsonValue;
                const office = new OfficeService(this.db, this.actor);
                await office.checkCase(tx, values);
                check(values.receiptNo === (i.content as Values).receiptNo,'关联入库单不可变更，请撤回后重新发起');
                const request=await tx.officeRequest.findUniqueOrThrow({where:{workflowId:i.id}});
                await office.normalizeStock(tx,i.businessType as OfficeKind,request.policySnapshot as unknown as import('@prisma/client').OfficePolicy,values,i.id);
              }
              if (n.id === 'review' && input.action === 'APPROVE') {
                const ids = input.nextApproverIds ?? [];
                check(!ids.length||s.nodes.some(node=>node.id==='followup'),'分所审批按固定流程办理',403);
                check(Array.isArray(ids) && ids.length <= 50 && ids.every(uid => typeof uid === 'string' && uid !== this.actor.userId && uid !== i.applicantId), '请选择其他有效审批人，不能选择申请人或本人');
                const selected = ids.length ? await this.recipients(tx, { ...n, rule: { type: 'USER', ids } }, i) : [];
                i.selections = json({ ...(i.selections as Values), followup: selected }) as Prisma.JsonValue;
              }
              validateOfficeContent(i.businessType as OfficeKind, values, input.action === 'APPROVE');
              await tx.officeRequest.update({ where: { workflowId: i.id }, data: { content: json(values), requestedAmount: i.businessType === 'REIMBURSEMENT' ? decimal(values.amount) : 0, version: { increment: 1 } } });
            }
            const prior = (i.selections as Values)._relationSnapshots as RelationSnapshots | undefined;
            const currentRoles = await this.roles(tx);
            const changed = input.action === 'RESUBMIT'
              ? Object.fromEntries(s.fields.filter(f => f.type === 'relation' && fieldMode(n, f.key, currentRoles) === 'EDIT').map(f => [f.key, values[f.key]]))
              : Object.fromEntries(Object.entries(input.values ?? {}).filter(([k, v]) => digest(v) !== digest((i.content as Values)[k] ?? null)));
            if (refundField && input.action === 'RESUBMIT') changed[refundField.key] = values[refundField.key];
            const relations = await this.captureRelations(s, values, changed, prior, refundField?.key, refundChanges);
            i.selections = json({ ...(i.selections as Values), _relationSnapshots: relations }) as Prisma.JsonValue;
            i.content = json(values) as Prisma.JsonValue;
            i.decidedBy = this.actor.userId;
            await tx.workflowInstance.update({
              where: { id },
              data: { content: i.content as Prisma.InputJsonValue, selections: i.selections as Prisma.InputJsonValue,
                decidedBy: this.actor.userId, caseRefundRecordId: i.caseRefundRecordId, caseRefundVersion: i.caseRefundVersion },
            });
            if (i.businessType === 'SOP_REVIEW') await freezeSopReviewChecklist(tx, id, 'workflow');
            await tx.workflowTask.update({
              where: { id: task!.id },
              data: {
                status: automatic ? 'AUTO_APPROVED' : 'APPROVED',
                remark: input.remark,
                processedAt: new Date(),
              },
            });
            let waiting = await tx.workflowTask.findMany({
              where: { instanceId: id, visit: i.visit, status: { in: ['WAITING', 'PENDING'] } },
              orderBy: { position: 'asc' },
            });
            if (n.mode === 'ANY') {
              await tx.workflowTask.updateMany({
                where: { instanceId: id, visit: i.visit, status: { in: ['WAITING', 'PENDING'] } },
                data: { status: 'CANCELLED' },
              });
              waiting = [];
            }
            if (!waiting.length) await this.advance(tx, i, this.next(s, n.id, values));
            else if (!waiting.some((t) => t.status === 'PENDING')) {
              const t = waiting[0];
              await tx.workflowTask.update({
                where: { id: t.id },
                data: {
                  status: 'PENDING',
                  dueAt: n.timeoutHours ? new Date(Date.now() + n.timeoutHours * 3600000) : null,
                },
              });
              await this.notify(tx, i, t.assigneeId, t.id, '有新的审批待办');
            }
          } else if (['REJECT', 'WITHDRAW', 'RETURN'].includes(input.action)) {
            check(input.action === 'WITHDRAW' || input.remark?.trim(), '请填写驳回或退回原因');
            if (task)
              await tx.workflowTask.update({
                where: { id: task.id },
                data: {
                  status: input.action === 'REJECT' ? 'REJECTED' : 'RETURNED',
                  remark: input.remark,
                  processedAt: new Date(),
                },
              });
            await tx.workflowTask.updateMany({
              where: { instanceId: id, status: { in: ['PENDING', 'WAITING'] } },
              data: { status: 'CANCELLED' },
            });
            if (input.action === 'RETURN') {
              const target = s.nodes.find((x) => x.id === input.returnNode);
              check(
                target && ['START', 'APPROVAL'].includes(target.type) && target.id !== n.id,
                '请选择已到达的上游节点',
              );
              const reached =
                target.type === 'START' ||
                (await tx.workflowLog.count({
                  where: { instanceId: id, nodeId: target.id, action: 'ENTER' },
                }));
              check(reached, '只能退回已到达的节点');
              await this.advance(tx, i, target.id, input.remark);
            } else {
              await tx.workflowInstance.update({
                where: { id },
                data: {
                  status: input.action === 'REJECT' ? 'REJECTED' : 'WITHDRAWN',
                  decidedBy: this.actor.userId,
                  finishedAt: new Date(),
                },
              });
              if (s.webhook)
                await tx.workflowDelivery.create({ data: { instanceId: i.id, hook: s.webhook } });
              const rejected = input.action === 'REJECT';
              await this.notify(tx, i, i.applicantId, `end:${i.version}`,
                this.resultTitle(i, rejected ? '已驳回' : '已撤回'), rejected ? input.remark : undefined);
            }
          } else {
            check(
              Array.isArray(input.userIds) && input.userIds.length > 0 && input.userIds.length <= 20,
              '请选择转办或加签人员',
            );
            const ids = await this.recipients(tx, { ...n, rule: { type: 'USER', ids: input.userIds } }, i);
            const existing = await tx.workflowTask.findMany({ where: { instanceId: id, visit: i.visit } });
            check(
              ids.every((uid) => !existing.some((t) => t.assigneeId === uid)),
              '不能重复添加当前节点处理人',
            );
            if (input.action === 'FORWARD') check(ids.length === 1, '转办只能选择一人');
            if (input.action === 'FORWARD')
              await tx.workflowTask.update({
                where: { id: task!.id },
                data: { status: 'FORWARDED', remark: input.remark, processedAt: new Date() },
              });
            for (const [j, user] of ids.entries()) {
              const state =
                input.action === 'ADD' && (n.mode === 'SEQUENTIAL' || n.rule?.type === 'SUPERVISOR')
                  ? 'WAITING'
                  : 'PENDING';
              const t = await tx.workflowTask.create({
                data: {
                  instanceId: id,
                  nodeId: n.id,
                  visit: i.visit,
                  assigneeId: user,
                  status: state,
                  position:
                    input.action === 'FORWARD'
                      ? task!.position
                      : Math.max(...existing.map((t) => t.position)) + 1 + j,
                  dueAt:
                    state === 'PENDING' && n.timeoutHours
                      ? new Date(Date.now() + n.timeoutHours * 3600000)
                      : null,
                },
              });
              if (state === 'PENDING') await this.notify(tx, i, user, t.id, '有新的审批待办');
            }
          }
        }
        if (isOffice(i.businessType) && ['REJECT','WITHDRAW'].includes(input.action)) await tx.stockDocument.updateMany({where:{workflowId:id},data:{workflowId:null}});
        if (isOffice(i.businessType) && ['REJECT','WITHDRAW'].includes(input.action)) await tx.officeRequest.update({ where: { workflowId: id }, data: { status: input.action === 'REJECT' ? 'REJECTED' : 'WITHDRAWN', version: { increment: 1 } } });
        if (i.caseRefundRecordId && ['REJECT', 'WITHDRAW'].includes(input.action))
          await refreshCaseRefundRecord(tx, i.caseRefundRecordId, this.actor.userId);
        await syncManagedReview(tx, id, { actorUserId: this.actor.userId }, input.confirmedContractAmount);
        // Log the node that was acted upon, even when advance changed currentNode.
        await this.log(
          tx,
          { ...i, currentNode: n.id },
          automatic ? 'TIMEOUT_APPROVE' : input.action,
          input.remark,
          requestKey,
          { requestHash: hash, fields: Object.keys(input.values ?? {}),
            ...(i.businessType === 'CASE_REGISTRATION' && input.action === 'APPROVE' && input.confirmedContractAmount !== undefined
              ? { confirmedContractAmount: recordedContractAmount(input.confirmedContractAmount)?.toFixed(2) ?? null }
              : {}),
          },
        );
        await tx.workflowInstance.update({ where: { id }, data: { version: { increment: 1 } } });
      },
      { timeout: 30000 },
    );
    return this.detail(id);
  }
  private async sync(tx: Tx, i: WorkflowInstance) {
    const s = snapshot(i);
    if (await finalizeOffice(tx, i)) return;
    if (!s.binding) return;
    const createdFiles: string[] = [];
    await tx.$executeRawUnsafe('SAVEPOINT workflow_writeback');
    try {
      const context = await new AuthorizationContextLoader(tx).load(i.applicantId);
      const c = new CollaborationService(this.db, context),
        b = s.binding;
      const { fields, access } = await c.tableAccess(b.tableId, tx, 2);
      check(access.automate !== false, '当前角色无自动化权限');
      const data: Values = {};
      for (const m of b.mappings) {
        const field = fields.find((f) => f.id === m.target);
        check(field, '回写字段已不存在或无权访问');
        let value = (i.content as Values)[m.field] ?? null;
        const source = s.fields.find((f) => f.key === m.field)!;
        if (value !== null) {
          if (field.type === 'CURRENCY') value = new Prisma.Decimal(String(value)).toFixed(2);
          if (field.type === 'DATETIME' && source.type === 'date') value = String(value) + 'T00:00:00+08:00';
          if (field.type === 'USER' && source.type === 'user') {
            const u = await tx.user.findUnique({ where: { id: String(value) } });
            check(u?.employeeId, '回写人员必须绑定员工档案');
            value = u.employeeId;
          }
          if (field.type === 'RELATION' && !Array.isArray(value)) value = [value];
          if (['SINGLE_SELECT', 'MULTI_SELECT'].includes(field.type)) {
            const choices =
              (field.options as { choices?: Array<{ id: string; label?: string; name?: string }> }).choices ??
              [];
            const convert = (v: unknown) =>
              choices.find((c) => c.id === v || c.label === v || c.name === v)?.id ?? v;
            value = Array.isArray(value) ? value.map(convert) : convert(value);
          }
          if (field.type === 'FILE' && source.type === 'file') {
            const copied: string[] = [];
            for (const fileId of value as string[]) {
              const f = await tx.workflowFile.findUnique({ where: { id: fileId } });
              check(f, '审批附件不存在');
              const id = randomUUID(),
                root = path.join(process.cwd(), 'var', 'storage', 'collaboration');
              await fs.mkdir(root, { recursive: true });
              const storagePath = path.join(root, id);
              await fs.writeFile(storagePath, f.bytes, { flag: 'wx' });
              createdFiles.push(storagePath);
              await tx.collabAttachment.create({
                data: {
                  id,
                  tableId: b.tableId,
                  ownerId: i.applicantId,
                  name: f.name,
                  mimeType: f.mime,
                  size: f.bytes.length,
                  storageKey: id,
                },
              });
              copied.push(id);
            }
            value = copied;
          }
        }
        data[m.target] = value;
      }
      const saved = await c.saveRecord(
        b.tableId,
        b.mode === 'UPDATE' ? i.targetRecordId! : undefined,
        {
          schemaVersion: (i.selections as Values)._schemaVersion,
          ...(b.mode === 'UPDATE' ? { version: (i.selections as Values)._targetVersion } : {}),
          values: data,
        },
        'workflow:' + i.id,
        tx,
      );
      await tx.workflowInstance.update({
        where: { id: i.id },
        data: { syncStatus: 'SYNCED', syncError: null, targetRecordId: saved.id },
      });
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT workflow_writeback');
    } catch (error) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT workflow_writeback');
      await Promise.all(createdFiles.map((file) => fs.unlink(file).catch((): void => {})));
      await tx.workflowInstance.update({
        where: { id: i.id },
        data: {
          syncStatus: 'FAILED',
          syncError: error instanceof Error ? error.message.slice(0, 400) : '回写失败',
        },
      });
    }
  }
  private async registrationPrintFiles(tableId: string, caseId: string) {
    try {
      const actor = await worksheetContext(this.db, this.actor, tableId);
      const collab = new CollaborationService(this.db, actor);
      const { fields, table } = await collab.tableAccess(tableId);
      const source = table.fields.find(isPrintContractField);
      if (!source) return { tableId, ids: [] };
      const field = fields.find(f => f.id === source.id);
      if (!field) return null;
      const options = field.options as Prisma.JsonObject;
      if (options.worksheetMasked || options.conditionalField) return null;
      const { record } = await collab.record(tableId, caseId);
      const value = (record.values as Prisma.JsonObject)[field.id];
      if (value != null && !Array.isArray(value)) return null;
      const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
      return { tableId, ids: [...new Set(ids)] };
    } catch (error) {
      if ([403, 404].includes((error as { status?: number }).status ?? 0)) return null;
      throw error;
    }
  }
  private async registrationRiskDetail(registration: { id: string; tableId: string; caseId: string; caseVersion: number; status: string },
    sourceFields: FormField[], fields: FormField[], content: Values) {
    if (!usesRiskAgency(content.agency)) return fields;
    const riskKeys = new Set<string>(registrationRiskFields.map(field => field.key));
    const withoutRisk = fields.filter(field => !riskKeys.has(field.key));
    try {
      const actor = await worksheetContext(this.db, this.actor, registration.tableId);
      const collab = new CollaborationService(this.db, actor);
      const { fields: worksheetFields, access } = await collab.tableAccess(registration.tableId);
      if (access.rowIds && !access.rowIds.includes(registration.caseId)) return withoutRisk;
      const allowed = registrationRiskFields.filter(({ intakeKey }) => worksheetFields.some(field =>
        (field.options as Prisma.JsonObject)?.businessKey === 'intake.' + intakeKey &&
        !(field.options as Prisma.JsonObject)?.worksheetMasked && recordFieldLevel(access, registration.caseId, field.id) >= 2));
      if (!allowed.length) return withoutRisk;

      const hasSnapshot = sourceFields.some(field => riskKeys.has(field.key));
      let legacyIntake: Prisma.JsonObject | undefined;
      if (!hasSnapshot) {
        await collab.record(registration.tableId, registration.caseId);
        // Older approvals only have agency type. Prefer the associated seal snapshot when it exists.
        const seal = await this.db.caseSealRequest.findFirst({
          where: { caseId: registration.caseId, registrationId: registration.id },
          select: { snapshot: true },
        });
        legacyIntake = (seal?.snapshot as { intake?: Prisma.JsonObject } | undefined)?.intake;
        if (!legacyIntake) {
          const caseVersion = registration.caseVersion + (registration.status === 'APPROVED' ? 1 : 0);
          const row = await this.db.case.findFirst({
            where: { id: registration.caseId, version: caseVersion, deletedAt: null },
            select: { intakeData: true },
          });
          legacyIntake = (row?.intakeData as Prisma.JsonObject | null) ?? undefined;
        }
      }
      const riskFields: FormField[] = [];
      for (const { key, label, type, intakeKey } of allowed) {
        if (hasSnapshot && (!fields.some(field => field.key === key) || content[key] == null)) continue;
        if (!hasSnapshot) content[key] = legacyIntake
          ? registrationRiskValue(key, legacyIntake[intakeKey]) : '历史审批未记录';
        riskFields.push({ key, label, type });
      }
      return withoutRisk.flatMap(field => field.key === 'agency' ? [field, ...riskFields] : [field]);
    } catch (error) {
      if ([403, 404].includes((error as { status?: number }).status ?? 0)) return withoutRisk;
      throw error;
    }
  }
  async detail(id: string) {
    this.require('approval.read');
    const i = await this.db.workflowInstance.findUnique({
      where: { id },
      include: {
        caseRegistration: { select: { tableId:true, caseId:true, reviewerId:true, contractRequired:true, submittedContractFiles:true, id:true, caseVersion:true, status:true } },
        tasks: { orderBy: { createdAt: 'asc' } },
        logs: { orderBy: { createdAt: 'asc' } },
        deliveries: { select: { id: true, status: true, attempts: true, error: true } },
      },
    });
    check(
      i &&
        (this.actor.permissionCodes.includes('approval.manage') ||
          i.applicantId === this.actor.userId ||
          i.tasks.some((t) => t.assigneeId === this.actor.userId) ||
          (isOffice(i.businessType) && await new OfficeService(this.db, this.actor).canRead(i.id))),
      '审批不存在或不可访问',
      404,
    );
    await guardManagedReview(this.db, this.actor, id, 'READ');
    const s = snapshot(i),
      roles = await this.roles();
    const own = i.tasks.filter((t) => t.assigneeId === this.actor.userId).at(-1);
    const n = s.nodes.find((n) => n.id === (own?.nodeId ?? s.nodes.find((n) => n.type === 'START')!.id))!;
    const manage = this.actor.permissionCodes.includes('approval.manage');
    const visible = s.fields.filter((f) => manage || fieldMode(n, f.key, roles) !== 'HIDDEN');
    // Computed fields cannot disclose a hidden input through their output.
    const keys = new Set(visible.map((f) => f.key));
    const fields = visible
      .filter((f) => !f.sourceField || keys.has(f.sourceField))
      .filter((f) => !f.formula || f.formula.fields.every((ref) => keys.has(ref.split('.')[0])));
    const content = Object.fromEntries(
      fields
        .filter((f) => matches(f.visibleWhen, i.content as Values))
        .map((f) => [f.key, (i.content as Values)[f.key] ?? null]),
    );
    const editable =
      own?.status === 'PENDING' && own.visit === i.visit
        ? fields.filter((f) => !computed(f) && fieldMode(n, f.key, roles) === 'EDIT').map((f) => f.key)
        : [];
    const { requestKey: _key, requestHash: _hash, selections: _selections,
      caseRefundRecordId: _refundRecordId, caseRefundVersion: _refundVersion, ...view } = i;
    void _key;
    void _hash;
    void _selections;
    void _refundRecordId;
    void _refundVersion;
    const registration = i.caseRegistration;
    const canFinishContract = i.status === 'APPROVED' && registration?.contractRequired &&
      registration.reviewerId === this.actor.userId && Array.isArray(registration.submittedContractFiles);
    const seal = canFinishContract
      ? await this.db.caseSealRequest.findUnique({ where: { caseId: registration.caseId }, select: { status: true } })
      : null;
    const detailFields = registration ? await this.registrationRiskDetail(registration, s.fields, fields, content) : fields;
    const allowedDetailFields = new Set(detailFields.map(field => field.key));
    const pendingContractReview = i.status === 'PENDING' && registration?.contractRequired;
    const registrationCase = pendingContractReview
      ? await this.db.case.findUnique({ where: { id: registration.caseId }, select: { intakeData: true, fee: true, contractId: true } })
      : null;
    return {
      ...view,
      confirmedContractAmount: registration?.contractRequired
        ? (i.logs.find(log => log.action === 'APPROVE')?.changes as Values | undefined)?.confirmedContractAmount ?? null : null,
      registrationAmountReview: pendingContractReview ? {
        amount: registrationCase
          ? (await caseRegistrationAmount(this.db, registrationCase))?.toFixed(2) ?? null
          : approvalContractAmount(i.content).amount?.toFixed(2) ?? null,
        canEdit: own?.status === 'PENDING' && own.visit === i.visit && registration.reviewerId === this.actor.userId,
      } : null,
      caseRegistration: i.caseRegistration ? {tableId:i.caseRegistration.tableId,caseId:i.caseRegistration.caseId} : null,
      registrationPrintFiles: i.caseRegistration
        ? await this.registrationPrintFiles(i.caseRegistration.tableId, i.caseRegistration.caseId) : null,
      contractReview: i.caseRegistration && Array.isArray(i.caseRegistration.submittedContractFiles) ? {
        files:i.caseRegistration.submittedContractFiles,
        canConfirm: Boolean(canFinishContract && (!seal || ['RECALLED', 'TEXT_RETURNED'].includes(seal.status))),
        requiresNewText: seal?.status === 'TEXT_RETURNED',
      } : null,
      registrationRecall: i.businessType === 'CASE_REGISTRATION' ? await registrationRecallInfo(this.db, this.actor, i.id) : null,
      payrollVoidStatus: i.businessType === 'PAYROLL' ? (await this.db.payrollVoidRequest.findFirst({
        where: { batch: { workflowInstanceId: i.id }, status: { in: ['PENDING', 'APPROVED'] } },
        select: { status: true },
      }))?.status : undefined,
      branchRouted:isOffice(i.businessType)&&!s.nodes.some(node=>node.id==='followup'),
      nextApproverIds: isOffice(i.businessType)
        ? routedIds(i.selections as Values, 'followup', (i.selections as Record<string, string[]>).followup ?? []) : undefined,
      businessLink:
        isOffice(i.businessType) ? '/office-operations' :
        i.businessType === 'CASE_REGISTRATION'
          ? '/cases?table=' + encodeURIComponent(String(i.caseRegistration?.tableId)) + '&record=' + encodeURIComponent(String(i.caseRegistration?.caseId))
          : i.businessType === 'SOP_REVIEW'
          ? '/sop/submissions/' + encodeURIComponent(String((i.content as Values).submissionId))
          : i.businessType === 'QUALITY_ANALYSIS'
            ? '/quality/special-analyses/' + encodeURIComponent(String((i.content as Values).analysisId))
            : undefined,
      snapshot: { ...s, fields: detailFields },
      relationSnapshots: Object.fromEntries(fields.filter(f => f.type === 'relation' && f.key in content)
        .flatMap(f => {
          const saved = ((i.selections as Values)._relationSnapshots as RelationSnapshots | undefined)?.[f.key];
          return saved && saved.recordId === content[f.key] ? [[f.key, saved]] : [];
        })),
      content: Object.fromEntries(Object.entries(content).filter(([key]) => allowedDetailFields.has(key))),
      editable,
      caseRefundReview: Boolean(i.caseRefundRecordId),
      caseRefundChanges: i.applicantId === this.actor.userId && i.status === 'PENDING'
        ? (i.selections as Values)._caseRefundChanges : undefined,
      correctionOf: (i.selections as Values)._corrects ?? null,
      canCorrect:
        i.applicantId === this.actor.userId &&
        i.status === 'APPROVED' &&
        (!i.caseRefundRecordId || Boolean(await this.db.refundRequest.count({ where: {
          sourceRecordId: i.caseRefundRecordId, status: { in: ['PENDING', 'REJECTED'] }, paidAt: null, executedAt: null, actualAmount: null,
          sourceRecord: { version: i.caseRefundVersion ?? undefined, archived: false },
        } }))) &&
        s.settings?.allowCorrection !== false &&
        (!s.binding || i.syncStatus === 'SYNCED') &&
        !(await this.db.workflowInstance.count({
          where: {
            selections: { path: ['_corrects'], equals: i.id },
            status: { in: ['PENDING', 'APPROVED'] },
          },
        })),
      logs: i.logs.map(({ changes: _changes, requestKey: _request, ...log }) => {
        void _changes;
        void _request;
        return log;
      }),
    };
  }
  async list(role: string, page = 1, keyword = '') {
    this.require(role === 'ALL' ? 'approval.manage' : 'approval.read');
    check(['APPLIED', 'TODO', 'DONE', 'CC', 'ALL'].includes(role), '任务分类无效');
    const where: Prisma.WorkflowInstanceWhereInput = {
      AND: [await managedScope(this.db, this.actor)],
      ...(keyword ? { title: { contains: keyword.slice(0, 100) } } : {}),
      ...(role === 'APPLIED'
        ? { applicantId: this.actor.userId }
        : role === 'ALL'
          ? {}
          : {
              tasks: {
                some: {
                  assigneeId: this.actor.userId,
                  status:
                    role === 'TODO'
                      ? 'PENDING'
                      : role === 'CC'
                        ? 'CC'
                        : { in: ['APPROVED', 'AUTO_APPROVED', 'REJECTED', 'RETURNED', 'FORWARDED'] },
                },
              },
            }),
    };
    const [rows, total] = await Promise.all([
      this.db.workflowInstance.findMany({
        where,
        select: {
          id: true,
          title: true,
          status: true,
          currentNode: true,
          definitionVersion: true,
          applicantId: true,
          syncStatus: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
        skip: (Math.max(1, page) - 1) * 10,
      }),
      this.db.workflowInstance.count({ where }),
    ]);
    return { rows, total };
  }
  async stats() {
    this.require('approval.manage');
    const scope = await managedScope(this.db, this.actor);
    const ids = (await this.db.workflowInstance.findMany({ where: scope, select: { id: true } })).map(
      (i) => i.id,
    );
    const counts = await this.db.workflowInstance.groupBy({ where: scope, by: ['status'], _count: true });
    const nodes = await this.db.$queryRaw<
      Array<{ nodeName: string; count: bigint; hours: number }>
    >`SELECT i.snapshot->'nodes'->(SELECT ordinality::int-1 FROM jsonb_array_elements(i.snapshot->'nodes') WITH ORDINALITY n WHERE n.value->>'id'=t."nodeId" LIMIT 1)->>'name' AS "nodeName", count(*) AS count, AVG(EXTRACT(EPOCH FROM (t."processedAt"-t."createdAt"))/3600)::float8 AS hours FROM workflow_task t JOIN workflow_instance i ON i.id=t."instanceId" WHERE t."processedAt" IS NOT NULL AND i.id = ANY(${ids}::text[]) GROUP BY 1`;
    return {
      counts,
      nodes: nodes.map((n) => ({ ...n, count: Number(n.count) })),
      overdue: await this.db.workflowTask.count({
        where: { status: 'PENDING', dueAt: { lt: new Date() }, instance: scope },
      }),
      syncFailures: await this.db.workflowInstance.count({ where: { AND: [scope], syncStatus: 'FAILED' } }),
    };
  }
  async upload(name: string, bytes: Buffer) {
    check(
      this.actor.permissionCodes.includes('approval.apply') ||
        this.actor.permissionCodes.includes('approval.process'),
      '没有上传审批材料的权限',
      403,
    );
    const mime = validateApprovalFile(name, bytes);
    return this.db.workflowFile.create({
      data: { ownerId: this.actor.userId, name: str(name, 200), mime, bytes },
      select: { id: true, name: true },
    });
  }
  async download(fileId: string, instanceId?: string) {
    this.require('approval.read');
    const f = await this.db.workflowFile.findUnique({ where: { id: fileId } });
    check(f, '附件不存在', 404);
    if (f.ownerId !== this.actor.userId) {
      check(instanceId, '附件不可访问', 403);
      const i = await this.detail(instanceId);
      check(
        (isOffice(i.businessType ?? '') && await this.db.officeExecution.findFirst({where:{request:{workflowId:i.id},payload:{path:['proofIds'],array_contains:[fileId]}}})) || (i.snapshot as WorkflowSchema).fields.some(
          (field) =>
            field.type === 'file' &&
            Array.isArray(i.content[field.key]) &&
            (i.content[field.key] as string[]).includes(fileId),
        ),
        '附件不可访问',
        403,
      );
    }
    return f;
  }
}
export function hookConfiguration(): Record<string, { url: string; secret: string }> {
  try {
    const raw = JSON.parse(process.env.WORKFLOW_WEBHOOKS ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw).filter(([name, value]) => {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !value || typeof value !== 'object') return false;
        const hook = value as { url?: unknown; secret?: unknown };
        if (typeof hook.url !== 'string' || typeof hook.secret !== 'string' || hook.secret.length < 32)
          return false;
        try {
          const url = new URL(hook.url);
          return url.protocol === 'https:' && !url.username && !url.password;
        } catch {
          return false;
        }
      }),
    ) as Record<string, { url: string; secret: string }>;
  } catch {
    return {};
  }
}
