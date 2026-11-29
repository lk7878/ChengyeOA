import { Controller } from 'egg';
import { CaseFinanceService } from '../application/finance/case-finance-service';
export default class CaseFinanceController extends Controller {
  private finance() { return new CaseFinanceService(this.ctx.prisma, this.ctx.state.authorization); }
  private respond(data: unknown) { this.ctx.body = { code: 200, message: 'success', data }; }
  async index() { this.respond(await this.finance().list(this.ctx.query)); }
  async detail() { this.respond(await this.finance().detail(this.ctx.params.id)); }
  async payment() { this.respond(await this.finance().createPayment(this.ctx.params.id, this.ctx.request.body)); }
  async invoice() { this.respond(await this.finance().invoice(this.ctx.params.id, this.ctx.request.body)); }
  async file() {
    const file = await this.finance().file(this.ctx.params.id, this.ctx.params.fileId);
    this.ctx.set('Content-Type', 'application/octet-stream');
    this.ctx.set('X-Content-Type-Options', 'nosniff');
    this.ctx.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    this.ctx.set('Cache-Control', 'no-store');
    this.ctx.body = file.buffer;
  }
}
