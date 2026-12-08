import { assignInventoryNumber } from './inventory-worksheets';
import { CollabField, CollabTable, Prisma, PrismaClient } from '@prisma/client';
import { hrValues } from './hr-privacy';
import { object } from './collaboration-policy';

type Tx = Prisma.TransactionClient;
export const linkedHrKind = (kind: unknown) => typeof kind === 'string' && kind.startsWith('HR_') && kind !== 'HR_RECRUITMENT';
export function masterKey(kind: string, name: string): string | undefined {
  const common: Record<string,string> = { '员工档案ID':'id', '员工编号':'employeeNo', '员工状态':'status', '人员类型':'type', '入职时间':'entryDate' };
  if (common[name]) return common[name];
  if (kind === 'HR_NEW_HIRES') return ({'应聘者姓名':'name','入职部门':'department','岗位':'position','电话号码':'phone','邮箱':'email','身份证号':'idCard'} as Record<string,string>)[name];
  return ({'姓名':'name','姓 名':'name','部门':'department','所在部门/团队':'department','职务':'position','电 话':'phone','电话':'phone','联系电话':'phone','邮箱':'email','身份证号':'idCard','身份证号码':'idCard','执业证号':'licenseNo','离职时间':'leaveDate','职业状态':'employment'} as Record<string,string>)[name];
}
const statuses: Record<string,string> = { PROBATION:'试用期', FORMAL:'正式', LEAVED:'离职' };
const types: Record<string,string> = { INTERN_LAWYER:'实习律师', PARTNER:'合伙人', LAWYER:'律师', SENIOR_LAWYER:'高级律师', JUNIOR_LAWYER:'初级律师', ASSISTANT:'助理', ADMIN:'行政', HR:'人事', FINANCE:'财务', SALES:'销售', OPERATOR:'运营', TECHNICAL:'技术', OTHER:'其他' };

// This is a projection, not a second personnel register. Stable record IDs preserve
// worksheet row grants, attachments and supplemental data across employee changes.
export async function syncHrPersonnel(db: PrismaClient | Tx, table: CollabTable & {fields: CollabField[]}, organizationId: string) {
  if (!table.hrLinked || !linkedHrKind(table.inventoryKind)) return;
  const sync = async (tx: Tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hr-personnel:${table.id}`}))`;
    const fields = await tx.collabField.findMany({where:{tableId:table.id},orderBy:{position:'asc'}});
    let schemaChanged = false;
    for (const name of ['员工编号','员工状态','人员类型', ...(table.inventoryKind === 'HR_CONTACTS' ? ['工作电话'] : []), ...(table.inventoryKind === 'HR_NEW_HIRES' ? ['入职资料核对','劳动合同核对','社保资料核对','账号办理核对','入职资料附件'] : [])]) {
      if (fields.some(f => f.name === name)) continue;
      const checklist = name.endsWith('核对');
      fields.push(await tx.collabField.create({data:{tableId:table.id,name,type:name==='入职资料附件'?'FILE':checklist?'SINGLE_SELECT':'TEXT',position:fields.length,
        options:name==='入职资料附件'?{hrField:true,hrSensitive:true}:name==='工作电话'?{hrField:true,hrWorkContact:true,helpText:'仅填写获准公开的工作电话，不自动读取私人手机号。'}:checklist ? {hrField:true,hrChecklist:true,choices:['待办理','已核对','不适用'].map(v=>({id:v,name:v}))} : {hrField:true,hrMasterKey:masterKey(table.inventoryKind!,name)},
      }})); schemaChanged = true;
    }
    for (const f of fields) {
      const key = masterKey(table.inventoryKind!, f.name);
      if (!key) continue;
      const options = {...object(f.options),hrMasterKey:key,...(table.inventoryKind==='HR_CONTACTS'&&key==='phone'?{displayName:'私人电话（需授权）'}:{}),helpText:'由管理中心员工档案同步，不能在此修改。'};
      if (JSON.stringify(options) !== JSON.stringify(f.options) || f.required) {
        Object.assign(f,await tx.collabField.update({where:{id:f.id},data:{options:options as Prisma.InputJsonObject,required:false}})); schemaChanged = true;
      }
    }
    const order=['employeeNo','name','department','position','workContact','status','type'];
    const rank=(f:CollabField)=>f.type==='AUTONUMBER'?-1:object(f.options).hrWorkContact?4:order.includes(String(object(f.options).hrMasterKey))?order.indexOf(String(object(f.options).hrMasterKey)):100;
    fields.sort((a,b)=>rank(a)-rank(b)||a.position-b.position);
    for(const [position,f] of fields.entries())if(f.position!==position){await tx.collabField.update({where:{id:f.id},data:{position}});f.position=position;schemaChanged=true;}
    if (schemaChanged) table.schemaVersion = (await tx.collabTable.update({where:{id:table.id},data:{schemaVersion:{increment:1}}})).schemaVersion;
    table.fields = fields;
    const orgs = await tx.organization.findMany({select:{id:true,path:true,type:true,isHeadquarters:true}});
    const inScope = (id: string) => orgs.some(o=>o.id===id && (o.id===organizationId || o.path.includes(`/${organizationId}/`)));
    const branch = (id: string) => { const org=orgs.find(o=>o.id===id); return !!org && orgs.some(o=>o.type==='BRANCH' && !o.isHeadquarters && (o.id===id || org.path.includes(`/${o.id}/`))); };
    const employees = await tx.employee.findMany({where:{deletedAt:null,assignments:{some:{organization:{OR:[{id:organizationId},{path:{contains:`/${organizationId}/`}}]}}}},include:{user:{select:{id:true}},assignments:{include:{organization:true,position:true},orderBy:{startedAt:'desc'}}},orderBy:[{entryDate:'asc'},{id:'asc'}]});
    const previous = await tx.collabRecord.findMany({where:{tableId:table.id,hrEmployeeId:{not:null}}});
    const kept = new Set<string>();
    const now = new Date();
    for (const e of employees) {
      const active = e.assignments.filter(a=>a.startedAt<=now && (!a.endedAt || a.endedAt>now));
      const primary = active.find(a=>a.assignmentType==='PRIMARY') ?? (e.status==='LEAVED' ? e.assignments.find(a=>a.assignmentType==='PRIMARY') : undefined);
      const scoped = active.filter(a=>inScope(a.organizationId));
      if (e.status==='LEAVED' ? !primary || !inScope(primary.organizationId) : !scoped.length) continue;
      const lawyer = ['PARTNER','LAWYER','SENIOR_LAWYER','JUNIOR_LAWYER'].includes(e.type);
      const assignedBranch = scoped.some(a=>branch(a.organizationId));
      const qualifies = table.inventoryKind==='HR_LEAVERS' ? e.status==='LEAVED' : e.status!=='LEAVED' && (
        table.inventoryKind==='HR_INTERNS' ? e.type==='INTERN_LAWYER' :
        table.inventoryKind==='HR_HQ_LAWYERS' ? lawyer && !!primary && inScope(primary.organizationId) && !branch(primary.organizationId) :
        table.inventoryKind==='HR_BRANCH_LAWYERS' ? lawyer && assignedBranch :
        table.inventoryKind==='HR_NEW_HIRES' ? e.entryDate<=now && e.entryDate>=new Date(now.getTime()-90*86400000) : true);
      if (!qualifies) continue;
      kept.add(e.id);
      const old = previous.find(r=>r.hrEmployeeId===e.id);
      const plain = old ? hrValues(fields,old.values,false) : {};
      const data: Record<string,unknown> = {...e,status:statuses[e.status]??e.status,type:types[e.type]??e.type,employment:e.status==='LEAVED'?'离职':'在职',
        department:(table.inventoryKind==='HR_BRANCH_LAWYERS'?scoped.filter(a=>branch(a.organizationId)):primary?[primary]:scoped).map(a=>a.organization.name).join('、'),
        position:(primary?[primary]:scoped).map(a=>a.position.name).join('、'),entryDate:e.entryDate.toISOString().slice(0,10),leaveDate:e.leaveDate?.toISOString().slice(0,10)??null};
      const next = {...plain};
      for (const f of fields) { const key=object(f.options).hrMasterKey; if (typeof key==='string') next[f.id]=data[key]??null; }
      // Existing work contacts are user-published values only; other private fields remain encrypted.
      if (!old) await assignInventoryNumber(tx,table.id,fields,next);
      const owner = e.user?.id ?? table.createdBy;
      if (!old) await tx.collabRecord.create({data:{tableId:table.id,hrEmployeeId:e.id,createdBy:owner,updatedBy:table.createdBy,ownerId:owner,values:hrValues(fields,next,true) as Prisma.InputJsonObject}});
      else if (old.archived || old.ownerId!==owner || JSON.stringify(plain)!==JSON.stringify(next)) await tx.collabRecord.update({where:{id:old.id},data:{values:hrValues(fields,next,true) as Prisma.InputJsonObject,archived:false,ownerId:owner,createdBy:owner,version:{increment:1}}});
    }
    const removed = previous.filter(r=>!r.archived && !kept.has(r.hrEmployeeId!)).map(r=>r.id);
    if (removed.length) await tx.collabRecord.updateMany({where:{id:{in:removed}},data:{archived:true,version:{increment:1}}});
  };
  if ('$transaction' in db) await db.$transaction(sync,{timeout:30000}); else await sync(db);
}
