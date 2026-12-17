import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { StockService } from './stock-service';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetStatistics } from './worksheet-statistics';

type Group = {
  id: string; baseId: string; itemId: string; itemName: string; code: string; specification: string; kind: string; unit: string;
  people: Map<string, string>; departments: Set<string>; quantity: Prisma.Decimal; count: number;
};

export async function stockStatistics(db: PrismaClient, actor: AuthorizationContext, q: Record<string,string>,
  skip = 0, take = 20, exporting = false) {
  const ids: string[] = [];
  const dashboardOnly = q.view === 'dashboard';
  const keyword = q.keyword?.trim().toLowerCase() || '';
  const service = new CollaborationService(db, actor);
  // The unified ledger contains office stock. Customized supplies come from the
  // separate registration sheets, with their own row, field and analytics permissions.
  if (q.kind !== 'CUSTOMIZED') for (const base of await new StockService(db, actor).bases()) {
    const tables = await db.collabTable.findMany({ where: {
      baseId: base.id, inventoryKind: { in: ['OFFICE_INBOUND','OFFICE_OUTBOUND'] }, archived: false,
    } });
    let allowed = true;
    for (const t of tables) {
      const { access } = await service.tableAccess(t.id);
      if (access.analytics === false || (exporting && access.copy === false)) allowed = false;
    }
    if (allowed) ids.push(base.id);
  }
  const items = await db.inventoryItem.findMany({ where: {
    baseId: { in: ids }, kind: 'OFFICE', id: q.itemId || undefined, status: q.status || undefined,
  } });
  const byItem = new Map(items.map(i => [i.id, i]));
  const from = q.from ? new Date(q.from + 'T00:00:00+08:00') : undefined;
  const to = q.to ? new Date(new Date(q.to + 'T00:00:00+08:00').getTime() + 86400000) : undefined;
  const movements = await db.inventoryMovement.findMany({
    where: { itemId: { in: [...byItem.keys()] }, occurredAt: { gte: from, lt: to },
      employeeId: q.employeeId || undefined, organizationId: q.organizationId || undefined,
      action: q.action || undefined },
    select: { id:true, itemId:true, itemName:true, itemSpecification:true, employeeId:true, employeeName:true,
      organizationId:true, organizationPath:true, action:true, quantity:true },
    orderBy: [{occurredAt:'desc'},{id:'asc'}],
  });
  // Resolve only IDs occurring on accessible movements. Keep the original hierarchy
  // even if the employee has since changed department.
  const orgIds = new Set<string>();
  for (const m of movements) {
    if (m.organizationId) orgIds.add(m.organizationId);
    for (const id of (m.organizationPath || '').split('/').filter(Boolean)) orgIds.add(id);
  }
  const orgs = await db.organization.findMany({ where: { id: { in: [...orgIds] } },
    select: { id: true, name: true, type: true, isHeadquarters: true } });
  const names = new Map(orgs.map(o => [o.id, o]));
  const groups = new Map<string, Group>();
  const selected = new Set<string>();
  const matches = (...parts: (string | null)[]) => !keyword || parts.some(v => v?.toLowerCase().includes(keyword));
  const matchingItems = new Set(items.filter(i => matches(i.code, i.name, i.specification, i.category)).map(i => i.id));
  if (!from && !to && !q.employeeId && !q.organizationId && !q.action)
    for (const id of matchingItems) selected.add(id);
  let inboundCount = 0, outboundCount = 0;
  const dimension = dashboardOnly ? 'item' : q.groupBy;
  for (const m of movements) {
    const item = byItem.get(m.itemId)!;
    const path = (m.organizationPath || '').split('/').filter(Boolean);
    if (m.organizationId && !path.includes(m.organizationId)) path.push(m.organizationId);
    const org = path.map(id => names.get(id)).filter(o => !!o);
    const office = org.findIndex(o => o.type === 'BRANCH');
    const label = org.slice(Math.max(office, 0)).map(o => o.isHeadquarters ? '总所' : o.name).join(' / ') || '未登记部门';
    if (!matchingItems.has(item.id) && !matches(m.itemName, m.itemSpecification, m.employeeName, label,
        label.replaceAll(' / ', '/'), org.map(o => o.name).join(' / '))) continue;
    selected.add(item.id);
    if (m.action === 'INBOUND') inboundCount++;
    if (m.action !== 'OUTBOUND') continue;
    outboundCount++;
    // A historical name alone is not enough to identify a person.
    const group = dimension === 'employee' ? m.employeeId || m.id
      : dimension === 'organization' ? m.organizationId || m.organizationPath : null;
    const id = JSON.stringify([item.id, group]);
    const row = groups.get(id) ?? {
      id, baseId: item.baseId!, itemId: item.id, itemName: item.name, code: item.code, specification: item.specification || '',
      kind: item.kind, unit: item.unit, people: new Map<string, string>(),
      departments: new Set<string>(), quantity: new Prisma.Decimal(0), count: 0,
    };
    // Keep the most recent name per employee. Different employees may have the same name.
    const personId = m.employeeId || m.id;
    if (!row.people.has(personId)) row.people.set(personId, m.employeeName || '未登记领用人');
    row.departments.add(label);
    row.quantity = row.quantity.sub(m.quantity);
    row.count++;
    groups.set(id, row);
  }
  const list = [...groups.values()].sort((a,b) => b.count - a.count || a.id.localeCompare(b.id))
    .map(({people, departments, ...row}) => {
      const names = new Map<string, number>();
      for (const name of people.values()) names.set(name, (names.get(name) || 0) + 1);
      const employeeName = [...names].map(([name, n]) => n === 1 ? name :
        name === '未登记领用人' ? name + '（' + n + '笔）' : name + '（' + n + '人同名）').join('、');
      return { ...row, employeeName, organizationPath: [...departments].join('、'), quantity: row.quantity.toString() };
    });
  const custom = dashboardOnly && q.kind !== 'OFFICE' && !q.itemId && !q.employeeId && !q.organizationId
    ? await worksheetStatistics(db, actor, { kind: 'CUSTOMIZED', groupBy: 'item', from: q.from, to: q.to,
        keyword, skip: 0, take: 10000, exporting })
    : { total: 0, list: [] };
  const top = [...list, ...custom.list].sort((a,b) => Number(b.count) - Number(a.count) || String(a.id).localeCompare(String(b.id)));
  return { total: list.length, list: list.slice(skip, skip + take), dashboard: {
    itemCount: selected.size + custom.total,
    lowStockCount: items.filter(i => selected.has(i.id) && i.status === 'ENABLED' && i.stock.lte(i.minimumStock)).length,
    inboundCount, outboundCount: outboundCount + custom.list.reduce((sum,r) => sum + Number(r.count), 0),
    top: top.slice(0, 10),
  } };
}
