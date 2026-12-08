import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ensureExpenseSettlementFields } from '../../app/application/collaboration/administrative-expenses';
import { appendCollaborationChange } from '../../app/application/collaboration/collaboration-change';
import { MenuNode, NavigationMenuService } from '../../app/application/collaboration/navigation-menu';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';

export async function upgradeOfficeCostMenu(db: PrismaClient, actorId: string, apply = false) {
  const menu = new NavigationMenuService(db, await new AuthorizationContextLoader(db).load(actorId));
  const current = await menu.read();
  const nodes = (current.nodes ?? []) as MenuNode[];
  const changed = nodes.some(n => n.target === '/costs' && n.label === '税务申报管理');
  if (apply && changed) await menu.save({ version: current.version, nodes: nodes.map(n =>
    n.target === '/costs' && n.label === '税务申报管理' ? { ...n, label: '成本管理' } : n) });
  return { changed, previousVersion: current.version };
}

// Additive upgrade: no business amounts, ACLs, custom names or historical records are rewritten.
export async function upgradeOfficeLedgers(db: PrismaClient, actorId: string, apply = false) {
  const tables = await db.collabTable.findMany({ where: { archived: false, OR: [
    { inventoryKind: 'ADMIN_EXPENSES' }, { source: 'COSTS', name: '费用报销' },
  ] }, include: { fields: { where: { archived: false } } } });
  const report = [];
  for (const table of tables) {
    const rename = table.source === 'COSTS' && table.name === '费用报销';
    const missing = table.inventoryKind === 'ADMIN_EXPENSES' && ['报销已付金额','报销待付金额','报销付款状态'].some(key =>
      !table.fields.some(f => (f.options as {inventoryKey?:string}).inventoryKey === key));
    report.push({ id: table.id, baseId: table.baseId, name: table.name, nextName: rename ? '财务成本台账' : table.name, addSettlementFields: missing });
    if (!apply || (!rename && !missing)) continue;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM collab_table WHERE id=${table.id} FOR UPDATE`;
      const current = await tx.collabTable.findUniqueOrThrow({ where: { id: table.id } });
      if (current.schemaVersion !== table.schemaVersion || current.name !== table.name || current.archived)
        throw new Error('台账已变化，请重新核对后升级');
      if (missing) await ensureExpenseSettlementFields(tx, table.id);
      if (rename) await tx.collabTable.update({ where: { id: table.id }, data: { name: '财务成本台账', schemaVersion: { increment: 1 } } });
      await appendCollaborationChange(tx, actorId, table.baseId, 'OFFICE_LEDGER_UPGRADE', table.id);
    });
  }
  return report;
}

if (require.main === module) {
  const db = new PrismaClient();
  db.user.findUniqueOrThrow({ where: { username: 'admin' }, select: { id: true } })
    .then(async u => ({ tables: await upgradeOfficeLedgers(db, u.id, process.argv.includes('--apply')),
      menu: await upgradeOfficeCostMenu(db, u.id, process.argv.includes('--apply')) }))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(e => { console.error(e.message); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
