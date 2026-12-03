import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';

export const payrollPermissions = {
  read: ['payroll.read', 'performance.read'],
  create: ['payroll.create', 'performance.create'],
  update: ['payroll.update', 'performance.update'],
} as const;

type PayrollAction = keyof typeof payrollPermissions;

function hasPayrollPermission(actor: AuthorizationContext, action: PayrollAction) {
  return payrollPermissions[action].some(code => actor.permissionCodes.includes(code));
}

export function requirePayrollPermission(actor: AuthorizationContext, action: PayrollAction) {
  if (!hasPayrollPermission(actor, action)) {
    new AuthorizationService().requireAction(actor, payrollPermissions[action][0]);
  }
}

export function canManagePayroll(actor: AuthorizationContext) {
  return hasPayrollPermission(actor, 'read') && hasPayrollPermission(actor, 'update') &&
    actor.permissionCodes.includes('approval.apply');
}

export function requirePayrollManagement(actor: AuthorizationContext) {
  requirePayrollPermission(actor, 'read');
  requirePayrollPermission(actor, 'update');
  new AuthorizationService().requireAction(actor, 'approval.apply');
}
