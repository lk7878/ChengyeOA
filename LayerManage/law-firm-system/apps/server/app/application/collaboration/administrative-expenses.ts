import { CollabField, CollabTable, Prisma } from '@prisma/client';
import { object } from './collaboration-policy';

export const expenseKind = 'ADMIN_EXPENSES';
export const expenseName = '行政费用支出表';
export const expenseSettlementFields = () => [
  ['报销已付金额', '实际登记付款的累计金额；手工费用记录留空。'],
  ['报销待付金额', '核准金额减去已付金额；手工费用记录留空。'],
  ['报销付款状态', '由申领与报销的付款登记自动更新。'],
].map(([name, helpText], index) => ({ name, type: index < 2 ? 'FORMULA' : 'SINGLE_SELECT', position: 12 + index, required: false,
  options: { inventoryKey: name, officeSettlement: true, helpText, ...(index < 2 ? { numberFormat: 'CNY' } : { choices: ['无需付款','待付款','部分付款','已付清'].map(name=>({id:name,name})) }) } }));
export function expenseFields() {
  const fields = [
    ['序号', 'AUTONUMBER'], ['采购日期', 'DATETIME'], ['申请人', 'TEXT'],
    ['支付方式', 'SINGLE_SELECT'], ['费用类型', 'SINGLE_SELECT'], ['产品名称', 'TEXT'],
    ['单位', 'TEXT'], ['数量', 'NUMBER'], ['单价', 'CURRENCY'], ['费用金额', 'FORMULA'],
    ['发票是否收到', 'SINGLE_SELECT'], ['备注', 'LONG_TEXT'],
  ].map(([name, type], position) => ({
    name, type, position, required: ['采购日期', '申请人', '产品名称'].includes(name),
    options: {
      inventoryKey: name,
      ...(position === 0 ? { primary: true } : {}),
      ...(name === '采购日期' ? { dateOnly: true } : {}),
      ...(['单价', '费用金额'].includes(name) ? { numberFormat: 'CNY' } : {}),
      ...(name === '费用金额' ? { formula: '[数量] * [单价]', helpText: '数量乘以单价，按人民币保留两位小数；任一项未填写时显示为空，保存后自动重算。' } : {}),
      ...(['支付方式', '费用类型', '发票是否收到'].includes(name) ? {
        choices: (name === '支付方式' ? ['微信', '支付宝', '银行转账', '现金', '企业信用卡', '其他']
          : name === '费用类型' ? ['办公费', '差旅费', '招待费', '水电物业费', '快递费', '其他'] : ['是', '否']).map(name => ({ id: name, name })),
      } : {}),
    } as Prisma.InputJsonObject,
  }));
  return [...fields, ...expenseSettlementFields()];
}

/** Add only domain-owned columns, preserving existing names, values and custom fields. */
export async function ensureExpenseSettlementFields(tx: Prisma.TransactionClient, tableId: string) {
  await tx.$queryRaw`SELECT id FROM collab_table WHERE id=${tableId} FOR UPDATE`;
  const fields = await tx.collabField.findMany({ where: { tableId, archived: false } });
  let position = Math.max(-1, ...fields.map(f => f.position));
  let changed = false;
  const addedIds: string[] = [];
  for (const field of expenseSettlementFields()) {
    if (fields.some(f => object(f.options).inventoryKey === field.name)) continue;
    const created = await tx.collabField.create({ data: { ...field, tableId, position: ++position } });
    addedIds.push(created.id);
    changed = true;
  }
  if (changed) {
    for (const view of await tx.collabView.findMany({ where: { tableId, shared: true } })) {
      const config = object(view.config);
      if (Array.isArray(config.visibleFields)) await tx.collabView.update({ where: { id: view.id }, data: {
        config: { ...config, visibleFields: [...config.visibleFields, ...addedIds] } as Prisma.InputJsonObject,
        version: { increment: 1 },
      } });
    }
    const table = await tx.collabTable.update({ where: { id: tableId }, data: { schemaVersion: { increment: 1 } } });
    await tx.collabEvent.create({ data: { baseId: table.baseId, kind: 'schema.changed' } });
  }
  return changed;
}

/** Compute from the same row snapshot used by sorting/filtering, never from a client-supplied total. */
export function expenseProjection(table: CollabTable, fields: CollabField[]) {
  const byName = (name: string) => fields.find(f => object(f.options).inventoryKey === name);
  const total = byName('费用金额'), quantity = byName('数量'), price = byName('单价');
  // A hidden operand must not be exposed indirectly through the computed amount.
  const amount = quantity && price
    ? Prisma.sql`round((r.values ->> ${quantity.id})::numeric * (r.values ->> ${price.id})::numeric, 2)::text`
    : Prisma.sql`NULL::text`;
  const settlement: Prisma.Sql[] = [];
  for (const [key, expression] of [
    ['报销已付金额', Prisma.sql`o."paidAmount"::text`],
    ['报销待付金额', Prisma.sql`(o."approvedAmount" - o."paidAmount")::text`],
    ['报销付款状态', Prisma.sql`CASE WHEN o.id IS NULL THEN NULL WHEN o."approvedAmount"=0 THEN '无需付款' WHEN o."paidAmount"=o."approvedAmount" THEN '已付清' WHEN o."paidAmount">0 THEN '部分付款' ELSE '待付款' END`],
  ] as const) {
    const field = byName(key);
    if (field) settlement.push(Prisma.sql`jsonb_build_object(${field.id}::text, ${expression})`);
  }
  return Prisma.sql`SELECT r.id, r."officeRequestId", r."tableId", r."createdBy", r."updatedBy", r."ownerId", r.version,
    r.archived, r."createdAt", r."updatedAt", ${total
      ? Prisma.sql`r.values || jsonb_build_object(${total.id}::text, ${amount})`
      : Prisma.sql`r.values`} ${settlement.length ? Prisma.sql`|| ${Prisma.join(settlement, ' || ')}` : Prisma.empty}
    AS values FROM collab_record r LEFT JOIN office_request o ON o.id=r."officeRequestId" AND o.kind='REIMBURSEMENT' WHERE r."tableId"=${table.id}`;
}
