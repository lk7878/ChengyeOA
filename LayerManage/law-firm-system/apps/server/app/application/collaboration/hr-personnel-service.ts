import { HrAppointmentService } from '../master-data/hr-appointment-service';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { EmployeeService, CreateEmployeeInput } from '../master-data/employee-service';
import { CollaborationService } from './collaboration-service';
import { exact, fail, integer, object, text } from './collaboration-policy';
import { canManageHr, canReadHrPrivate, hrValues } from './hr-privacy';
import { recordFieldLevel } from './worksheet-roles';

export class HrPersonnelService {
  private sheets: CollaborationService;
  constructor(private db:PrismaClient,private actor:AuthorizationContext){this.sheets=new CollaborationService(db,actor);}
  private async editable(tableId:string,recordId:string,tx:Prisma.TransactionClient){
    const state=await this.sheets.tableAccess(tableId,tx,2);
    if(!canManageHr(this.actor))fail('COLLAB_FORBIDDEN',403);
    const row=await tx.collabRecord.findFirst({where:{id:recordId,tableId,archived:false}});
    if(!row || state.access.selfOnly && row.createdBy!==this.actor.userId || state.access.rowIds && !state.access.rowIds.includes(recordId))fail('COLLAB_NOT_FOUND',404);
    return {...state,row};
  }
  async convert(tableId:string,recordId:string,raw:unknown){
    const input=exact(raw,['version','employeeId','employee']);
    if (!!input.employeeId===!!input.employee)fail('COLLAB_INVALID_VALUE');
    return this.db.$transaction(async tx=>{
      // Serialize with normal worksheet edits as well as duplicate conversion requests.
      const initial=await this.sheets.tableAccess(tableId,tx,2);
      if(initial.table.inventoryKind!=='HR_RECRUITMENT')fail('COLLAB_INVALID_SOURCE');
      await tx.$queryRaw`SELECT id FROM collab_record WHERE id=${recordId} AND "tableId"=${tableId} FOR UPDATE`;
      const {row,table,access,fields}=await this.editable(tableId,recordId,tx);
      const existing=await tx.hrRecruitmentConversion.findUnique({where:{recordId}});
      if(existing){if(input.employeeId && input.employeeId!==existing.employeeId)fail('HR_RECRUITMENT_ALREADY_CONVERTED',409);return {employeeId:existing.employeeId,reused:true};}
      if(row.version!==integer(input.version))fail('COLLAB_RECORD_CONFLICT',409);
      const status=table.fields.find(f=>f.name==='面试状态'&&!f.archived);
      if(!status || !fields.some(f=>f.id===status.id) || access.readonly.includes(status.id) || recordFieldLevel(access,recordId,status.id)<2)fail('COLLAB_FORBIDDEN',403);
      const candidateName=table.fields.find(f=>f.name==='候选人姓名'&&!f.archived);
      if(!candidateName||!fields.some(f=>f.id===candidateName.id)||access.masked?.includes(candidateName.id)||recordFieldLevel(access,recordId,candidateName.id)<1)fail('COLLAB_FORBIDDEN',403);
      const values=hrValues(table.fields,row.values,false);
      if(!['已通过','已入职'].includes(String(values[status.id])))fail('HR_RECRUITMENT_NOT_PASSED',409);
      const authorization=new AuthorizationService(new DataScopeService(this.db));
      let employeeId:string;
      if(input.employeeId){
        employeeId=text(input.employeeId);
        await authorization.requireRecord(this.actor,'employee','employee.read',employeeId);
        const e=await tx.employee.findFirst({where:{id:employeeId,deletedAt:null,status:{not:'LEAVED'},assignments:{some:{endedAt:null,organization:{OR:[{id:access.organizationId},{path:{contains:`/${access.organizationId}/`}}]}}}}});
        if(!e)fail('COLLAB_NOT_FOUND',404);
      }else{
        if(!canReadHrPrivate(this.actor))fail('COLLAB_FORBIDDEN',403);
        const data=object(input.employee) as unknown as CreateEmployeeInput&{primaryOrganizationId:string;primaryPositionId:string};
        const name=table.fields.find(f=>f.name==='候选人姓名');
        if(!name || String(values[name.id]).trim()!==String(data.name??'').trim())fail('HR_RECRUITMENT_NAME_MISMATCH',422);
        const org=await tx.organization.findFirst({where:{id:data.primaryOrganizationId,OR:[{id:access.organizationId},{path:{contains:`/${access.organizationId}/`}}]}});
        if(!org)fail('COLLAB_FORBIDDEN',403);
        employeeId=(await new EmployeeService(this.db,{actorUserId:this.actor.userId},this.actor).createInTransaction(data,tx)).id;
      }
      const conversion=await tx.hrRecruitmentConversion.create({data:{recordId,employeeId,actorId:this.actor.userId}});
      const next={...values,[status.id]:'已入职'};
      await tx.collabRecord.update({where:{id:recordId},data:{values:hrValues(table.fields,next,true) as Prisma.InputJsonObject,version:{increment:1},updatedBy:this.actor.userId}});
      await tx.collabRevision.create({data:{recordId,version:row.version+1,actorId:this.actor.userId,changes:{[status.id]:{before:values[status.id] as string,after:'已入职'}}}});
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'HR_RECRUITMENT_CONVERT',targetType:'EMPLOYEE',targetId:employeeId,newValues:JSON.stringify({recordId,conversionId:conversion.id,mode:input.employeeId?'LINK':'CREATE'})}});
      return {employeeId,reused:false};
    },{timeout:30000});
  }
  async linkLegacy(tableId:string,recordId:string,raw:unknown){
    const input=exact(raw,['version','employeeId']);const employeeId=text(input.employeeId);
    return this.db.$transaction(async tx=>{
      const initial=await this.sheets.tableAccess(tableId,tx,2);
      if(!initial.table.hrLinked)fail('COLLAB_INVALID_SOURCE');
      // Lock order is shared with projection refresh and normal worksheet saves.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hr-personnel:${tableId}`}))`;
      const {row,table,access,fields}=await this.editable(tableId,recordId,tx);
      if(row.hrEmployeeId || row.version!==integer(input.version))fail('COLLAB_RECORD_CONFLICT',409);
      const target=await tx.collabRecord.findUnique({where:{tableId_hrEmployeeId:{tableId,hrEmployeeId:employeeId}}});
      if(!target || target.archived)fail('COLLAB_NOT_FOUND',404);
      await this.editable(tableId,target.id,tx);
      const source=hrValues(table.fields,row.values,false),current=hrValues(table.fields,target.values,false);
      const patch:Record<string,unknown>={};
      for(const f of table.fields){
        if(object(f.options).hrMasterKey || ['AUTONUMBER','FORMULA'].includes(f.type) || source[f.id]==null || source[f.id]==='')continue;
        if(!fields.some(v=>v.id===f.id)||access.readonly.includes(f.id)||recordFieldLevel(access,target.id,f.id)<2||recordFieldLevel(access,recordId,f.id)<2)fail('COLLAB_FORBIDDEN',403);
        if(current[f.id]!=null && current[f.id]!=='' && JSON.stringify(current[f.id])!==JSON.stringify(source[f.id]))fail('HR_LEGACY_VALUE_CONFLICT',409);
        patch[f.id]=source[f.id];
      }
      await tx.collabRecord.update({where:{id:target.id},data:{values:hrValues(table.fields,{...current,...patch},true) as Prisma.InputJsonObject,version:{increment:1},updatedBy:this.actor.userId}});
      await tx.collabRecord.update({where:{id:row.id},data:{archived:true,version:{increment:1}}});
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'HR_LEGACY_LINK',targetType:'COLLAB_RECORD',targetId:target.id,newValues:JSON.stringify({sourceRecordId:recordId,employeeId,fields:Object.keys(patch)})}});
      return {recordId:target.id,employeeId};
    },{timeout:30000});
  }
  async appointment(tableId:string,recordId:string,raw:unknown){
    const {record}=await this.sheets.record(tableId,recordId);
    if(!record.hrEmployeeId || record.archived || !canManageHr(this.actor))fail('COLLAB_FORBIDDEN',403);
    return new HrAppointmentService(this.db,this.actor).plan(record.hrEmployeeId,raw);
  }
  async cancelAppointment(tableId:string,recordId:string,planId:string){
    const {record}=await this.sheets.record(tableId,recordId);
    if(!record.hrEmployeeId || record.archived || !canManageHr(this.actor))fail('COLLAB_FORBIDDEN',403);
    return new HrAppointmentService(this.db,this.actor).cancel(record.hrEmployeeId,planId);
  }
  async history(tableId:string,recordId:string){
    const {record}=await this.sheets.record(tableId,recordId);
    if(!record.hrEmployeeId)fail('HR_LEGACY_LINK_REQUIRED',409);
    const assignments=await this.db.employeeAssignment.findMany({where:{employeeId:record.hrEmployeeId},select:{id:true,assignmentType:true,startedAt:true,endedAt:true,organization:{select:{name:true}},position:{select:{name:true}}},orderBy:{startedAt:'desc'}});
    const logs=await this.db.operationLog.findMany({where:{OR:[{targetType:'EMPLOYEE',targetId:record.hrEmployeeId},{targetType:'EMPLOYEE_ASSIGNMENT',targetId:{in:assignments.map(a=>a.id)}},{targetType:'COLLAB_RECORD',targetId:record.id}]},select:{id:true,action:true,createdAt:true,userId:true},orderBy:{createdAt:'desc'},take:100});
    const employee=await this.db.employee.findUniqueOrThrow({where:{id:record.hrEmployeeId},select:{version:true}});
    const plans=await this.db.hrAppointmentPlan.findMany({where:{employeeId:record.hrEmployeeId},orderBy:{createdAt:'desc'},take:50});
    const users=await this.db.user.findMany({where:{id:{in:logs.flatMap(l=>l.userId?[l.userId]:[])}},select:{id:true,username:true}});
    const orgs=await this.db.organization.findMany({where:{id:{in:plans.map(p=>p.organizationId)}},select:{id:true,name:true}});
    const positions=await this.db.position.findMany({where:{id:{in:plans.map(p=>p.positionId)}},select:{id:true,name:true}});
    return {employeeId:record.hrEmployeeId,employeeVersion:employee.version,assignments,
      logs:logs.map(l=>({...l,actorName:users.find(u=>u.id===l.userId)?.username??'历史账号'})),
      plans:plans.map(p=>({...p,organizationName:orgs.find(o=>o.id===p.organizationId)?.name??'原组织已移除',positionName:positions.find(o=>o.id===p.positionId)?.name??'原岗位已移除'}))};
  }
}
