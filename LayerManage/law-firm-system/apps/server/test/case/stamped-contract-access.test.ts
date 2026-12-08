import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import CaseController from '../../app/controller/case';
import { CaseFileService } from '../../app/application/case/case-file-service';
import { CaseSealService } from '../../app/application/case/seal-service';
import type { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';

const db=createTestPrisma();
const originalCwd=process.cwd();
let directory:string;
const content=Buffer.from('%PDF-1.4\nsynthetic stamped contract\n%%EOF');
const actor=(userId:string):AuthorizationContext=>({userId,employeeId:null,isSystemAdmin:false,isSystemSuperAdmin:false,permissionCodes:[],grants:[],fieldRules:[],evaluatedAt:new Date()});
const service=(userId:string)=>new CaseFileService(db,{actorUserId:userId},actor(userId));
async function fixture(){
 const creator=await db.user.create({data:{username:randomUUID(),password:'unused'}});
 const sealer=await db.user.create({data:{username:randomUUID(),password:'unused'}});
 const stranger=await db.user.create({data:{username:randomUUID(),password:'unused'}});
 const customer=await db.customer.create({data:{customerNo:randomUUID(),name:'合成客户',phone:'0',phoneHash:'test',createdBy:creator.id}});
 const contract=await db.contract.create({data:{contractNo:randomUUID(),title:'合成合同',contractType:'FORMAL',customerId:customer.id,status:'SIGNED',createdBy:creator.id}});
 const row=await db.case.create({data:{caseNo:randomUUID(),title:'合成案件',caseType:'民事',customerId:customer.id,contractId:contract.id,status:'ACCEPTED',createdBy:creator.id}});
 const file=await db.caseFile.create({data:{caseId:row.id,fileName:'盖章合同.pdf',fileType:'application/pdf',filePath:randomUUID(),fileSize:content.length,category:'合同附件',uploadedBy:sealer.id}});
 await writeFile(path.join(directory,'var/storage/case-files',file.filePath),content);
 const seal=await db.caseSealRequest.create({data:{caseId:row.id,contractId:contract.id,registrationId:randomUUID(),assigneeId:sealer.id,submittedBy:creator.id,status:'STAMPED',snapshot:{},stampedFileIds:[file.id],stampedBy:sealer.id,stampedAt:new Date()}});
 return {creator,sealer,stranger,row,contract,file,seal};
}
async function viaController(userId:string,fileId:string,preview=false){
 const headers=new Map<string,string>();
 const ctx={prisma:db,state:{user:{userId},authorization:actor(userId)},params:{id:fileId},query:preview?{preview:'1'}:{},ip:'127.0.0.1',
  set:(name:string,value:string)=>headers.set(name,value),attachment(){},body:undefined as unknown,type:''};
 const controller=Object.assign(Object.create(CaseController.prototype),{ctx}) as CaseController;
 await controller.downloadFile();return {body:ctx.body,headers};
}
test.before(async()=>{
 directory=await mkdtemp(path.join(tmpdir(),'oa-stamped-contract-'));
 await mkdir(path.join(directory,'var/storage/case-files'),{recursive:true});process.chdir(directory);
});
test.beforeEach(async()=>clearTestApplicationData(db));
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();process.chdir(originalCwd);await rm(directory,{recursive:true,force:true});});

test('creator without general file permissions can preview and download a contract uploaded by the seal administrator',async()=>{
 const {creator,file}=await fixture();
 assert.equal((await service(creator.id).download(file.id)).base64,content.toString('base64'));
 const preview=await viaController(creator.id,file.id,true);
 assert.deepEqual(preview.body,content);assert.equal(preview.headers.get('X-OA-Preview'),'pdf');
 assert.equal(preview.headers.get('Cache-Control'),'private, no-store');
 const download=await viaController(creator.id,file.id);
 assert.equal((download.body as {data:{base64:string}}).data.base64,content.toString('base64'));
});
test('delivery is read-only and does not grant outsiders or uploaders generic access',async()=>{
 const {creator,sealer,stranger,row,file,seal}=await fixture();
 for(const viewer of [stranger,sealer]){
  await assert.rejects(viaController(viewer.id,file.id),{name:'AuthorizationError'});
  await assert.rejects(viaController(viewer.id,file.id,true),{name:'AuthorizationError'});
 }
 await assert.rejects(service(creator.id).upload(row.id,{fileName:'x.pdf',fileType:'application/pdf',base64:content.toString('base64')}),{name:'AuthorizationError'});
 await assert.rejects(service(creator.id).remove(file.id),{name:'AuthorizationError'});
 await assert.rejects(new CaseSealService(db,actor(creator.id)).changeAttachments(seal.id,{version:1,removeIds:[file.id],attachments:[],reason:'test'}));
});
test('ordinary attachments, retired files, and files from another case do not inherit the delivery permission',async()=>{
 const {creator,row,file,seal}=await fixture();
 const ordinary=await db.caseFile.create({data:{caseId:row.id,fileName:'普通附件.pdf',fileType:'application/pdf',filePath:randomUUID(),fileSize:content.length,category:'其他附件',uploadedBy:creator.id}});
 await assert.rejects(service(creator.id).download(ordinary.id),{name:'AuthorizationError'});
 await db.caseSealRequest.update({where:{id:seal.id},data:{stampedFileIds:[file.id,ordinary.id]}});
 await assert.rejects(service(creator.id).download(ordinary.id),{name:'AuthorizationError'});
 await db.caseFile.update({where:{id:file.id},data:{retiredAt:new Date()}});
 await assert.rejects(service(creator.id).download(file.id),{name:'AuthorizationError'});
 const other=await fixture();
 await db.caseSealRequest.update({where:{id:seal.id},data:{stampedFileIds:[other.file.id]}});
 await assert.rejects(service(creator.id).download(other.file.id),{name:'AuthorizationError'});
});
test('only active stamped deliveries qualify; deleted cases/contracts and recalled deliveries are denied',async()=>{
 const {creator,row,contract,file,seal}=await fixture();
 for(const status of ['PENDING','RECALLED','TEXT_RETURNED']){
  await db.caseSealRequest.update({where:{id:seal.id},data:{status}});
  await assert.rejects(service(creator.id).download(file.id),{name:'AuthorizationError'});
 }
 await db.caseSealRequest.update({where:{id:seal.id},data:{status:'STAMPED'}});
 await db.case.update({where:{id:row.id},data:{deletedAt:new Date()}});
 await assert.rejects(service(creator.id).download(file.id),{name:'AuthorizationError'});
 await db.case.update({where:{id:row.id},data:{deletedAt:null}});
 await db.contract.update({where:{id:contract.id},data:{deletedAt:new Date()}});
 await assert.rejects(service(creator.id).download(file.id),{name:'AuthorizationError'});
});
