import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { canOpen, entries, findEntry, legacyRedirects, visibleEntries } from './catalog';
import type { AuthorizationSummary } from '../authorization/types';

const summary: AuthorizationSummary = {
  userId: 'u',
  employeeId: null,
  isSystemSuperAdmin: false,
  isSystemAdmin: false,
  permissions: [],
  menus: [],
  validUntil: null,
  evaluatedAt: new Date().toISOString(),
  fieldCapabilities: {},
};
test('removed inventory entries return to low-value supplies while its authorization is retained', () => {
  const items = findEntry('/inventory/items')!;
  expect(items.title).toBe('低值易耗品');
  expect(items.group).toBe('综合行政管理');
  expect(findEntry('/inventory/stocktakes')?.title).toBe('人力资源');
  expect(findEntry('/inventory/movements')?.title).toBe('行政事务');
  expect(canOpen(items, summary)).toBe(false);
  for (const section of ['customized-records', 'office-records', 'inbound', 'outbound']) {
    expect(findEntry('/inventory/' + section)).toBeUndefined();
    expect(legacyRedirects['/inventory/' + section]).toBe('/inventory/items');
  }
});
test('every live App route is catalogued or an explicit authentication/legacy/fallback route', () => {
  const app = readFileSync(resolve('src/App.tsx'), 'utf8');
  const routes = [...app.matchAll(/path="([^"]+)"/g)].map((match) => match[1]);
  for (const route of routes) {
    if (['/login', '/password-change', '*', '/inventory/*'].includes(route) || legacyRedirects[route])
      continue;
    expect(
      entries.some((entry) => entry.path === route),
      route,
    ).toBe(true);
  }
  for (const entry of entries)
    expect(routes.includes(entry.path) || entry.path.startsWith('/inventory'), entry.path).toBe(true);
  expect(new Set(entries.map((entry) => entry.path)).size).toBe(entries.length);
  const inventory = readFileSync(resolve('src/pages/Inventory/InventoryAnalyticsPage.tsx'), 'utf8');
  const titleDefinition = inventory.slice(
    inventory.indexOf('const titles:'),
    inventory.indexOf('const kindOptions'),
  );
  for (const route of entries.filter((entry) => entry.path.startsWith('/inventory/')))
    if (!['items', 'movements', 'stocktakes'].includes(route.path.split('/')[2]))
      expect(titleDefinition).toContain(route.path.split('/')[2]);
  for (const source of ['items', 'movements', 'stocktakes']) {
    expect(routes).toContain('/inventory/' + source + '/new');
    expect(routes).toContain('/inventory/' + source + '/:id');
  }
});
test('static pool/calendar/new paths take precedence over record details', () => {
  expect(findEntry('/leads/pool')?.title).toBe('公海池');
  expect(findEntry('/leads/pool/')?.title).toBe('公海池');
  expect(findEntry('/leads/calendar')?.title).toBe('到访日历');
  expect(findEntry('/contracts/new')?.required).toContain('contract.create');
  expect(findEntry('/leads/original-record-id')?.parent).toBe('/leads');
  expect(findEntry('/inventory/unknown')).toBeUndefined();
});
test('menus intersect read permissions; organization management retains its additional boundary', () => {
  const entry = findEntry('/org/tree')!;
  const allowed = {
    ...summary,
    menus: ['menu.organization_personnel', 'menu.organization'] as AuthorizationSummary['menus'],
    permissions: ['organization.read'] as AuthorizationSummary['permissions'],
  };
  expect(canOpen(entry, allowed)).toBe(false);
  expect(canOpen(entry, { ...allowed, isSystemSuperAdmin: true })).toBe(true);
  expect(canOpen(entry, { ...allowed, isSystemSuperAdmin: true, permissions: [] })).toBe(false);
  expect(canOpen(entry, { ...allowed, isSystemSuperAdmin: true, menus: ['menu.organization'] })).toBe(false);
  expect(
    canOpen(findEntry('/security/event-operations')!, { ...summary, menus: ['menu.event_operations'] }),
  ).toBe(false);
});
test('expired authorization and role names never grant destinations', () => {
  expect(visibleEntries(null)).toEqual([]);
  expect(visibleEntries({ ...summary, validUntil: '2000-01-01T00:00:00Z' })).toEqual([]);
  expect(
    canOpen(findEntry('/security/roles')!, { ...summary, permissions: ['SYSTEM_SUPER_ADMIN'] as never[] }),
  ).toBe(false);
});
test('finance compatibility requires a complete authorized pair', () => {
  const finance = findEntry('/finance')!;
  expect(canOpen(finance, { ...summary, menus: ['menu.payment'], permissions: ['refund.read'] })).toBe(false);
  expect(canOpen(finance, { ...summary, menus: ['menu.refund'], permissions: ['refund.read'] })).toBe(true);
});

test('HR navigation requires its own permission rather than inventory access',()=>{
 const hr=findEntry('/inventory/stocktakes')!;
 expect(canOpen(hr,{...summary,permissions:['inventory.read','menu.inventory']})).toBe(false);
 expect(canOpen(hr,{...summary,permissions:['hr.worksheet.read']})).toBe(true);
});

test('branding changes labels while every original global route remains unchanged',async()=>{
  const {areas}=await import('./catalog');
  expect(areas.slice(0,3).map(a=>[a.title,a.path])).toEqual([['承业中心','/'],['承业空间','/workspaces'],['承业协作','/apps']]);
  const {defaultMenu,menuTree}=await import('./menu-store');
  const defaults=defaultMenu();
  expect(defaults.some(n=>n.target==='/cases')).toBe(true);
  const filtered=menuTree(defaults,new Set(['/cases']));
  expect(filtered.flatMap(n=>n.children).map(n=>n.target)).toEqual(['/cases']);
  const service=readFileSync(resolve('../server/app/application/collaboration/navigation-menu.ts'),'utf8');
  for(const node of defaults.filter(n=>n.target))expect(service).toContain("'"+node.target+"'");
});

test('经营概览 requires its own grant for both discovery and direct navigation', () => {
  const entry = findEntry('/analytics/overview')!;
  expect(canOpen(entry, { ...summary, permissions: ['payment.read'] })).toBe(false);
  expect(visibleEntries(summary, 'analytics')).not.toContain(entry);
  expect(visibleEntries({ ...summary, permissions: ['analytics.overview.read'] }, 'analytics')).toContain(entry);
});
