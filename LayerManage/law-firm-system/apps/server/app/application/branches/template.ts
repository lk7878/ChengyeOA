import { randomUUID, createHash } from 'node:crypto';
import { Prisma, PrismaClient, Organization } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { reserveOrganizationSort } from '../master-data/organization-sort';
import { AuthorizationContext } from '../authorization/authorization-service';
import { DriveService } from '../collaboration/drive-service';
import { defaultRule, TableRule } from '../collaboration/worksheet-roles';
import { tableBusinessCapabilities } from '../collaboration/worksheet-business-grants';
import { enableStockLedgerTx } from '../../../scripts/maintenance/enable-stock-ledger';

export type Tx = Prisma.TransactionClient;
export const templates = [
  { version: 1, title: '基础组织、岗位与分所角色' },
  { version: 2, title: '独立业务工作表、库存与行政费用台账' },
];
export const latest = templates.at(-1)!.version;
export { lawyerTypes } from './scope';
export const posts: Record<string, [string, string, string]> = {
  director: [
    '主任办公室',
    '分所主任',
    'case.read customer.read contract.read payment.read cost.read menu.customer menu.contract menu.payment menu.cost',
  ],
  lawyer: [
    '律师部',
    '律师',
    'case.read case.create case.update case.file.read case.file.manage customer.read customer.create customer.update contract.read contract.create contract.submit menu.customer menu.contract',
  ],
  seal: ['行政部', '印章管理员', 'case.read case.seal.manage contract.read menu.contract'],
  reviewer: ['行政部', '行政主管', ''],
  front: [
    '行政部',
    '前台',
    'menu.inventory inventory.read inventory.manage inventory.inbound inventory.outbound inventory.stocktake',
  ],
  finance: [
    '财务部',
    '财务',
    'menu.payment menu.cost menu.invoice menu.refund payment.read payment.create payment.confirm cost.read cost.create cost.update invoice.read invoice.create refund.read payroll.read payroll.create payroll.update',
  ],
  hr: ['行政部', '人事', 'menu.employee employee.read performance.read performance.create performance.update'],
  sales: [
    '大数据中心',
    '客服',
    'menu.lead_crm lead.read lead.create lead.update customer.read customer.create menu.customer',
  ],
};
export const modules: Record<string, [string, string[], string[]]> = {
  INVENTORY_ITEMS: ['办公用品库存', ['front'], []],
  INVENTORY_MOVEMENTS: ['行政费用支出', [], ['finance', 'reviewer']],
  CASES: ['案件管理', ['lawyer'], ['director', 'seal']],
  CUSTOMERS: ['客户管理', ['lawyer', 'sales'], ['director']],
  CONTRACTS: ['合同管理', ['lawyer'], ['seal', 'director']],
  PAYMENTS: ['收款管理', ['finance'], ['director']],
  COSTS: ['财务成本台账', ['finance'], ['director']],
  INVOICES: ['开票管理', ['finance'], []],
  REFUNDS: ['退款管理', [], ['finance']],
  PERFORMANCES: ['人事考核', ['hr'], []],
};
export type Structure = {
  departments: Record<string, string>;
  roles: Record<string, string>;
  scope: string;
  self: string;
  root?: string;
  bases: Record<string, string>;
  expense?: string;
  rollout?: import('./catalog').Rollout;
};
export const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
export const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const prefix = (id: string) => 'BR_' + hash(id).slice(0, 12).toUpperCase();
export const roleId = (id: string, key: string) => 'branch:' + id + ':' + key;
export const permissions = (key: string) => [
  'approval.read',
  'approval.apply',
  'approval.process',
  ...posts[key][2].split(' ').filter(Boolean),
];

export async function organization(tx: Tx, id: string) {
  const org = await tx.organization.findFirst({
    where: { id, type: 'BRANCH', status: 'ENABLED', isHeadquarters: false },
  });
  check(org, '请选择启用中的分所，不可对总所执行初始化', 409);
  return org;
}
export async function createStructure(tx: Tx, org: Organization) {
  const s: Structure = { departments: {}, roles: {}, scope: randomUUID(), self: randomUUID(), bases: {} };
  await tx.dataScope.createMany({
    data: [
      {
        id: s.scope,
        name: org.name + ' · 本所',
        scopeType: 'BRANCH',
        organizationId: org.id,
        includeDescendants: true,
      },
      { id: s.self, name: org.name + ' · 仅本人', scopeType: 'SELF' },
    ],
  });
  await ensurePosts(tx, org, s);
  return s;
}
export async function ensurePosts(tx: Tx, org: Organization, s: Structure) {
  for (const [key, [name, title]] of Object.entries(posts)) {
    if (!s.departments[name]) {
      const same = await tx.organization.findMany({ where: { parentId: org.id, name } });
      check(
        same.length <= 1 && same.every((o) => o.type === 'DEPARTMENT' && o.status === 'ENABLED'),
        name + '存在重名、类型冲突或已停用，请先核对',
        409,
      );
      const id = same[0]?.id ?? randomUUID();
      if (!same.length)
        await tx.organization.create({
          data: {
            id,
            name,
            type: 'DEPARTMENT',
            parentId: org.id,
            path: org.path + '/' + id,
            level: org.level + 1,
            code: prefix(org.id) + '_' + key.toUpperCase(),
            sort: await reserveOrganizationSort(tx),
          },
        });
      s.departments[name] = id;
    }
    const orgId = s.departments[name];
    const candidates = await tx.position.findMany({
      where: { organizationId: orgId, deletedAt: null, name: title },
    });
    const standard = candidates.find((p) => p.code === 'STD_' + key.toUpperCase());
    const positions = standard ? [standard] : candidates;
    check(
      positions.length <= 1 && positions.every((p) => p.status === 'ENABLED'),
      title + '岗位冲突，请核对',
      409,
    );
    if (!positions.length)
      await tx.position.create({
        data: {
          organizationId: orgId,
          name: title,
          categoryCode: key === 'lawyer' ? 'LAWYER' : 'ADMIN',
          code: 'STD_' + key.toUpperCase(),
        },
      });
    const codes = permissions(key);
    const catalog = await tx.permission.findMany({ where: { code: { in: codes }, status: 'ENABLED' } });
    check(
      catalog.length === codes.length,
      '缺少可用权限 ' + codes.filter((c) => !catalog.some((p) => p.code === c)).join('、'),
      409,
    );
    const dataScopeId = ['lawyer', 'sales'].includes(key) ? s.self : s.scope;
    const existing = await tx.role.findUnique({
      where: { id: roleId(org.id, key) },
      include: { permissions: true, dataScopes: true },
    });
    if (existing) {
      check(
        s.roles[key] === existing.id && existing.status === 'ENABLED' && existing.type === 'BUSINESS',
        '岗位角色异常，请核对',
        409,
      );
      const missing = catalog.filter((p) => !existing.permissions.some((g) => g.permissionId === p.id));
      const scopes = [...new Set(catalog.map((p) => p.resource))].filter(
        (r) => !existing.dataScopes.some((d) => d.resource === r),
      );
      if (missing.length || scopes.length)
        await tx.role.update({
          where: { id: existing.id },
          data: {
            version: { increment: 1 },
            permissions: { create: missing.map((p) => ({ permissionId: p.id })) },
            dataScopes: { create: scopes.map((resource) => ({ resource, dataScopeId })) },
          },
        });
      continue;
    }
    const role = await tx.role.create({
      data: {
        id: roleId(org.id, key),
        name: org.name + ' · ' + title,
        code: prefix(org.id) + '_' + key.toUpperCase(),
        type: 'BUSINESS',
        permissions: { create: catalog.map((p) => ({ permissionId: p.id })) },
        dataScopes: {
          create: [...new Set(catalog.map((p) => p.resource))].map((resource) => ({ resource, dataScopeId })),
        },
      },
    });
    s.roles[key] = role.id;
  }
  return s;
}

// All queries, including the drive's reads before write(), share the outer serializable transaction.
class TemplateDrive extends DriveService {
  constructor(
    private tx: Tx,
    actor: AuthorizationContext,
  ) {
    super(tx as PrismaClient, actor);
  }
  protected override async write<T>(
    _key: unknown,
    _payload: unknown,
    callback: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return callback(this.tx);
  }
}
export async function createLedgers(
  tx: Tx,
  actor: AuthorizationContext,
  org: Organization,
  s: Structure,
  missingTables: string[] = [],
) {
  const drive = new TemplateDrive(tx, actor);
  const root = s.root
    ? { id: s.root }
    : await drive.createWorkspace({ organizationId: org.id, name: org.name + ' · 业务协作' }, randomUUID());
  s.root = root.id;
  for (const [source, [name, writers, readers]] of Object.entries(modules)) {
    if (s.bases[source] && !missingTables.includes(source)) continue;
    let added: string | undefined;
    if (s.bases[source]) {
      check(!source.startsWith('INVENTORY_'), '请先核对库存与行政台账', 409);
      const table = await drive.createTable(s.bases[source], { name: '业务记录', source }, randomUUID());
      added = table.id;
    } else {
      const w = await drive.provisionModuleWorkspace(root.id, { source }, randomUUID());
      check(
        await tx.collabWorkspace.count({ where: { id: w.id, organizationId: org.id, moduleParentId: root.id } }),
        '工作区归属异常',
        409,
      );
      const base = await drive.createDriveBase(
        w.id,
        { name, moduleSource: source, connectBusiness: source !== 'INVENTORY_ITEMS' },
        randomUUID(),
      );
      s.bases[source] = base.id;
      if (source === 'INVENTORY_MOVEMENTS') s.expense = base.tableId;
      if (source === 'INVENTORY_ITEMS') {
        for (const [kind, label] of Object.entries({
          INBOUND: '采购入库',
          OUTBOUND: '发放出库',
          REGISTER: '领用登记',
          STOCK: '库存',
          STOCKTAKE: '库存盘点',
          SUMMARY: '领用统计',
        })) {
          await drive.createTable(base.id, { name: label, template: 'OFFICE_' + kind }, randomUUID());
        }
        await enableStockLedgerTx(tx, base.id, actor.userId);
      }
    }
    const tables = await tx.collabTable.findMany({
      where: { baseId: s.bases[source], ...(added ? { id: added } : {}), archived: false },
    });
    for (const table of tables) {
      const rules: Record<string, TableRule> = {};
      const caps = tableBusinessCapabilities(table);
      for (const key of [...writers, ...readers]) {
        const edit = writers.includes(key);
        const rule = defaultRule(edit ? 'EDITOR' : 'READER');
        const scoped = permissions(key).filter((c) => Object.hasOwn(caps.permissionNames, c));
        rules[s.roles[key]] = {
          ...rule,
          remove: false,
          automate: false,
          copy: false,
          share: false,
          import: false,
          ...(scoped.length
            ? {
                business: {
                  permissions: scoped,
                  scopeIds: source.startsWith('INVENTORY_')
                    ? []
                    : [['sales', 'lawyer'].includes(key) ? s.self : s.scope],
                },
              }
            : {}),
        };
      }
      // New tables must not inherit unrelated organization-wide defaults or invitations.
      await tx.worksheetRolePolicy.upsert({
        where: { tableId: table.id },
        create: { tableId: table.id, rules: json(rules) },
        update: { rules: json(rules), invitations: {}, version: { increment: 1 } },
      });
    }
  }
}
