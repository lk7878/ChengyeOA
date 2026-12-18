import { billingIdentity } from '../application/branches/scope';
import { ensureKnowledgeReviewers } from '../application/smart-case/knowledge-review-eligibility';
import { SmartCaseArchive } from '../application/smart-case/archive';
import { AuthorizationContextLoader } from '../application/authorization/authorization-context-loader';
import { Controller } from 'egg';
import { SmartCaseIdentity } from '../application/smart-case/identity';
import { buildCaseScopeWhere, requireCaseAccess } from '../application/case/case-scope';
import { AuthorizationService } from '../application/authorization/authorization-service';
export default class SmartCaseController extends Controller {
  private identity(){return new SmartCaseIdentity(this.ctx.prisma);}
  private respond(data:unknown){this.ctx.set('Cache-Control','no-store');this.ctx.body={code:200,data};}
  async entryConfig(){
    new AuthorizationService().requireAction(this.ctx.state.authorization,'menu.smart_case');
    const caseId=this.ctx.query.caseId;
    if(caseId)await requireCaseAccess(this.ctx.prisma,this.ctx.state.authorization,caseId,'case.read');
    const base=process.env.SMART_CASE_PUBLIC_URL;
    this.respond({url:base?new URL('/api/auth/start',base).href:null,homeUrl:base?new URL('/wb/',base).href:null,userId:this.ctx.state.user.userId});
  }
  async launch(){this.respond(await this.identity().issue(this.ctx.state.user,this.ctx.state.authorization,String(this.ctx.request.body?.challenge||'')));}
  async exchange(){this.respond(await this.identity().exchange(String(this.ctx.request.body?.code||''),this.ctx.get('x-smart-case-client'),String(this.ctx.request.body?.verifier||'')));}
  async me(){
    const user=await this.ctx.prisma.user.findUniqueOrThrow({where:{id:this.ctx.state.user.userId},select:{id:true,username:true,appearance:true,employee:{select:{name:true}}}});
    const a=this.ctx.state.authorization;
    const office=await billingIdentity(this.ctx.prisma,a.employeeId);
    this.respond({employeeId:a.employeeId,office,appearance:user.appearance,id:user.id,username:user.username,displayName:user.employee?.name||user.username,isSystemSuperAdmin:a.isSystemSuperAdmin,permissions:[...a.permissionCodes,...(office?.libraries??[]).map(id=>'branch.library:'+id)]});
  }
  async logout(){
    const token=/^Bearer (sc_[A-Za-z0-9_-]{43})$/.exec(this.ctx.get('authorization'))?.[1];
    if(!token)this.ctx.throw(401,'TOKEN_INVALID');
    await this.identity().revoke(token);this.respond({ok:true});
  }
  async ensureReviewers(){this.respond(await ensureKnowledgeReviewers(this.ctx.prisma,this.ctx.state.authorization,this.ctx.request.body?.userIds));}
  async directory(){
    if(!this.ctx.state.authorization.isSystemSuperAdmin)this.ctx.throw(403);
    const users=await this.ctx.prisma.user.findMany({where:{status:'ENABLED'},select:{id:true,username:true,employee:{select:{name:true}}}});
    const loader=new AuthorizationContextLoader(this.ctx.prisma);
    const items=[];
    for(const user of users){
      const auth=await loader.load(user.id);
      items.push({...user,smartCaseEligible:auth.permissionCodes.includes('menu.smart_case'),canReviewKnowledge:auth.permissionCodes.includes('knowledge.review')});
    }
    this.respond(items);
  }
  async cases(){const where=await buildCaseScopeWhere(this.ctx.prisma,this.ctx.state.authorization,'case.read');this.respond(await this.ctx.prisma.case.findMany({where,select:{id:true,caseNo:true,title:true,status:true,lawyer:{select:{id:true,name:true}}}}));}
  async archive(){this.respond(await new SmartCaseArchive(this.ctx.prisma,this.ctx.state.authorization).archive(this.ctx.request.body));}
  async caseDetail(){const row=await requireCaseAccess(this.ctx.prisma,this.ctx.state.authorization,this.ctx.params.id,'case.read');const lawyer=row.lawyerId?await this.ctx.prisma.employee.findUnique({where:{id:row.lawyerId},select:{id:true,name:true}}):null;this.respond({id:row.id,caseNo:row.caseNo,title:row.title,status:row.status,lawyer});}
}
