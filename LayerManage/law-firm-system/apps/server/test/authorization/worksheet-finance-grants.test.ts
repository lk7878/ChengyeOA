import assert from 'node:assert/strict';
import test from 'node:test';
import { standaloneFinancePermissions, worksheetNavigationGrants } from '../../app/application/collaboration/worksheet-business-grants';
import { defaultRule, TableRule } from '../../app/application/collaboration/worksheet-roles';
import type { AuthorizationContext } from '../../app/application/authorization/authorization-service';

const table = { source: 'PAYMENTS', inventoryKind: null };
const rule: TableRule = { ...defaultRule('MANAGER'), copy: false, remove: false,
  business: { permissions: ['payment.read', 'payment.create'], scopeIds: ['hq-and-children'] } };

test('finance actions use only explicit grants; editing a table does not imply confirming or voiding payments', () => {
  assert.deepEqual(standaloneFinancePermissions(table, rule), ['payment.read', 'payment.create']);
  assert.deepEqual(standaloneFinancePermissions(table, { ...rule, add: false }), ['payment.read']);
  assert.deepEqual(standaloneFinancePermissions(table, { ...rule, level: 'READER' }), ['payment.read']);
  assert.deepEqual(standaloneFinancePermissions(table, { ...rule, level: 'DENY' }), []);
  assert.deepEqual(standaloneFinancePermissions(table, { ...rule, business: {
    permissions: ['payment.read', 'payment.confirm', 'contract.read', 'data.bulk_export', 'refund.approve'], scopeIds: ['hq-and-children'],
  } }), ['payment.read', 'payment.confirm']);
  assert.deepEqual(standaloneFinancePermissions({ source: 'COSTS', inventoryKind: null }, {
    ...rule, business: { permissions: ['cost.read', 'cost.create', 'cost.delete'], scopeIds: ['hq-and-children'] },
  }), ['cost.read', 'cost.create']);
});

test('table-only row, view and field constraints never become standalone finance access', () => {
  for (const restricted of [
    { ...rule, rows: 'SELF' }, { ...rule, rows: 'DEPARTMENT' }, { ...rule, rows: 'SUBDEPARTMENTS' },
    { ...rule, rows: 'FILTER' }, { ...rule, viewIds: [] }, { ...rule, viewIds: ['view-1'] },
    ...['HIDDEN', 'MASK', 'READ'].map(mode => ({ ...rule, fields: { 'amount-field': mode } })),
  ] as TableRule[]) assert.deepEqual(standaloneFinancePermissions(table, restricted), []);
  assert.deepEqual(standaloneFinancePermissions({ source: 'CUSTOMERS', inventoryKind: null }, rule), []);
  assert.deepEqual(standaloneFinancePermissions({ ...table, inventoryKind: 'HR_EMPLOYEES' }, rule), []);
});

test('account navigation, APIs and notification recipients share exact stored finance scopes and active roles', async () => {
  const actor: AuthorizationContext = { userId: 'finance', employeeId: 'employee', isSystemSuperAdmin: false,
    isSystemAdmin: false, grants: [], permissionCodes: [], fieldRules: [], evaluatedAt: new Date() };
  const db = {
    worksheetRolePolicy: { findMany: async (query: { where: unknown }) => {
      assert.deepEqual(query.where, { table: { archived: false } });
      return [{ tableId: 'receipts', rules: { finance: rule, revoked: {
        ...rule, business: { permissions: ['payment.void'], scopeIds: ['ALL'] },
      } }, table: { ...table, originBaseId: null, base: { moduleSource: 'PAYMENTS' } } }];
    } },
    roleApplicationPolicy: { findMany: async () => [] },
    collabWorkspace: { findMany: async () => [] },
  } as unknown as Parameters<typeof worksheetNavigationGrants>[0];
  const loaded = await worksheetNavigationGrants(db, actor, ['finance']);
  assert.ok(loaded.permissionCodes.includes('payment.create'));
  assert.ok(!loaded.permissionCodes.includes('payment.void'));
  for (const code of ['payment.read', 'payment.create']) {
    assert.deepEqual(loaded.grants.filter(g => g.permissionCode === code).flatMap(g => g.scopeIds), ['hq-and-children']);
  }
  assert.deepEqual((await worksheetNavigationGrants(db, actor, [])).permissionCodes, []);
});
