import type { DataTable } from './types';
export const CASE_RELATION_TARGET = 'business:CASES';
export function relationTargets(tables: DataTable[], source: string | undefined, canReadCases: boolean) {
  return [
    ...tables.filter(t => !t.archived && t.source === 'CUSTOM' && !t.lifecycleKind).map(t => ({ value: t.id, label: t.name })),
    ...(canReadCases && !['PAYMENTS', 'INVOICES'].includes(source ?? '') ? [{ value: CASE_RELATION_TARGET, label: '案件管理（业务记录）' }] : []),
  ];
}
