import type { FormField } from '../../domain/workflow/schema';

export const registrationRiskFields = [
  { key: 'riskAgencyRatio', intakeKey: 'riskAgencyRatio', label: '风险代理约定比例', type: 'text' },
  { key: 'riskAgencyTerms', intakeKey: 'paymentTerms', label: '风险代理费收费约定', type: 'textarea' },
] as const satisfies ReadonlyArray<FormField & { intakeKey: string }>;

export function usesRiskAgency(agency: unknown) {
  return agency === '半风险代理' || agency === '全风险代理';
}

export function registrationRiskValue(key: typeof registrationRiskFields[number]['key'], value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return '未填写';
  const text = String(value).trim();
  if (key === 'riskAgencyRatio') {
    return /^\d+(\.\d+)?$/.test(text)
      ? text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + '%' : '未填写';
  }
  return text || '未填写';
}
