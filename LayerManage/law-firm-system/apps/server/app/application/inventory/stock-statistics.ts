import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { StockService } from './stock-service';
import { CollaborationService } from '../collaboration/collaboration-service';
export async function stockStatistics(db:PrismaClient,actor:AuthorizationContext,q:Record<string,string>,skip=0,take=20,exporting=false) {
  const bases=await new StockService(db,actor).bases(),ids:string[]=[];
  for(const b of bases) {
    const tables=await db.collabTable.findMany({where:{baseId:b.id,inventoryKind:{in:['OFFICE_INBOUND','OFFICE_OUTBOUND']},archived:false}});
    let allowed=true;for(const t of tables){const a=await new CollaborationService(db,actor).tableAccess(t.id);if(a.access.analytics===false || exporting&&a.access.copy===false)allowed=false;}
    if(allowed)ids.push(b.id);
  }
  const items=await db.inventoryItem.findMany({where:{baseId:{in:ids}}});
  const from=q.from?new Date(q.from+'T00:00:00+08:00'):undefined,to=q.to?new Date(new Date(q.to+'T00:00:00+08:00').getTime()+86400000):undefined;
  const movements=await db.inventoryMovement.findMany({where:{itemId:{in:items.map(i=>i.id)},occurredAt:{gte:from,lt:to}}});
  const groups=new Map<string,{id:string;baseId:string;itemId:string;itemName:string;kind:string;unit:string;employeeName:string|null;organizationPath:string|null;quantity:Prisma.Decimal;count:number}>();
  for(const m of movements.filter(m=>m.action==='OUTBOUND')) {
    const employeeName=q.groupBy==='employee'?m.employeeName:null,organizationPath=q.groupBy==='organization'?m.organizationPath:null,id=JSON.stringify([m.itemId,employeeName,organizationPath]);
    const item=items.find(i=>i.id===m.itemId)!;
    if(q.keyword&&!`${item.code} ${m.itemName} ${m.itemSpecification} ${m.employeeName} ${m.organizationPath}`.toLowerCase().includes(q.keyword.toLowerCase()))continue;
    const row=groups.get(id)??{id,baseId:item.baseId!,itemId:item.id,itemName:`${item.name} / ${item.specification}（${item.code}）`,kind:'OFFICE',unit:m.unit,employeeName,organizationPath,quantity:new Prisma.Decimal(0),count:0};
    row.quantity=row.quantity.sub(m.quantity);row.count++;groups.set(id,row);
  }
  const list=[...groups.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(r=>({...r,quantity:r.quantity.toString()}));
  return {total:list.length,list:list.slice(skip,skip+take),dashboard:{itemCount:items.length,lowStockCount:items.filter(i=>i.stock.lte(i.minimumStock)).length,inboundCount:movements.filter(m=>m.action==='INBOUND').length,outboundCount:movements.filter(m=>m.action==='OUTBOUND').length,top:list.slice(0,10)}};
}
