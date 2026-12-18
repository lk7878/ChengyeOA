import { stockTotalsSql, type StockTotals } from './stock-totals';
import { createHash, randomUUID } from 'node:crypto';
import { InventoryItem, Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { CollaborationService, type Access } from '../collaboration/collaboration-service';
import { assignInventoryNumber, officeItems } from '../collaboration/inventory-worksheets';
import { decimal } from '../office/office-schema';
import { check, Values } from '../../domain/workflow/schema';

type Tx = Prisma.TransactionClient;
const obj = (v: unknown) => (v ?? {}) as Values;
const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
const text = (v: unknown, max = 200) => { check(typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max, '请填写有效的必填内容'); return v.trim(); };
const date = (v: unknown) => { const d = new Date(text(v)); check(Number.isFinite(+d) && +d <= Date.now() + 86400000, '日期无效或晚于当前日期'); return d; };
export const supplyLabel = (kind: string) => kind === 'CUSTOMIZED' ? '定制物品' : '办公用品';
export const stockKinds = ['OFFICE_INBOUND','OFFICE_OUTBOUND','OFFICE_REGISTER','OFFICE_STOCK','OFFICE_STOCKTAKE'];
export async function lockStock(tx: Tx, baseId: string) {
  const b = await tx.collabBase.findUniqueOrThrow({where:{id:baseId}});
  await tx.$queryRaw`SELECT id FROM collab_workspace WHERE id=${b.workspaceId} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM collab_base WHERE id=${baseId} FOR UPDATE`;
  return b;
}
export async function stockRow(tx: Tx, baseId: string, kind: string, values: Values, actorId: string, extra: {stockItemId?:string;stockDocumentId?:string;officeRequestId?:string} = {}) {
  const tables = await tx.collabTable.findMany({where:{baseId,inventoryKind:kind,archived:false},include:{fields:{where:{archived:false}}}});
  check(tables.length === 1, '库存工作表缺失或重复，请管理员核对');
  const t = tables[0], mapped: Values = {};
  for(const f of t.fields) { const key=String(obj(f.options).inventoryKey ?? f.name); if(values[key] !== undefined) mapped[f.id]=values[key]; }
  for(const f of t.fields) check(!f.required || ['AUTONUMBER','FORMULA'].includes(f.type) || mapped[f.id] !== undefined, `库存表必填字段未映射：${f.name}`);
  await assignInventoryNumber(tx,t.id,t.fields,mapped);
  const row = await tx.collabRecord.create({data:{tableId:t.id,values:json(mapped),createdBy:actorId,updatedBy:actorId,ownerId:actorId,...extra}});
  await tx.collabRevision.create({data:{recordId:row.id,version:1,actorId,changes:json(Object.fromEntries(Object.entries(mapped).map(([id,after]) => [id,{before:null as unknown,after}])))}});
  await tx.collabEvent.create({data:{baseId,kind:'record.created'}});
  return row.id;
}
export async function postStock(tx: Tx, item: InventoryItem, quantity: Prisma.Decimal, action: string, actorId: string, when: Date, reason: string, extra: {stockDocumentId?:string;officeRequestId?:string;employeeId?:string;employeeName?:string;organizationId?:string;organizationPath?:string;organizationName?:string} = {}) {
  check(item.baseId, '物品未关联库存工作表');
  const current=await tx.inventoryItem.findUniqueOrThrow({where:{id:item.id}}), after=current.stock.add(quantity);
  check(after.gte(0) && after.lte('999999999999.999'), '库存不足或库存数量超限',409);
  const rowId=await stockRow(tx,item.baseId,quantity.gte(0)?'OFFICE_INBOUND':'OFFICE_OUTBOUND',{
    '日期':when.toISOString(),'产品名称':item.name,'产品规格':item.specification,'单位':item.unit,'物品类别':supplyLabel(item.kind),'物品编码':item.code,
    [quantity.gte(0)?'入库数量':'出库数量']:quantity.abs().toNumber(),[quantity.gte(0)?'入库人':'出库人']:extra.employeeName ?? actorId,
    '业务类型':({OPENING:'期初建账',INBOUND:'采购入库',OUTBOUND:'领用出库',ADJUST:'盘点调整'}[action]),'备注':reason,
  },actorId,{stockItemId:item.id,stockDocumentId:extra.stockDocumentId,officeRequestId:extra.officeRequestId});
  if(action==='OUTBOUND')await stockRow(tx,item.baseId,'OFFICE_REGISTER',{'领取日期':when.toISOString(),'领用人':extra.employeeName ?? actorId,'领取部门':extra.organizationName ?? extra.organizationPath ?? '', '物品类别':supplyLabel(item.kind),'物品编码':item.code,'产品名称':item.name,'产品规格':item.specification,'单位':item.unit,'领用数量':quantity.abs().toNumber(),...(item.kind==='OFFICE' && officeItems.includes(item.name)?{[item.name]:quantity.abs().toNumber()}:{})},actorId,{stockItemId:item.id,officeRequestId:extra.officeRequestId});
  const id=randomUUID();
  await tx.inventoryMovement.create({data:{id,documentNo:'KC-'+id,requestKey:id,requestHash:id,itemId:item.id,itemKind:item.kind,itemName:item.name,itemSpecification:item.specification,unit:item.unit,action,quantity,beforeStock:current.stock,afterStock:after,occurredAt:when,createdBy:actorId,reason,sourceRecordId:rowId,stockDocumentId:extra.stockDocumentId,employeeId:extra.employeeId,employeeName:extra.employeeName,organizationId:extra.organizationId,organizationPath:extra.organizationPath}});
  await tx.inventoryItem.update({where:{id:item.id},data:{stock:after,version:{increment:1}}});
  await tx.operationLog.create({data:{userId:actorId,action:'STOCK_'+action,targetType:'INVENTORY_ITEM',targetId:item.id,newValues:JSON.stringify({movementId:id,quantity:quantity.toString(),after:after.toString(),documentId:extra.stockDocumentId})}});
  return rowId;
}
export class StockService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private async ledgerAccess(baseId: string, tx: Tx) {
    const base = await tx.collabBase.findUnique({where:{id:baseId}});
    check(base?.inventoryManaged, '该工作表尚未启用统一库存');
    const service = new CollaborationService(this.db, this.actor);
    const tables = await tx.collabTable.findMany({
      where: {baseId, archived:false, inventoryKind:{in:stockKinds}}, select:{id:true,inventoryKind:true},
    });
    const ledger = async (kind: string) => {
      const matches = tables.filter(t => t.inventoryKind === kind);
      check(matches.length === 1, '库存明细表缺失或重复');
      const {access} = await service.tableAccess(matches[0].id, tx);
      check(!access.selfOnly && !access.rowIds && !access.viewIds && !access.hidden.length &&
        !access.masked?.length && !access.conditional?.length,
        '需要完整库存台账访问权限，不能以局部记录计算库存', 403);
      return access;
    };
    const inbound = await ledger('OFFICE_INBOUND');
    const outbound = await ledger('OFFICE_OUTBOUND');
    return {base, inbound, outbound, ledger, hasCountTable: tables.some(t => t.inventoryKind === 'OFFICE_STOCKTAKE')};
  }

  async access(baseId: string, tx: Tx = this.db) {
    return (await this.ledgerAccess(baseId, tx)).base;
  }

  // An action and the unrestricted right to add must come from the same
  // worksheet rule. Never promote a grant on one ledger to a global permission.
  private async capabilities(baseId: string, tx: Tx) {
    const {inbound, outbound, ledger, hasCountTable} = await this.ledgerAccess(baseId, tx);
    const canWrite = (access: Access, code?: 'inventory.manage'|'inventory.inbound'|'inventory.stocktake') => {
      if (access.level < 2 || access.add === false || access.readonly.length) return false;
      const global = !code || this.actor.permissionCodes.includes(code);
      if (!access.rules) return access.canCreate && global;
      return access.rules.some(rule =>
        rule.rows === 'ALL' && !rule.viewIds && rule.add && ['EDITOR','MANAGER'].includes(rule.level) &&
        Object.values(rule.fields).every(mode => mode === 'EDIT') &&
        (rule.business ? rule.business.scopeIds.length === 0 && rule.business.permissions.includes('inventory.read') &&
          (global || (code !== undefined && rule.business.permissions.includes(code))) : access.canCreate && global));
    };
    const writable = canWrite(inbound) && canWrite(outbound);
    let canCount = writable && hasCountTable && this.actor.permissionCodes.includes('inventory.stocktake');
    if (writable && hasCountTable && !canCount) {
      try { canCount = canWrite(await ledger('OFFICE_STOCKTAKE'), 'inventory.stocktake'); }
      catch (error) { if ((error as {status?:number}).status !== 403) throw error; }
    }
    return {
      writable, canCount,
      canManage: writable && canWrite(inbound, 'inventory.manage'),
      canReceive: writable && canWrite(inbound, 'inventory.inbound'),
    };
  }
  // A worksheet grant is local to this stock base. Generic inventory access or
  // a global movement permission alone must never expose other employees' requests.
  async canIssue(baseId: string, tx: Tx = this.db) {
    if (!this.actor.permissionCodes.includes('inventory.read')) return false;
    try {
      const { outbound } = await this.ledgerAccess(baseId, tx);
      return outbound.level >= 2 && outbound.add !== false && !outbound.readonly.length &&
        !!outbound.rules?.some(rule => rule.rows === 'ALL' && !rule.viewIds && rule.add &&
          ['EDITOR','MANAGER'].includes(rule.level) && Object.values(rule.fields).every(mode => mode === 'EDIT') &&
          rule.business?.scopeIds.length === 0 && rule.business.permissions.includes('inventory.read') &&
          rule.business.permissions.includes('inventory.outbound'));
    } catch (error) {
      if ([403,404].includes((error as {status:number}).status)) return false;
      throw error;
    }
  }
  async bases() {
    new AuthorizationService().requireAction(this.actor,'inventory.read');
    const rows=await this.db.collabBase.findMany({where:{inventoryManaged:true},select:{id:true,name:true}}), allowed=[];
    for(const b of rows) { try {await this.access(b.id);allowed.push(b);}catch(e){if(![403,404].includes((e as {status:number}).status))throw e;} }
    return allowed;
  }
  async buyers(baseId:string,tx:Tx=this.db) {
    const policies=await tx.officePolicy.findMany({where:{enabled:true,suppliesBaseId:baseId}});
    const roots=await tx.organization.findMany({where:{id:{in:policies.map(p=>p.organizationId)},status:'ENABLED'}});
    const orgs=await tx.organization.findMany({where:{status:'ENABLED',OR:roots.flatMap(r=>[{path:r.path},{path:{startsWith:r.path.endsWith('/')?r.path:r.path+'/'}}])}});
    if(!roots.length)return [];
    const users=await tx.user.findMany({where:{status:'ENABLED',employee:{deletedAt:null,status:{not:'LEAVED'},assignments:{some:{organizationId:{in:orgs.map(o=>o.id)},endedAt:null,startedAt:{lte:new Date()}}}}},select:{id:true,username:true,employee:{select:{name:true}}}});
    const result=[];for(const u of users){const actor=await new AuthorizationContextLoader(tx).load(u.id);if(actor.permissionCodes.includes('approval.apply')&&actor.permissionCodes.includes('approval.read'))result.push({id:u.id,name:u.employee?.name??u.username});}return result;
  }
  async list(baseId:string) {
    new AuthorizationService().requireAction(this.actor,'inventory.read');
    const {writable, canManage, canReceive, canCount} = await this.capabilities(baseId, this.db);
    const [items,documents,movements,totals]=await Promise.all([
      this.db.inventoryItem.findMany({where:{baseId},orderBy:{code:'asc'}}),
      this.db.stockDocument.findMany({where:{baseId},orderBy:{createdAt:'desc'},take:200}),
      this.db.inventoryMovement.findMany({where:{item:{baseId}},orderBy:{createdAt:'desc'},take:500}),
      this.db.$queryRaw<StockTotals[]>(stockTotalsSql(baseId)),
    ]);
    const permissions=this.actor.permissionCodes;
    const buyers=canReceive?await this.buyers(baseId):[];
    const byItem = new Map(totals.map(({itemId,...values}) => [itemId,values]));
    return {buyers,defaultClaimantId:buyers.some(u=>u.id===this.actor.userId)?this.actor.userId:null,
      items:items.map(i=>({...i,...byItem.get(i.id)})),documents:documents.map(d=>({...d,canReview:writable&&d.status==='PENDING'&&d.createdBy!==this.actor.userId&&d.reviewerId===this.actor.userId&&permissions.includes('approval.process')})),movements,
      canReceive, canCount, canManage};
  }
  async createItem(baseId:string,input:Values) {
    new AuthorizationService().requireAction(this.actor,'inventory.read');
    return this.db.$transaction(async tx=>{
      await lockStock(tx,baseId);
      check((await this.capabilities(baseId,tx)).canManage, '没有管理物品资料的权限', 403);
      const kind = input.kind === undefined ? 'OFFICE' : input.kind; // Compatibility with existing office clients.
      check(kind === 'OFFICE' || kind === 'CUSTOMIZED', '请选择有效的物品类别');
      const name=text(input.name,100), specification=text(input.specification,100), unit=text(input.unit,30);
      const minimumStock=decimal(input.minimumStock ?? 0,3);
      const optional = (value:unknown, max=100) => kind==='CUSTOMIZED' && value ? text(value,max) : null;
      const customVersion=optional(input.customVersion), manufacturer=optional(input.manufacturer), designReference=optional(input.designReference,500);
      const existing=await tx.inventoryItem.findFirst({where:{baseId,kind,name,specification,unit}});check(!existing,'同类别中相同名称、规格、单位的物品已经存在',409);
      const item=await tx.inventoryItem.create({data:{baseId,code:'WP-'+randomUUID(),name,specification,unit,kind,category:supplyLabel(kind),minimumStock,customVersion,manufacturer,designReference,createdBy:this.actor.userId}});
      for(const kind of ['OFFICE_STOCK','OFFICE_SUMMARY']) {
        const table=await tx.collabTable.findFirstOrThrow({where:{baseId,inventoryKind:kind,archived:false},include:{fields:{where:{archived:false}}}});
        const key=(name:string)=>table.fields.find(f=>obj(f.options).inventoryKey===name)?.id;
        const nameKey=key(kind==='OFFICE_STOCK'?'产品名称':'物品名称')!,specKey=key('产品规格');
        const existingRows=await tx.collabRecord.findMany({where:{tableId:table.id,archived:false,stockItemId:null}});
        const target=item.kind==='OFFICE' && existingRows.find(r=>obj(r.values)[nameKey]===name&&(kind==='OFFICE_SUMMARY'||obj(r.values)[specKey!]===specification));
        if(target) {
          const values={...obj(target.values),...(key('物品类别')?{[key('物品类别')!]:supplyLabel(item.kind)}:{}),[key('物品编码')!]:item.code,[key('单位')!]:unit,[specKey!]:specification};
          await tx.collabRecord.update({where:{id:target.id},data:{stockItemId:item.id,values:json(values),version:{increment:1},updatedBy:this.actor.userId}});
          await tx.collabRevision.create({data:{recordId:target.id,version:target.version+1,actorId:this.actor.userId,changes:json(values)}});
          await tx.collabEvent.create({data:{baseId,kind:'record.updated'}});
        } else await stockRow(tx,baseId,kind,{[kind==='OFFICE_STOCK'?'产品名称':'物品名称']:name,'产品规格':specification,'单位':unit,'物品类别':supplyLabel(item.kind),'物品编码':item.code},this.actor.userId,{stockItemId:item.id});
      }
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'STOCK_ITEM_CREATE',targetType:'INVENTORY_ITEM',targetId:item.id}});
      return item;
    });
  }
  async create(baseId:string,input:Values,key:string) {
    check(['RECEIPT','COUNT'].includes(String(input.kind)),'单据类型无效');
    new AuthorizationService().requireAction(this.actor,'inventory.read');
    const requestKey=this.actor.userId+':stock:'+text(key,150),requestHash=createHash('sha256').update(JSON.stringify({baseId,input})).digest('hex');
    return this.db.$transaction(async tx=>{
      await lockStock(tx,baseId);
      const permissions = await this.capabilities(baseId,tx);
      check(input.kind === 'RECEIPT' ? permissions.canReceive : permissions.canCount, '没有办理该库存单据的权限', 403);
      const prior=await tx.stockDocument.findUnique({where:{requestKey}});if(prior){check(prior.requestHash===requestHash,'请求编号已用于其他内容',409);return prior;}
      check(Array.isArray(input.lines)&&input.lines.length>0&&input.lines.length<=100,'请填写1至100项明细');
      const opening=input.opening===true;
      check(!opening || input.kind==='COUNT','期初建账需提交盘点审核');
      const when=date(input.occurredAt),reason=text(input.reason,1000),lines:Values[]=[];let amount=decimal(0);
      for(const raw of input.lines as Values[]) {
        const item=await tx.inventoryItem.findFirst({where:{id:text(raw.itemId),baseId,status:'ENABLED'}});check(item,'物品不存在或不可用');
        check(!lines.some(l=>l.itemId===item.id),'同一单据不能重复选择物品');
        if(opening) check(item.version===1 && item.stock.isZero(),'只有尚无库存流水的新物品可期初建账',409);
        if(input.kind==='RECEIPT') {const quantity=decimal(raw.quantity,3),price=decimal(raw.price);check(quantity.gt(0),'入库数量须大于零');const lineAmount=quantity.mul(price).toDecimalPlaces(2);amount=amount.add(lineAmount);lines.push({itemId:item.id,itemKind:item.kind,code:item.code,name:item.name,spec:item.specification,unit:item.unit,quantity:quantity.toString(),price:price.toString(),amount:lineAmount.toString()});}
        else {const actual=decimal(raw.actual,3);lines.push({itemId:item.id,itemKind:item.kind,code:item.code,name:item.name,spec:item.specification,unit:item.unit,opening,book:item.stock.toString(),actual:actual.toString(),difference:actual.sub(item.stock).toString(),itemVersion:item.version});}
      }
      check(amount.lte('999999999999.99'),'金额超限');
      let claimantId:string|null=null;
      if(input.kind==='RECEIPT'){claimantId=String(input.claimantId??this.actor.userId);check((await this.buyers(baseId,tx)).some(u=>u.id===claimantId),'请选择已任职且可申请报销的采购经办人');}
      let reviewerId:string|null=null;
      if(input.kind==='COUNT') {
        const policies=await tx.$queryRaw<{ reviewerId: string }[]>`SELECT "reviewerId" FROM office_policy WHERE enabled AND "suppliesBaseId"=${baseId} FOR SHARE`;
        const reviewers=[...new Set(policies.map(p=>p.reviewerId))];check(reviewers.length===1,'请先为该库存设置唯一的行政审核人');reviewerId=reviewers[0];
        const reviewer=await new AuthorizationContextLoader(tx).load(reviewerId);new AuthorizationService().requireAction(reviewer,'approval.process');
        check(reviewerId!==this.actor.userId,'盘点人不能审核自己的盘点，请其他库存人员发起');
      }
      const d=await tx.stockDocument.create({data:{baseId,kind:String(input.kind),status:input.kind==='COUNT'?'PENDING':'POSTED',number:(input.kind==='COUNT'?'PD-':'RK-')+randomUUID(),requestKey,requestHash,lines:json(lines),amount,reason,supplier:input.kind==='RECEIPT'?text(input.supplier):null,createdBy:this.actor.userId,claimantId,reviewerId,occurredAt:when}});
      if(input.kind==='RECEIPT') for(const l of lines) {const item=await tx.inventoryItem.findUniqueOrThrow({where:{id:String(l.itemId)}});await postStock(tx,item,decimal(l.quantity,3),'INBOUND',this.actor.userId,when,reason,{stockDocumentId:d.id});}
      if(reviewerId) await tx.notification.create({data:{userId:reviewerId,type:'TASK',title:'耗材盘点待审核',content:'请核对实盘数量与差异原因',relatedId:d.id,relatedType:'STOCK_DOCUMENT',routeUrl:'/office-operations?stockCount='+d.id,deduplicationKey:'stock-count:'+d.id}});
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'STOCK_DOCUMENT_CREATE',targetType:'STOCK_DOCUMENT',targetId:d.id,newValues:JSON.stringify({kind:d.kind,amount:d.amount.toString()})}});
      return d;
    },{timeout:30000});
  }
  async inbox() {
    new AuthorizationService().requireAction(this.actor,'approval.read');
    return this.db.stockDocument.findMany({where:{kind:'COUNT',status:'PENDING',reviewerId:this.actor.userId},orderBy:{createdAt:'asc'},select:{id:true,number:true,version:true,reason:true,lines:true,createdAt:true}});
  }
  async review(id:string,input:Values) {
    new AuthorizationService().requireAction(this.actor,'approval.process');
    check(['APPROVE','REJECT'].includes(String(input.action)),'审核操作无效');
    return this.db.$transaction(async tx=>{
      const initial=await tx.stockDocument.findUnique({where:{id}});check(initial,'盘点不存在',404);
      const base=await lockStock(tx,initial.baseId);check(base.inventoryManaged,'库存台账已停用');
      await tx.$queryRaw`SELECT id FROM stock_document WHERE id=${id} FOR UPDATE`;
      const d=await tx.stockDocument.findUniqueOrThrow({where:{id}});
      check(d.kind==='COUNT'&&d.reviewerId===this.actor.userId&&d.createdBy!==this.actor.userId,'没有审核该盘点的权限',403);
      if(d.status=== (input.action==='APPROVE'?'APPROVED':'REJECTED'))return d;
      check(d.status==='PENDING'&&d.version===input.version,'盘点状态已变化，请刷新',409);
      const note=text(input.note,1000);
      if(input.action==='APPROVE') for(const l of d.lines as Values[]) {
        const item=await tx.inventoryItem.findUniqueOrThrow({where:{id:String(l.itemId)}});
        check(item.version===l.itemVersion,'盘点后库存已发生变化，请驳回后重新盘点',409);
        const difference=new Prisma.Decimal(String(l.difference));
        if(l.opening || !difference.isZero())await postStock(tx,item,difference,l.opening?'OPENING':'ADJUST',this.actor.userId,new Date(),d.reason+'；审核：'+note,{stockDocumentId:d.id});
        await stockRow(tx,d.baseId,'OFFICE_STOCKTAKE',{'产品名称':item.name,'产品规格':item.specification,'物品类别':supplyLabel(item.kind),'物品编码':item.code,'业务类型':l.opening?'期初建账':'实物盘点','期初库存量':Number(l.book),'盘存时数量':Number(l.actual),'备注':d.reason+'；审核：'+note},this.actor.userId,{stockItemId:item.id,stockDocumentId:d.id});
      }
      const result=await tx.stockDocument.update({where:{id},data:{status:input.action==='APPROVE'?'APPROVED':'REJECTED',reviewNote:note,reviewedBy:this.actor.userId,reviewedAt:new Date(),version:{increment:1}}});
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'STOCK_COUNT_'+String(input.action),targetType:'STOCK_DOCUMENT',targetId:id,newValues:JSON.stringify({note})}});
      return result;
    },{timeout:30000});
  }
}
