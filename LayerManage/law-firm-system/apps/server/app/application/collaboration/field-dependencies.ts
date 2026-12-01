import { CollabField, Prisma } from '@prisma/client';
import { object } from './collaboration-policy';
type Tx = Prisma.TransactionClient;
const references = (value: unknown, id: string) => JSON.stringify(value ?? {}).includes(id);

export async function fieldDependencies(tx: Tx, tableId: string, field: CollabField) {
    const dependencies: string[] = [];
    const views = await tx.collabView.findMany({ where: { tableId } });
    for (const view of views) {
      const { visibleFields: _visible, widths: _widths, ...logic } = object(view.config);
      void _visible; void _widths;
      if (references(logic, field.id)) dependencies.push('视图「' + view.name + '」的筛选、排序、分组或日历设置');
    }
    // Also inspect inactive rules/fields: restoring them must not create dangling references.
    const rules = await tx.collabRule.findMany({ where: { tableId } });
    for (const rule of rules) if (references([rule.condition, rule.action], field.id)) dependencies.push('自动化规则「' + rule.name + '」');
    const fields = await tx.collabField.findMany({ where: { id: { not: field.id } }, include: { table: { select: { name: true } } } });
    for (const f of fields) {
      const formula = String(object(f.options).formula || '');
      if (references(f.options, field.id) || formula && formula.includes(field.name)) dependencies.push(f.tableId === tableId ? '字段「' + f.name + '」的公式或关联' : '其他数据表存在公式或关联，请联系相关表管理员处理');
    }
    // Policies, approval forms and dashboards may hold field identifiers in JSON.
    const checks = [
      ['worksheet_role_policy', 'rules', '工作表角色字段授权'], ['worksheet_role_policy', 'invitations', '工作表成员字段授权'],
      ['collab_table', 'accessPolicy', '表格字段授权'], ['collab_base', 'accessPolicy', '应用字段授权'],
      ['drive_node', 'accessPolicy', '目录字段授权'], ['approval_definition', 'formSchema', '审批表单'],
      ['approval_definition', 'nodeSchema', '审批节点'], ['approval_instance', 'content', '审批记录'],
      ['analytics_dashboard', 'widgets', '数据分析图表'],
      ['workflow_definition', 'draft', '审批流程草稿'], ['workflow_definition', 'published', '已发布审批流程'],
      ['workflow_instance', 'snapshot', '历史审批流程引用'],
    ];
    for (const [table, column, label] of checks) {
      // SQL identifiers are a fixed allowlist, never user input.
      const found = await tx.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM ${Prisma.raw('"' + table + '"')} WHERE strpos(${Prisma.raw('"' + column + '"')}::text, ${field.id}) > 0`);
      if (Number(found[0].n)) dependencies.push(label + '（' + found[0].n + ' 项）');
    }
    const members = await tx.collabMember.count({ where: { OR: [{ hiddenFields: { has: field.id } }, { readonlyFields: { has: field.id } }] } });
    if (members) dependencies.push('工作区成员字段授权');
    return dependencies;
}

/** File columns contain attachment IDs. Check values owned by this field, including recoverable history. */
export async function hasFieldAttachmentReferences(tx: Tx, tableId: string, field: CollabField): Promise<boolean> {
  if (field.type !== 'FILE') return false;
  const fieldId = field.id;
  const [result] = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM (
        SELECT ${JSON.stringify(field.defaultValue)}::jsonb AS value
        UNION ALL
        SELECT values -> ${fieldId} FROM collab_record WHERE "tableId" = ${tableId}
        UNION ALL
        SELECT values -> ${fieldId} FROM collab_extension WHERE "tableId" = ${tableId}
        UNION ALL
        SELECT r.changes -> ${fieldId} FROM collab_revision r
          JOIN collab_record rec ON rec.id = r."recordId" WHERE rec."tableId" = ${tableId}
        UNION ALL
        SELECT changes -> ${fieldId} FROM collab_extension_revision WHERE "tableId" = ${tableId}
        UNION ALL
        SELECT saved.value FROM collab_record_operation o
          CROSS JOIN LATERAL (VALUES
            (o.before -> ${fieldId}), (o.after -> ${fieldId}),
            (o.before -> 'values' -> ${fieldId}), (o.after -> 'values' -> ${fieldId})
          ) AS saved(value)
          WHERE o."tableId" = ${tableId}
      ) AS cells
      CROSS JOIN LATERAL (VALUES (cells.value), (cells.value -> 'before'), (cells.value -> 'after')) AS versions(value)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(versions.value) = 'array' THEN versions.value ELSE '[]'::jsonb END
      ) AS ref(id)
      WHERE jsonb_typeof(ref.id) = 'string' AND ref.id <> '""'::jsonb
    ) AS found
  `);
  return result.found;
}
