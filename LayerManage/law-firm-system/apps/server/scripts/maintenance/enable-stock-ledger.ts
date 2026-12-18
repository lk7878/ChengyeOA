import { upgradeSupplyTables } from '../../app/application/inventory/unified-worksheets';
import { ensureStockColumns } from '../../app/application/inventory/stock-columns';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { stockKinds, stockRow, lockStock } from '../../app/application/inventory/stock-service';
import { check, Values } from '../../app/domain/workflow/schema';
const obj=(v:unknown)=>(v??{}) as Values;
/** Add canonical identities and preserve every historical record, value and ACL. */
export async function enableStockLedger(db:PrismaClient,baseId:string,actorId:string) {
  return db.$transaction(tx=>enableStockLedgerTx(tx,baseId,actorId),{timeout:120000});
}
export async function enableStockLedgerTx(tx:Prisma.TransactionClient,baseId:string,actorId:string) {
    const base=await lockStock(tx,baseId);
    if(base.inventoryManaged){
      await ensureStockColumns(tx,baseId,actorId);
      await upgradeSupplyTables(tx,baseId,actorId);
      return {baseId,alreadyEnabled:true};
    }
    const tables=await tx.collabTable.findMany({where:{baseId,archived:false,inventoryKind:{in:[...stockKinds,'OFFICE_SUMMARY']}},include:{fields:{where:{archived:false}}}});
    for(const kind of [...stockKinds,'OFFICE_SUMMARY'])check(tables.filter(t=>t.inventoryKind===kind).length===1,'启用前须包含完整且唯一的入库、出库、领用、库存和盘存表');
    for(const t of tables) {
      for(const name of ['物品编码',...(['OFFICE_STOCK','OFFICE_SUMMARY'].includes(t.inventoryKind!)?['单位']:[]),...(t.inventoryKind==='OFFICE_SUMMARY'?['产品规格']:[]),...(t.inventoryKind==='OFFICE_REGISTER'?['产品名称','产品规格','单位','领用数量']:[])])if(!t.fields.some(f=>obj(f.options).inventoryKey===name)) {
        const f=await tx.collabField.create({data:{tableId:t.id,name,type:name==='领用数量'?'NUMBER':'TEXT',position:t.fields.length,options:{inventoryKey:name}}});t.fields.push(f);
        for(const view of await tx.collabView.findMany({where:{tableId:t.id}})) {
          const config=obj(view.config);if(Array.isArray(config.visibleFieldIds))await tx.collabView.update({where:{id:view.id},data:{config:{...config,visibleFieldIds:[...config.visibleFieldIds,f.id]} as Prisma.InputJsonObject,version:{increment:1}}});
        }
      }
      await tx.collabTable.update({where:{id:t.id},data:{schemaVersion:{increment:1}}});
    }
    const stock=tables.find(t=>t.inventoryKind==='OFFICE_STOCK')!;
    const key=(t:typeof stock,k:string)=>t.fields.find(f=>obj(f.options).inventoryKey===k)?.id;
    const rows=await tx.collabRecord.findMany({where:{tableId:{in:tables.filter(t=>['OFFICE_INBOUND','OFFICE_OUTBOUND'].includes(t.inventoryKind!)).map(t=>t.id)},archived:false},orderBy:[{createdAt:'asc'},{id:'asc'}]});
    for(const r of rows) {
      const t=tables.find(t=>t.id===r.tableId)!,v=obj(r.values),name=String(v[key(t,'产品名称')!]??'').trim(),specification=String(v[key(t,'产品规格')!]??'--').trim()||'--',unit=String(v[key(t,'单位')!]??'--').trim()||'--';
      const q=new Prisma.Decimal(String(v[key(t,t.inventoryKind==='OFFICE_INBOUND'?'入库数量':'出库数量')!]??0));
      check(name&&q.isFinite()&&q.gte(0)&&q.decimalPlaces()<=3,'历史出入库存在无效物品或数量，须先核对后启用');
      let item=await tx.inventoryItem.findFirst({where:{baseId,name,specification,unit}});
      if(!item) {
        item=await tx.inventoryItem.create({data:{baseId,name,specification,unit,code:'WP-'+randomUUID(),kind:'OFFICE',category:'办公耗材',createdBy:actorId}});
        const summary=tables.find(t=>t.inventoryKind==='OFFICE_SUMMARY')!;
        const priorSummary=await tx.collabRecord.findMany({where:{tableId:summary.id,archived:false,stockItemId:null}});
        const summaryRow=priorSummary.find(r=>obj(r.values)[key(summary,'物品名称')!]===name);
        if(summaryRow)await tx.collabRecord.update({where:{id:summaryRow.id},data:{stockItemId:item.id,values:{...obj(summaryRow.values),[key(summary,'物品编码')!]:item.code,[key(summary,'单位')!]:unit,[key(summary,'产品规格')!]:specification} as Prisma.InputJsonObject}});
        else await stockRow(tx,baseId,'OFFICE_SUMMARY',{'物品名称':name,'产品规格':specification,'单位':unit,'物品编码':item.code},actorId,{stockItemId:item.id});
        const candidates=await tx.collabRecord.findMany({where:{tableId:stock.id,archived:false,stockItemId:null}});
        const target=candidates.find(r=>obj(r.values)[key(stock,'产品名称')!]===name&&obj(r.values)[key(stock,'产品规格')!]===specification);
        if(target)await tx.collabRecord.update({where:{id:target.id},data:{stockItemId:item.id,values:{...obj(target.values),[key(stock,'物品编码')!]:item.code,[key(stock,'单位')!]:unit} as Prisma.InputJsonObject}});
        else await stockRow(tx,baseId,'OFFICE_STOCK',{'产品名称':name,'产品规格':specification,'单位':unit,'物品编码':item.code},actorId,{stockItemId:item.id});
      }
      const signed=t.inventoryKind==='OFFICE_INBOUND'?q:q.negated(),id=randomUUID();
      const when=new Date(String(v[key(t,'日期')!]??r.createdAt.toISOString()));check(Number.isFinite(+when),'历史流水日期无效');
      // Import existing balances exactly, including discrepancies requiring reviewed adjustment.
      await tx.inventoryMovement.create({data:{id,documentNo:'LS-'+id,requestKey:'worksheet:'+r.id,requestHash:r.id,itemId:item.id,action:t.inventoryKind==='OFFICE_INBOUND'?'INBOUND':'OUTBOUND',itemKind:'OFFICE',itemName:name,itemSpecification:specification,unit,quantity:signed,beforeStock:item.stock,afterStock:item.stock.add(signed),sourceRecordId:r.id,employeeName:String(v[key(t,'出库人')!]??''),reason:'历史明细接入统一库存；'+String(v[key(t,'备注')!]??''),occurredAt:when,createdBy:r.createdBy}});
      await tx.inventoryItem.update({where:{id:item.id},data:{stock:{increment:signed},version:{increment:1}}});
      await tx.collabRecord.update({where:{id:r.id},data:{stockItemId:item.id,values:{...v,[key(t,'物品编码')!]:item.code} as Prisma.InputJsonObject}});
    }
    await tx.collabTable.updateMany({where:{id:{in:tables.map(t=>t.id)}},data:{inventoryManaged:true}});
    await tx.collabBase.update({where:{id:baseId},data:{inventoryManaged:true}});
    await ensureStockColumns(tx,baseId,actorId);
    await upgradeSupplyTables(tx,baseId,actorId);
    await tx.operationLog.create({data:{userId:actorId,action:'STOCK_LEDGER_ENABLE',targetType:'COLLAB_BASE',targetId:baseId,newValues:JSON.stringify({importedMovements:rows.length})}});
    return {baseId,importedMovements:rows.length,items:await tx.inventoryItem.count({where:{baseId}})};
}
