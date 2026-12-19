import { Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { isPrintContractField } from '../case/seal-service';
import { businessFields } from '../crm/workspace-business-table';
import { inventoryFields, officeInventoryKinds } from '../collaboration/inventory-worksheets';
import { expenseFields, expenseKind } from '../collaboration/administrative-expenses';
import { officeKinds, officeSchema } from '../office/office-schema';
import { FIRM_POLICY } from '../performance/settlement-policy-terms';
import { hash, latest, modules, permissions, posts, Tx } from './template';

export type Column = {
  key: string;
  name: string;
  type: string;
  required?: boolean;
  options: Prisma.InputJsonObject;
};
export type Feature = {
  key: string;
  label: string;
  source: string;
  table?: string;
  kind?: string;
  builtIn?: boolean;
  recommended?: boolean;
  fields: Column[];
};
export type Catalog = {
  standard: Record<string, string>;
  features: Feature[];
  performance?: { formula: string; fields: string[] };
};
export type Published = Catalog & { sourceDigest: string };
export type Rollout = {
  version: number;
  tables: Record<string, string>;
  fields: Record<string, string>;
  definitions?: Record<string, string>;
  performance?: Catalog['performance'];
  payroll?: boolean;
  defaults?: { monthlyLimit?: number; personalLimit?: number; threshold?: number };
};

// Canonicalize JSON because PostgreSQL jsonb can change object-key order.
export function fingerprint(value: unknown): string {
  return hash(
    JSON.stringify(value, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}

export function standardCatalog() {
  const definition: Record<string, string> = {};
  for (const [key, [, name]] of Object.entries(posts)) {
    definition['岗位与菜单 · ' + name] = fingerprint([posts[key], permissions(key)]);
  }
  for (const [source, [name]] of Object.entries(modules)) {
    const fields =
      source === 'INVENTORY_ITEMS'
        ? officeInventoryKinds.map(inventoryFields)
        : source === 'INVENTORY_MOVEMENTS'
          ? expenseFields()
          : businessFields(source);
    definition['业务表 · ' + name] = fingerprint([modules[source], fields]);
  }
  definition['申领与报销 · 行政审核、主任复核、可选总所复核'] = fingerprint([
    officeKinds.map((k) => officeSchema(k, 'reviewer')),
    'director',
    'hqReviewer',
  ]);
  return definition;
}

const basic = new Set([
  'TEXT',
  'LONG_TEXT',
  'NUMBER',
  'CURRENCY',
  'DATE',
  'DATETIME',
  'BOOLEAN',
  'SINGLE_SELECT',
  'MULTI_SELECT',
]);
// The seal workflow looks up this field in collab_extension, never by a businessKey.
export const printKey = hash(['CASES', 'print-contract']);
function printContract(): Feature {
  return {
    key: printKey,
    source: 'CASES',
    builtIn: true,
    label: '案件管理 / 合同附件（打印）',
    fields: [
      {
        key: printKey,
        name: '合同附件（打印）',
        type: 'FILE',
        required: false,
        options: { helpText: '合同双方确定后的送审电子版' },
      },
    ],
  };
}

function reviewReason(type: string) {
  switch (type) {
    case 'USER':
    case 'ORGANIZATION':
      return '人员或组织字段，请在分所重新配置';
    case 'RELATION':
      return '跨表关联，请在分所选择关联表';
    case 'FILE':
      return '附件含特殊配置，仅支持复制普通附件字段，请单独核对';
    case 'FORMULA':
      return '公式字段，请在分所核对引用列';
    default:
      return '其他特殊字段，请单独核对';
  }
}

function column(f: {
  id: string;
  type: string;
  name: string;
  options: Prisma.JsonValue;
  required: boolean;
}): Column | undefined {
  const o = f.options as Record<string, unknown> | null;
  if (f.type === 'FILE') {
    // Rebuild from a strict allowlist. Defaults, attachment IDs and access grants never travel.
    if (
      !o ||
      typeof o !== 'object' ||
      Array.isArray(o) ||
      Object.keys(o).some((k) => !['helpText', 'primary', 'defaultVisible'].includes(k))
    )
      return;
    const help = o.helpText;
    if (help !== undefined && (typeof help !== 'string' || help.length > 2000)) return;
    return {
      key: hash(['field', f.id]),
      type: 'FILE',
      name: f.name,
      required: f.required,
      options: typeof help === 'string' && help.trim() ? { helpText: help } : {},
    };
  }
  if (
    !basic.has(f.type) ||
    !o ||
    Object.keys(o).some(
      (k) => !['choices', 'datePrecision', 'helpText', 'primary', 'defaultVisible'].includes(k),
    )
  )
    return;
  const key = hash(['field', f.id]);
  const options: Record<string, Prisma.InputJsonValue> = {};
  if (o.datePrecision !== undefined) {
    if (
      f.type !== 'DATETIME' ||
      typeof o.datePrecision !== 'string' ||
      !['date', 'minute', 'second'].includes(o.datePrecision)
    )
      return;
    options.datePrecision = o.datePrecision;
  }
  if (f.type.endsWith('_SELECT')) {
    if (
      !Array.isArray(o.choices) ||
      !o.choices.length ||
      o.choices.length > 100 ||
      o.choices.some((c) => typeof c?.name !== 'string' || !c.name.trim() || c.name.length > 100)
    )
      return;
    options.choices = o.choices.map((c, i) => ({
      id: 'choice_' + hash([key, i, c.name]).slice(0, 16),
      name: c.name,
    }));
  }
  return { key, name: f.name, type: f.type, options };
}

export async function capture(tx: Tx) {
  const offices = await tx.organization.findMany({
    where: { type: 'BRANCH' },
    select: { id: true, isHeadquarters: true, status: true },
  });
  const officeIds = new Set(offices.map((o) => o.id));
  const headquarters = new Set(
    offices.filter((o) => o.isHeadquarters && o.status === 'ENABLED').map((o) => o.id),
  );
  const orgs = await tx.organization.findMany({
    where: { status: 'ENABLED' },
    select: { id: true, path: true },
  });
  check(headquarters.size === 1, '请先核对唯一启用的总所组织', 409);
  const ids = orgs
    .filter((o) => {
      const officesOnPath = o.path.split('/').filter((id) => officeIds.has(id));
      return officesOnPath.length === 1 && headquarters.has(officesOnPath[0]);
    })
    .map((o) => o.id);
  // Select structure only. Never fetch records, employee lists, invitations or default values.
  const tables = await tx.collabTable.findMany({
    where: {
      archived: false,
      lifecycleKind: null,
      followSupportKind: null,
      originBaseId: null,
      base: {
        workspace: { organizationId: { in: ids } },
        OR: [{ driveNode: { is: null } }, { driveNode: { deletedAt: null } }],
      },
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      name: true,
      source: true,
      inventoryKind: true,
      base: { select: { moduleSource: true } },
      fields: {
        where: { archived: false },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, type: true, options: true, required: true, archived: true },
      },
    },
  });
  const print = printContract();
  const features: Feature[] = [print];
  let matchedPrint = false;
  const warnings: string[] = [];
  for (const table of tables) {
    const source = table.source === 'CUSTOM' ? table.base.moduleSource : table.source;
    if (!source || !Object.hasOwn(modules, source)) continue;
    const kind = table.inventoryKind;
    if (
      kind &&
      !(source === 'INVENTORY_ITEMS' && officeInventoryKinds.some((k) => k === kind)) &&
      !(source === 'INVENTORY_MOVEMENTS' && kind === expenseKind)
    )
      continue;
    const custom = table.source === 'CUSTOM' && !kind;
    const fields: Column[] = [];
    const label = modules[source][0] + ' / ' + table.name;
    for (const f of table.fields) {
      const options = f.options as Record<string, unknown> | null;
      if (options?.businessKey || options?.inventoryKey) continue;
      const safe = column(f);
      if (!safe) {
        warnings.push(label + ' / ' + f.name + ' · ' + reviewReason(f.type));
        continue;
      }
      if (table.source === 'CASES' && isPrintContractField(f)) {
        if (matchedPrint)
          warnings.push(label + ' / ' + f.name + ' · 检测到多个打印合同字段，标准模板只保留一列，请核对');
        else {
          print.fields[0] = { ...safe, key: printKey, name: '合同附件（打印）' };
          matchedPrint = true;
        }
        continue;
      }
      fields.push(safe);
    }
    if (!fields.length) continue;
    if (custom) {
      features.push({ key: hash(['table', table.id]), source, label, table: table.name, fields });
    } else {
      for (const f of fields)
        features.push({
          key: f.key,
          source,
          ...(source === 'INVOICES' &&
          f.type === 'FILE' &&
          f.name.normalize('NFKC').trim() === '发票/收款凭证'
            ? { recommended: true }
            : {}),
          label: label + ' / ' + f.name,
          ...(kind ? { kind } : {}),
          fields: [f],
        });
    }
  }
  const policy = await tx.casePayPolicy.findUnique({
    where: { scopeId: FIRM_POLICY },
    select: { formula: true, fields: true },
  });
  const catalog: Catalog = { standard: standardCatalog(), features };
  if (policy && Array.isArray(policy.fields) && policy.fields.every((f) => typeof f === 'string')) {
    catalog.performance = { formula: policy.formula, fields: policy.fields as string[] };
  }
  const previous = await tx.branchTemplateRelease.findFirst({ orderBy: { version: 'desc' } });
  const old = previous?.manifest as unknown as Published | undefined;
  const version = (previous?.version ?? latest) + 1;
  const sourceDigest = fingerprint(catalog);
  const changes: string[] = [];
  const known = new Map(old?.features.map((f) => [f.key, f]));
  for (const [name, value] of Object.entries(catalog.standard)) {
    if (old?.standard[name] !== value) changes.push((old ? '已更新 ' : '标准配置 ') + name);
  }
  for (const feature of features) {
    const prior = known.get(feature.key);
    if (!prior || fingerprint(prior) !== fingerprint(feature))
      changes.push((prior ? '结构变化 ' : feature.builtIn ? '标准配置 ' : '可新增 ') + feature.label);
    known.delete(feature.key);
  }
  for (const feature of known.values()) changes.push('总所不再提供，保留分所已有内容 · ' + feature.label);
  if (fingerprint(old?.performance ?? null) !== fingerprint(catalog.performance ?? null))
    changes.push('律所案件绩效基础公式已变化');
  return {
    catalog,
    version,
    warnings,
    changes: old?.sourceDigest === sourceDigest ? [] : changes,
    sourceDigest,
    digest: fingerprint([version, sourceDigest]),
    pending: old?.sourceDigest !== sourceDigest,
  };
}

export function selected(keys: unknown, features: Feature[]) {
  check(
    Array.isArray(keys) && keys.every((k) => typeof k === 'string') && new Set(keys).size === keys.length,
    '请核对所选模板项目',
  );
  const available = new Set(features.map((f) => f.key));
  check(
    keys.every((k) => available.has(k)),
    '所选模板项目已变化，请重新核对',
    409,
  );
  return features.filter((f) => f.builtIn || keys.includes(f.key));
}
