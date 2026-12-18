import type { CollabField, CollabRecord, CollabTable, Prisma, PrismaClient } from '@prisma/client';
import { hashPhone, normalizePhone } from '../../domain/crm/lead-policy';
import type { AuthorizationContext } from '../authorization/authorization-service';
import { LeadService } from '../crm/lead-service';
import type { Access } from './collaboration-service';
import { fail, object } from './collaboration-policy';
import { recordFieldLevel } from './worksheet-roles';

export function poolReason(status: CollabField, value: unknown) {
  const choices = object(status.options).choices;
  const choice = Array.isArray(choices) && choices.find(c=>c.id===value);
  return choice && ['放弃','纯咨询'].includes(choice.name) ? String(choice.name) : null;
}

// One transfer per source record. An edit/undo must not reclaim someone else's private lead.
export async function publishProspect(db: PrismaClient, tx: Prisma.TransactionClient,
  actor: AuthorizationContext, access: Access, table: CollabTable, fields: CollabField[],
  record: CollabRecord, reason: string) {
  if (await tx.operationLog.findFirst({where:{action:'PROSPECT_TO_POOL',targetType:'COLLAB_RECORD',targetId:record.id},select:{id:true}})) return;
  const read = (names:string[]) => {
    const f=fields.find(field=>names.includes(field.name) && ['TEXT','PHONE'].includes(field.type));
    if (!f || access.masked?.includes(f.id) || recordFieldLevel(access,record.id,f.id)<2) fail('COLLAB_FIELD_UNAVAILABLE',403);
    return String(object(record.values)[f.id]??'').trim();
  };
  const name=read(['客户姓名']), raw=read(['联系方式','联系电话','电话']);
  if (!name) fail('PROSPECT_NAME_REQUIRED');
  let phone:string;
  try { phone=normalizePhone(raw); } catch { fail('PROSPECT_PHONE_REQUIRED'); }
  const phoneHash=hashPhone(phone), branchId=access.organizationId;
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'prospect:'+branchId+':'+phoneHash},0))`;
  const matches=await tx.lead.findMany({where:{phoneHash,name,branchId,deletedAt:null},select:{id:true,poolStatus:true,status:true},take:2});
  if (matches.length>1 || matches.some(l=>l.poolStatus!=='PUBLIC' || l.status==='CONVERTED')) fail('PROSPECT_POOL_CONFLICT',422);
  const lead=matches[0] ?? (await new LeadService(db,{actorUserId:actor.userId},actor).createLead({
    name,phone,branchId,sourceDetail:table.name.slice(0,100)+' · '+reason,
  },undefined,tx)).lead;
  await tx.operationLog.create({data:{userId:actor.userId,action:'PROSPECT_TO_POOL',targetType:'COLLAB_RECORD',
    targetId:record.id,newValues:JSON.stringify({tableId:table.id,leadId:lead.id,reason,reused:!!matches.length})}});
}
