import { HrPayrollBonusService } from '../application/performance/hr-payroll-bonus';
import { registerPayrollDisbursement } from '../application/performance/payroll-disbursement';
import { SettlementService } from '../application/performance/settlement-service';
import { PayrollVoidService } from '../application/performance/payroll-void';
import { Controller } from 'egg';
import { PayrollService, SavePayrollInput } from '../application/performance/payroll-service';
import { auditActor } from '../application/master-data/master-data-factory';
import { AuthorizationContext } from '../application/authorization/authorization-service';
import { assertExactKeys } from '../domain/master-data/master-data-validation';
import { CaseService } from '../application/case/case-service';

export default class BusinessIntegrationController extends Controller {
  private payroll() {
    return new PayrollService(
      this.ctx.prisma,
      auditActor(this.ctx),
      this.ctx.state.authorization as AuthorizationContext,
    );
  }
  private respond(data: unknown) {
    this.ctx.body = { code: 200, message: 'success', data };
  }
  async hrBonusCandidates() {
    this.respond(await new HrPayrollBonusService(this.ctx.prisma, this.ctx.state.authorization).candidates(this.ctx.params.id));
  }
  async hrBonusImport() {
    this.respond(await new HrPayrollBonusService(this.ctx.prisma, this.ctx.state.authorization).bind(this.ctx.params.id, this.ctx.request.body));
  }
  async hrBonusRelease() {
    this.respond(await new HrPayrollBonusService(this.ctx.prisma, this.ctx.state.authorization).release(this.ctx.params.id, this.ctx.request.body));
  }
  async payrollList() {
    assertExactKeys(this.ctx.query, ['page']);
    this.respond(await this.payroll().list(Number(this.ctx.query.page ?? 1)));
  }
  async payrollGet() {
    this.respond(await this.payroll().get(this.ctx.params.id));
  }
  async payrollSave() {
    this.respond(await this.payroll().save(this.ctx.request.body as SavePayrollInput, this.ctx.params.id));
  }
  async payrollChangePeriod() {
    this.respond(await this.payroll().changePeriod(this.ctx.params.id, this.ctx.request.body));
  }
  async payrollDelete() {
    this.respond(await this.payroll().remove(this.ctx.params.id, this.ctx.request.body));
  }
  private payrollVoid() {
    return new PayrollVoidService(this.ctx.prisma, this.ctx.state.authorization as AuthorizationContext);
  }
  async payrollVoidSubmit() {
    this.respond(await this.payrollVoid().submit(this.ctx.params.id, this.ctx.request.body));
  }
  async payrollVoidAssigned() {
    this.respond(await this.payrollVoid().assigned());
  }
  async payrollVoidDecision() {
    this.respond(await this.payrollVoid().decide(this.ctx.params.id, this.ctx.request.body));
  }
  async payrollRegisterDisbursement() {
    this.respond(await registerPayrollDisbursement(
      new SettlementService(this.ctx.prisma, this.ctx.state.authorization),
      this.ctx.params.id,
      this.ctx.request.body,
    ));
  }
  async bindCase() {
    this.respond(
      await new CaseService(
        this.ctx.prisma,
        auditActor(this.ctx),
        this.ctx.state.authorization as AuthorizationContext,
      ).bindFinanceContract(
        this.ctx.params.id,
        this.ctx.request.body as { contractId: string; version: number },
      ),
    );
  }
}
