import type { CasePayPolicy } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { object, text } from '../collaboration/collaboration-policy';
import { D, decimal } from './settlement-calculation';

export const FIRM_POLICY = 'personal';
export const MEMBER_PERCENT_FORMULA = '可分配金额 * 个人提成比例 / 100';
export const FIRM_RULE_PERMISSION = 'performance.casePolicy.manage';

function optionalDecimal(value: unknown, label: string, isRate = false) {
  if (value === undefined || value === null || value === '') return null;
  const amount = decimal(value, label, isRate ? 4 : 2);
  check(amount.gte(0) && (!isRate || amount.lte(100)), label + '超出允许范围');
  return amount.toString();
}

export function policyTerms(raw: unknown, firm: boolean) {
  const input = object(raw);
  const distributionRate = optionalDecimal(input.distributionRate, '可分配比例', true);
  const minimumRate = firm ? optionalDecimal(input.minimumRate, '最低成员比例', true) : null;
  const maximumRate = firm ? optionalDecimal(input.maximumRate, '最高成员比例', true) : null;
  check(minimumRate === null || maximumRate === null || new D(minimumRate).lte(maximumRate), '最低比例不能超过最高比例');
  const adjustmentThreshold = firm ? optionalDecimal(input.adjustmentThreshold, '调整金额审核门槛') : null;
  const deductionCodes = input.deductionCodes ?? [];
  check(Array.isArray(deductionCodes) && deductionCodes.length <= 12, '最多可设置 12 个扣款项目');
  const codes = deductionCodes.map(value => text(value, 30));
  check(new Set(codes).size === codes.length, '扣款项目重复');
  const special = firm ? (input.specialDeductionCodes ?? []) : [];
  check(Array.isArray(special) && special.every(name => codes.includes(name)), '专项扣款必须属于律所扣款项目');
  return { distributionRate, minimumRate, maximumRate, adjustmentThreshold, deductionCodes: codes,
    specialDeductionCodes: [...new Set(special as string[])] };
}

export type RoutingAccounts = Pick<CasePayPolicy, 'financeIds' | 'directorId' | 'exceptionReviewerId'>;

export function effectiveRouting(policy: CasePayPolicy, firm: RoutingAccounts | null) {
  return policy.scopeId === FIRM_POLICY || policy.routingInherited ? firm : policy;
}

export function routingStatus(scopeId: string, routing: RoutingAccounts | null, enabled: ReadonlySet<string>) {
  const missing: string[] = [];
  if (!routing?.financeIds.some(id => enabled.has(id))) missing.push('启用的财务账号');
  if (!routing?.directorId || !enabled.has(routing.directorId)) missing.push('启用的工资审批主任');
  const scope = scopeId === FIRM_POLICY ? '律所基础授权' : '本结算范围的财务与审批授权';
  return { scopeId, message: missing.length ? scope + '缺少' + missing.join('及') + '。' : null };
}

export function planDeductions(raw: unknown, allowed: string[]) {
  const values = raw ?? [];
  check(Array.isArray(values) && values.length <= allowed.length, '扣款项目不在适用规则内');
  const used = new Set<string>();
  return values.map(value => {
    const input = object(value);
    const code = text(input.code, 30);
    check(allowed.includes(code) && !used.has(code), '扣款项目无效或重复');
    used.add(code);
    const amount = decimal(input.amount, '扣款金额');
    check(amount.gt(0), '扣款金额须大于零');
    return { code, amount: amount.toFixed(2), reason: text(input.reason, 300) };
  });
}

export function exceptionReasons(
  firm: ReturnType<typeof policyTerms>,
  lines: { rate: InstanceType<typeof D>; adjustment: InstanceType<typeof D> }[],
  deductions: ReturnType<typeof planDeductions>,
  monthlyCost: InstanceType<typeof D>,
  balance: InstanceType<typeof D>,
  basis: InstanceType<typeof D>,
  pool: InstanceType<typeof D>,
) {
  const reasons: string[] = [];
  const gross = deductions.reduce((total, deduction) => total.add(deduction.amount), pool.plus(monthlyCost));
  if (firm.distributionRate !== null && !gross.eq(basis.mul(firm.distributionRate).div(100).toDecimalPlaces(2))) {
    reasons.push('可分配比例偏离律所基础规则');
  }
  if (lines.some(line => (
    (firm.minimumRate !== null && line.rate.lt(firm.minimumRate)) ||
    (firm.maximumRate !== null && line.rate.gt(firm.maximumRate))
  ))) reasons.push('成员比例超出律所标准');
  const adjustment = lines.reduce((sum, line) => sum.add(line.adjustment.abs()), balance.plus(monthlyCost));
  if (firm.adjustmentThreshold !== null && adjustment.gt(firm.adjustmentThreshold)) reasons.push('调整金额超过律所审核门槛');
  for (const deduction of deductions) {
    if (firm.specialDeductionCodes.includes(deduction.code)) reasons.push('专项扣款 · ' + deduction.code);
  }
  return reasons;
}
