import { expect, test } from 'vitest';
import { CASE_RELATION_TARGET, relationTargets } from './relation-targets';
const rows = [
  { id: 'payment', name: '财务收款明细表', source: 'PAYMENTS' },
  { id: 'cases', name: '案件管理表', source: 'CASES' },
  { id: 'custom', name: '自定义表', source: 'CUSTOM' },
  { id: 'lifecycle', name: '流程表', source: 'CUSTOM', lifecycleKind: 'X' },
  { id: 'archived', name: '已停用', source: 'CUSTOM', archived: true },
].map(r => ({ position: 0, schemaVersion: 1, archived: false, ...r }));
test('financial fields offer supported custom targets and use the canonical case column', () => {
  expect(relationTargets(rows, 'PAYMENTS', true)).toEqual([{ value: 'custom', label: '自定义表' }]);
  expect(relationTargets(rows, 'INVOICES', true)).toEqual([{ value: 'custom', label: '自定义表' }]);
});
test('case business target is explicit and custom self links remain valid', () => {
  expect(relationTargets(rows, 'CUSTOM', true).map(r => r.value)).toEqual(['custom', CASE_RELATION_TARGET]);
  expect(relationTargets(rows, 'CUSTOM', false).map(r => r.value)).toEqual(['custom']);
});
