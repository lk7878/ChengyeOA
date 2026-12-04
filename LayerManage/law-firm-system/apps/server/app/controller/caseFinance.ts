import { financeCaseChoices } from '../application/finance/finance-case-choices';
import { servePreview } from '../application/files/preview';
import { Controller } from 'egg';
import { financeContractChoices, FinanceContractPermission } from '../application/contract/payment-contract-choices';
import { check } from '../domain/workflow/schema';
import { assertExactKeys } from '../domain/master-data/master-data-validation';
import { CaseFinanceService } from '../application/finance/case-finance-service';
import { AuthorizationContextLoader } from '../application/authorization/authorization-context-loader';
import { correctLegacyCaseContractAmount } from '../application/contract/contract-amount-correction';
export default class CaseFinanceController extends Controller {
  private finance() { return new CaseFinanceService(this.ctx.prisma, this.ctx.state.authorization); }
  private respond(data: unknown) { this.ctx.body = { code: 200, message: 'success', data }; }
  async correctContractAmount() {
    const actor = await new AuthorizationContextLoader(this.ctx.prisma).load(this.ctx.state.authorization.userId);
    check(actor.isSystemSuperAdmin, '仅超级管理员可以补正历史合同金额', 403);
    const input = this.ctx.request.body;
    assertExactKeys(input, ['version', 'amount', 'reason']);
    this.respond(await correctLegacyCaseContractAmount(this.ctx.prisma, this.ctx.params.id, input,
      { origin: 'ADMIN', userId: actor.userId }));
  }
  async contracts() {
    const query = this.ctx.query;
    assertExactKeys(query, ['page', 'keyword', 'id', 'permission']);
    const permission = query.permission as FinanceContractPermission;
    check(['payment.read', 'payment.create', 'invoice.read', 'invoice.create'].includes(permission), '财务操作无效');
    const page = Number(query.page ?? 1);
    check(Number.isSafeInteger(page) && page > 0 && page <= 100000, '页码无效');
    check(!query.keyword || query.keyword.length <= 100, '搜索内容过长');
    check(!query.id || query.id.length <= 100, '合同标识无效');
    this.respond(await financeContractChoices(this.ctx.prisma, this.ctx.state.authorization,
      { page, keyword: (query.keyword || '').trim(), id: query.id || undefined }, permission));
  }
  async cases() {
    const q = this.ctx.query;
    assertExactKeys(q, ['page', 'keyword', 'id', 'permission']);
    const permission = q.permission as FinanceContractPermission;
    check(['payment.read', 'payment.create', 'invoice.read', 'invoice.create'].includes(permission), '财务操作无效');
    const page = Number(q.page ?? 1);
    check(Number.isSafeInteger(page) && page > 0 && page <= 100000, '页码无效');
    check(!q.keyword || q.keyword.length <= 100, '搜索内容过长');
    check(!q.id || q.id.length <= 100, '案件标识无效');
    this.respond(await financeCaseChoices(this.ctx.prisma, this.ctx.state.authorization, { page, keyword: (q.keyword || '').trim(), id: q.id || undefined }, permission));
  }
  async index() { this.respond(await this.finance().list(this.ctx.query)); }
  async detail() { this.respond(await this.finance().detail(this.ctx.params.id)); }
  async payment() { this.respond(await this.finance().createPayment(this.ctx.params.id, this.ctx.request.body)); }
  async requirement() { this.respond(await this.finance().changeRequirement(this.ctx.params.id, this.ctx.request.body)); }
  async invoice() { this.respond(await this.finance().invoice(this.ctx.params.id, this.ctx.request.body)); }
  async file() {
    const file = await this.finance().file(this.ctx.params.id, this.ctx.params.fileId);
    if (this.ctx.query?.preview === '1') return servePreview(this.ctx, file.name, file.buffer);
    this.ctx.set('Content-Type', 'application/octet-stream');
    this.ctx.set('X-Content-Type-Options', 'nosniff');
    this.ctx.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    this.ctx.set('Cache-Control', 'no-store');
    this.ctx.body = file.buffer;
  }
}
