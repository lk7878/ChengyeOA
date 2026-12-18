import { officeItems } from '../collaboration/inventory-worksheets';
import { Prisma } from '@prisma/client';
import { check, FormField, Values, WorkflowSchema } from '../../domain/workflow/schema';
export const officeKinds = ['OFFICE_SUPPLIES', 'REIMBURSEMENT'] as const;
export type OfficeKind = typeof officeKinds[number];
export const isOffice = (kind: string) => (officeKinds as readonly string[]).includes(kind);
export const officeNames = { OFFICE_SUPPLIES: '物品申领', REIMBURSEMENT: '日常报销' };
export const expenseCategories = ['办公费', '交通费', '差旅费', '招待费', '其他费用'];
export function officeFields(kind: OfficeKind): FormField[] {
  const common: FormField[] = [{ key: 'reason', label: '用途 / 事由', type: 'textarea', required: true }];
  return kind === 'OFFICE_SUPPLIES' ? [...common, { key: 'lines', label: '申领明细', type: 'detail', required: true, children: [
    { key: 'itemCategory', label: '物品类别', type: 'text' },
    { key: 'itemCode', label: '物品编码', type: 'text' },
    { key: 'item', label: '物品名称', type: 'text', required: true },
    { key: 'spec', label: '规格', type: 'text', required: true },
    { key: 'unit', label: '单位', type: 'text', required: true },
    { key: 'quantity', label: '申请数量', type: 'number', required: true },
  ] }] : [...common,
    { key: 'receiptLines', label: '关联采购入库单', type: 'detail', children: [
      { key: 'summary', label: '物品及规格', type: 'text' },
      { key: 'amount', label: '入库金额（元）', type: 'number' },
      { key: 'number', label: '入库单号', type: 'text' },
    ] },
    { key: 'date', label: '费用发生日期', type: 'date', required: true },
    { key: 'category', label: '费用类别', type: 'select', options: expenseCategories, required: true },
    { key: 'amount', label: '申请金额（元）', type: 'number', required: true },
    { key: 'payee', label: '收款人', type: 'text', required: true },
    { key: 'bank', label: '收款银行', type: 'text', required: true },
    { key: 'account', label: '收款账号', type: 'text', required: true },
    { key: 'vouchers', label: '报销凭证', type: 'file', required: true },
    { key: 'caseId', label: '关联案件（可选）', type: 'text', businessLookup: 'case' },
    { key: 'approvedAmount', label: '核准金额（元，由行政首审填写）', type: 'number' },
  ];
}
export function officeSchema(kind: OfficeKind, reviewerId: string): WorkflowSchema {
  const fields = officeFields(kind);
  const read = Object.fromEntries(fields.map(f => [f.key, 'READ' as const]));
  return {
    settings: { allowWithdraw: true, allowCorrection: false, audience: { mode: 'NONE' } }, fields,
    nodes: [
      { id: 'start', name: '申请人修改', type: 'START', x: 0, y: 0, fields: { ...Object.fromEntries(fields.map(f => [f.key, 'EDIT' as const])), ...(kind === 'REIMBURSEMENT' ? { approvedAmount: 'READ' as const, receiptLines: 'READ' as const } : {}) } },
      { id: 'review', name: '行政主管审核', type: 'APPROVAL', x: 0, y: 100, fields: { ...read, ...(kind === 'REIMBURSEMENT' ? { approvedAmount: 'EDIT' as const } : {}) }, rule: { type: 'USER', ids: [reviewerId] }, mode: 'ALL', skipRepeated: false, actions: { forward: false, add: false, return: true }, timeoutHours: 72, timeoutAction: 'REMIND' },
      { id: 'followup', name: '后续会签（全部通过）', type: 'APPROVAL', x: 0, y: 200, fields: read, rule: { type: 'SELECT' }, mode: 'ALL', skipRepeated: false, actions: { forward: false, add: false, return: true }, timeoutHours: 72, timeoutAction: 'REMIND' },
      { id: 'end', name: '生成待办理台账', type: 'END', x: 0, y: 300 },
    ], edges: [ { id: 's-r', from: 'start', to: 'review' }, { id: 'r-f', from: 'review', to: 'followup' }, { id: 'f-e', from: 'followup', to: 'end' } ],
  };
}
export function decimal(value: unknown, scale = 2): Prisma.Decimal {
  check((typeof value === 'string' || typeof value === 'number') && /^\d+(\.\d+)?$/.test(String(value)), '请输入有效的非负数');
  const n = new Prisma.Decimal(String(value));
  check(n.isFinite() && n.decimalPlaces() <= scale && n.lte('999999999999.99'), `数字最多保留${scale}位小数且不能过大`);
  return n;
}
export function validateOfficeContent(kind: OfficeKind, content: Values, approved = false) {
  if (kind === 'OFFICE_SUPPLIES') {
    const lines = content.lines as Values[];
    check(Array.isArray(lines) && lines.length > 0 && lines.length <= 50, '请填写1至50项申领明细');
    for (const line of lines) {
      check(!!line.itemCode || officeItems.includes(String(line.item)), '请选择台账中的物品');
      check(['item','spec','unit'].every(k => typeof line[k] === 'string' && String(line[k]).trim().length > 0 && String(line[k]).length <= 100), '物品、规格、单位不能为空或过长');
      check(decimal(line.quantity, 3).gt(0), '申领数量须大于零');
    }
  } else {
    check(typeof content.date === 'string' && Number.isFinite(new Date(content.date).getTime()) && new Date(content.date).getTime() <= Date.now()+86400000, '费用发生日期无效');
    check(expenseCategories.includes(String(content.category)), '费用类别无效');
    check(decimal(content.amount).gt(0), '报销金额须大于零');
    check(Array.isArray(content.vouchers) && content.vouchers.length > 0, '请上传报销凭证');
    if (approved) check(decimal(content.approvedAmount).lte(decimal(content.amount)), '核准金额不能大于申请金额');
  }
}
