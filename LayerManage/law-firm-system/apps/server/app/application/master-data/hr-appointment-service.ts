import { canManageHr } from '../collaboration/hr-privacy';
import { PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { EmployeeAssignmentService } from './employee-assignment-service';
import { exact, fail, integer, text } from '../collaboration/collaboration-policy';

export class HrAppointmentService {
  constructor(private db:PrismaClient,private actor:AuthorizationContext){}
  async plan(employeeId:string,raw:unknown){
    const data=exact(raw,['employeeVersion','organizationId','positionId','kind','effectiveAt']);
    const employeeVersion=integer(data.employeeVersion),organizationId=text(data.organizationId),positionId=text(data.positionId),kind=text(data.kind);
    const effectiveAt=data.effectiveAt?new Date(String(data.effectiveAt)):new Date();
    if(!['TRANSFER','SECONDARY','ACTING'].includes(kind)||!Number.isFinite(effectiveAt.getTime())||effectiveAt.getTime()<Date.now()-60000)fail('HR_APPOINTMENT_INVALID_DATE',422);
    const service=new EmployeeAssignmentService(this.db,{actorUserId:this.actor.userId},this.actor);
    return this.db.$transaction(async tx=>{
      await service.validateTarget(employeeId,organizationId,positionId,tx);
      await tx.$queryRaw`SELECT id FROM employee WHERE id=${employeeId} FOR UPDATE`;
      const employee=await tx.employee.findFirst({where:{id:employeeId,deletedAt:null,status:{not:'LEAVED'}}});
      if(!employee || employee.version!==employeeVersion)fail('COLLAB_RECORD_CONFLICT',409);
      if(await tx.hrAppointmentPlan.count({where:{employeeId,status:'PENDING'}}))fail('HR_APPOINTMENT_PENDING',409);
      const immediate=effectiveAt<=new Date();
      const plan=await tx.hrAppointmentPlan.create({data:{employeeId,employeeVersion,organizationId,positionId,kind,effectiveAt,actorId:this.actor.userId}});
      if(immediate){
        if(kind==='TRANSFER')await service.transferPrimary(employeeId,{organizationId,positionId,employeeVersion},tx);
        else await service.add(employeeId,{organizationId,positionId,assignmentType:kind as 'SECONDARY'|'ACTING'},tx);
        await tx.hrAppointmentPlan.update({where:{id:plan.id},data:{status:'APPLIED',completedAt:new Date()}});
      }
      await tx.operationLog.create({data:{userId:this.actor.userId,action:immediate?'HR_APPOINTMENT_APPLIED':'HR_APPOINTMENT_SCHEDULED',targetType:'EMPLOYEE',targetId:employeeId,newValues:JSON.stringify({planId:plan.id,organizationId,positionId,kind,effectiveAt})}});
      return {id:plan.id,status:immediate?'APPLIED':'PENDING'};
    });
  }
  async cancel(employeeId:string,planId:string){
    const plan=await this.db.hrAppointmentPlan.findFirst({where:{id:planId,employeeId}});
    if(!plan)fail('COLLAB_NOT_FOUND',404);
    await new EmployeeAssignmentService(this.db,{actorUserId:this.actor.userId},this.actor).validateTarget(employeeId,plan.organizationId,plan.positionId);
    return this.db.$transaction(async tx=>{
      const changed=await tx.hrAppointmentPlan.updateMany({where:{id:planId,employeeId,status:'PENDING'},data:{status:'CANCELLED',completedAt:new Date()}});
      if(changed.count!==1)fail('COLLAB_RECORD_CONFLICT',409);
      await tx.operationLog.create({data:{userId:this.actor.userId,action:'HR_APPOINTMENT_CANCELLED',targetType:'EMPLOYEE',targetId:employeeId,newValues:JSON.stringify({planId})}});
      return {id:planId,status:'CANCELLED'};
    });
  }
}

// Each plan and its assignment mutations commit together. Authorization is rebuilt
// at execution time; changed employees or revoked permissions require re-submission.
export async function applyDueAppointments(db:PrismaClient){
  const due=await db.hrAppointmentPlan.findMany({where:{status:'PENDING',effectiveAt:{lte:new Date()}},orderBy:{effectiveAt:'asc'},take:100,select:{id:true}});
  for(const item of due){
    try{
      await db.$transaction(async tx=>{
        const locked=await tx.$queryRaw<{id:string}[]>`SELECT id FROM hr_appointment_plan WHERE id=${item.id} AND status='PENDING' FOR UPDATE SKIP LOCKED`;
        if(!locked.length)return;
        const plan=await tx.hrAppointmentPlan.findUniqueOrThrow({where:{id:item.id}});
        const user=await tx.user.findFirst({where:{id:plan.actorId,status:'ENABLED'}});
        if(!user)fail('COLLAB_FORBIDDEN',403);
        const actor=await new AuthorizationContextLoader(db).load(plan.actorId);
        if(!canManageHr(actor)||!actor.isSystemSuperAdmin&&!actor.permissionCodes.includes('hr.worksheet.read'))fail('COLLAB_FORBIDDEN',403);
        const service=new EmployeeAssignmentService(db,{actorUserId:plan.actorId},actor);
        await tx.$queryRaw`SELECT id FROM employee WHERE id=${plan.employeeId} FOR UPDATE`;
        const e=await tx.employee.findUniqueOrThrow({where:{id:plan.employeeId}});
        if(e.version!==plan.employeeVersion)fail('VERSION_CONFLICT',409);
        if(plan.kind==='TRANSFER')await service.transferPrimary(plan.employeeId,{organizationId:plan.organizationId,positionId:plan.positionId,employeeVersion:plan.employeeVersion},tx);
        else await service.add(plan.employeeId,{organizationId:plan.organizationId,positionId:plan.positionId,assignmentType:plan.kind as 'SECONDARY'|'ACTING'},tx);
        await tx.hrAppointmentPlan.update({where:{id:plan.id},data:{status:'APPLIED',completedAt:new Date()}});
        await tx.operationLog.create({data:{userId:plan.actorId,action:'HR_APPOINTMENT_APPLIED',targetType:'EMPLOYEE',targetId:plan.employeeId,newValues:JSON.stringify({planId:plan.id})}});
      },{timeout:30000});
    }catch(error){
      const code=String((error as {code?:string}).code??'HR_APPOINTMENT_FAILED').slice(0,100);
      await db.hrAppointmentPlan.updateMany({where:{id:item.id,status:'PENDING'},data:{status:'FAILED',errorCode:code,completedAt:new Date()}});
    }
  }
}
