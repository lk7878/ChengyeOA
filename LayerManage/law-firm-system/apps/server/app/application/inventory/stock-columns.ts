import { Prisma } from '@prisma/client';
import { appendCollaborationChange } from '../collaboration/collaboration-change';
import { check } from '../../domain/workflow/schema';

const labels = [
  ['期初库存','期初库存','期初建账审核数量'],
  ['入库数量', '采购入库', '累计采购入库数量'],
  ['出库数量', '实际领用', '累计实际领用数量'],
  ['盘盈', '盘盈', '已审核盘点的增加数量'],
  ['盘亏', '盘亏', '已审核盘点的减少数量'],
  ['库存数量', '库存数量', '期初库存 + 采购入库 - 实际领用 + 盘盈 - 盘亏'],
] as const;

// Called under the inventory base lock. Keep existing field IDs, view choices and ACLs.
export async function ensureStockColumns(tx: Prisma.TransactionClient, baseId: string, actorId: string | null) {
  const tables = await tx.collabTable.findMany({where: {baseId, inventoryKind:'OFFICE_STOCK', archived:false, inventoryManaged:true},
    include:{fields:{where:{archived:false}, orderBy:{position:'asc'}}, views:true}});
  check(tables.length === 1, '请核对统一库存表');
  const table = tables[0];
  const fields = table.fields;
  const fieldFor = (key:string) => fields.find(f => (f.options as {inventoryKey?:string})?.inventoryKey === key);
  const before = fields.map(f=>({id:f.id,name:f.name,position:f.position,options:f.options}));
  const balance = fieldFor('库存数量');
  check(balance, '库存表缺少库存数量');
  const added: string[] = [];
  let changed = false;
  for (const [inventoryKey, name, formula] of labels) {
    const current = fieldFor(inventoryKey);
    const helpText = inventoryKey === '库存数量' ? formula : formula + '，按物品编码汇总';
    const options = {...(current?.options as Prisma.JsonObject), inventoryKey, formula, helpText};
    if (!current) {
      check(inventoryKey === '期初库存' || inventoryKey === '盘盈' || inventoryKey === '盘亏', '库存表缺少入库或出库字段');
      const field = await tx.collabField.create({data:{tableId:table.id,name,type:'FORMULA',position:balance.position,options}});
      fields.splice(fields.indexOf(balance),0,field);
      added.push(field.id);
      changed = true;
    } else {
      check(current.type === 'FORMULA', '库存字段类型异常');
      const title = current.name === inventoryKey ? name : current.name;
      const prior = current.options as Prisma.JsonObject;
      if (current.name !== title || prior.formula !== formula || prior.helpText !== helpText) {
        await tx.collabField.update({where:{id:current.id},data:{name:title, options}});
        changed = true;
      }
    }
  }
  if (!changed) return false;
  if (added.length) {
    for (const [position, field] of fields.entries()) {
      if (field.position !== position) await tx.collabField.update({where:{id:field.id},data:{position}});
    }
    for (const view of table.views) {
      const config = view.config as Prisma.JsonObject;
      if (!Array.isArray(config?.visibleFieldIds) || !config.visibleFieldIds.includes(balance.id)) continue;
      const visibleFieldIds = [...config.visibleFieldIds];
      visibleFieldIds.splice(visibleFieldIds.indexOf(balance.id),0,...added);
      await tx.collabView.update({where:{id:view.id,version:view.version},data:{config:{...config,visibleFieldIds},version:{increment:1}}});
    }
  }
  await tx.collabTable.update({where:{id:table.id,schemaVersion:table.schemaVersion},data:{schemaVersion:{increment:1}}});
  await tx.operationLog.create({data:{userId:actorId,action:'STOCK_COLUMNS_UPGRADE',targetType:'COLLAB_TABLE',
    targetId:table.id,oldValues:JSON.stringify(before),newValues:JSON.stringify({added,labels})}});
  await appendCollaborationChange(tx,actorId,baseId,'schema.updated',table.id);
  return true;
}
