import { PrismaClient, Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { AuthorizationContext } from '../authorization/authorization-service';
import { defaultRule } from '../collaboration/worksheet-roles';
import {
  capture,
  Feature,
  fingerprint,
  printKey,
  Published,
  Rollout,
  selected,
  standardCatalog,
} from './catalog';
import { inspect } from './maintenance';
import { audit, BranchService } from './service';
import {
  createLedgers,
  ensurePosts,
  json,
  latest,
  modules,
  organization,
  Structure,
  templates,
  Tx,
} from './template';

type Defaults = NonNullable<Rollout['defaults']>;
type Snapshot = Published & { defaults: Defaults; payroll: boolean };
type Options = { version: number; keys: string[]; presets: string[] };
type Target = { id: string; digest: string };
const supported = ['performance', 'payroll', 'smart', 'approval'];

function amounts(input: Defaults = {}) {
  const values: Defaults = {};
  for (const key of ['monthlyLimit', 'personalLimit', 'threshold'] as const) {
    const n = input[key];
    if (n == null) continue;
    check(
      typeof n === 'number' &&
        Number.isFinite(n) &&
        n > 0 &&
        n <= 1e8 &&
        new Prisma.Decimal(n).decimalPlaces() <= 2,
      '金额必须为正数且最多两位小数',
    );
    values[key] = n;
  }
  return values;
}

export class BranchVersions {
  private service: BranchService;
  constructor(
    private db: PrismaClient,
    private actor: AuthorizationContext,
  ) {
    this.service = new BranchService(db, actor);
  }
  async catalog() {
    return this.db.$transaction(
      async (tx) => {
        const draft = await capture(tx);
        const releases = await tx.branchTemplateRelease.findMany({ orderBy: { version: 'desc' } });
        const publishers = await tx.user.findMany({
          where: { id: { in: [...new Set(releases.map((r) => r.publishedBy))] } },
          select: { id: true, username: true },
        });
        const names = new Map(publishers.map((u) => [u.id, u.username]));
        return {
          draft,
          releases: [
            ...releases.map((r) => ({
              version: r.version,
              title: r.title,
              publishedAt: r.publishedAt,
              publisher: names.get(r.publishedBy),
              changes: r.changes,
              manifest: r.manifest,
            })),
            ...templates
              .slice()
              .reverse()
              .map((t) => ({ ...t, changes: [t.title] })),
          ],
        };
      },
      { isolationLevel: 'RepeatableRead', timeout: 30000 },
    );
  }

  async publish(input: {
    title: string;
    digest: string;
    keys: string[];
    confirmed: boolean;
    performance: boolean;
    payroll: boolean;
    defaults?: Defaults;
  }) {
    check(
      input?.confirmed === true &&
        typeof input.title === 'string' &&
        input.title.trim() &&
        input.title.length <= 80,
      '请确认版本名称和发布内容',
    );
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('branch-template-release',0))`;
        const draft = await capture(tx);
        check(input.digest === draft.digest, '总所配置或版本已变化，请重新核对草稿', 409);
        const features = selected(input.keys, draft.catalog.features);
        const manifest: Snapshot = {
          standard: draft.catalog.standard,
          features,
          sourceDigest: draft.sourceDigest,
          defaults: amounts(input.defaults),
          payroll: input.payroll === true,
          ...(input.performance === true && draft.catalog.performance
            ? { performance: draft.catalog.performance }
            : {}),
        };
        const prior = await tx.branchTemplateRelease.findFirst({ orderBy: { version: 'desc' } });
        const before = prior?.manifest as unknown as Snapshot | undefined;
        const digest = fingerprint(manifest);
        check(digest !== prior?.digest, '发布内容与当前版本一致', 409);
        const changes: string[] = [];
        for (const [label, value] of Object.entries(manifest.standard))
          if (before?.standard[label] !== value) changes.push(label);
        for (const f of features) {
          const old = before?.features.find((item) => item.key === f.key);
          if (!old || fingerprint(old) !== fingerprint(f)) changes.push((old ? '更新 ' : '新增 ') + f.label);
        }
        for (const f of before?.features ?? [])
          if (!features.some((x) => x.key === f.key)) changes.push('停止下发，保留已有内容 · ' + f.label);
        if (manifest.payroll !== !!before?.payroll)
          changes.push('工资表空白模板' + (manifest.payroll ? '可选' : '停止下发'));
        if (fingerprint(manifest.performance ?? null) !== fingerprint(before?.performance ?? null))
          changes.push('绩效基础公式配置变化');
        if (fingerprint(manifest.defaults) !== fingerprint(before?.defaults ?? {}))
          changes.push('审批或预算建议值变化');
        check(changes.length > 0, '没有可发布的变更，请选择新增项目或调整配置');
        const { version } = await tx.branchTemplateRelease.create({
          data: {
            version: draft.version,
            title: input.title.trim(),
            digest,
            manifest: json(manifest),
            changes,
            publishedBy: this.actor.userId,
          },
        });
        await audit(tx, this.actor.userId, String(version), 'BRANCH_TEMPLATE_PUBLISH', {
          version,
          digest,
          changes,
        });
        return { version };
      },
      { timeout: 30000 },
    );
  }

  async batch(input: Options & { targets: Target[]; confirmed?: boolean }, apply: boolean) {
    check(
      input &&
        Number.isInteger(input.version) &&
        input.version >= 1 &&
        Array.isArray(input.targets) &&
        input.targets.length > 0 &&
        input.targets.length <= 100 &&
        input.targets.every((t) => typeof t?.id === 'string' && t.id.length > 0 && t.id.length <= 100) &&
        new Set(input.targets.map((t) => t.id)).size === input.targets.length,
      '请核对版本及分所列表',
    );
    check(!apply || input.confirmed === true, '请先预览，再确认升级');
    check(
      Array.isArray(input.presets) && input.presets.every((k) => supported.includes(k)),
      '无效的可选配置',
    );
    const results = [];
    for (const target of input.targets) {
      try {
        const result = await this.db.$transaction((tx) => this.run(tx, target, input, apply), {
          isolationLevel: apply ? 'Serializable' : 'RepeatableRead',
          timeout: 60000,
        });
        results.push(result);
      } catch (e) {
        const reason =
          e instanceof Error && 'status' in e ? e.message : '操作未完成，请刷新配置，核对冲突后重试';
        results.push({ id: target.id, changes: [] as string[], blockers: [reason], applied: false });
      }
    }
    return results;
  }

  private async run(tx: Tx, target: Target, input: Options, apply: boolean) {
    const { id } = target;
    if (apply) await tx.$queryRaw`SELECT id FROM organization WHERE id=${id} FOR UPDATE`;
    const org = await organization(tx, id);
    const profile = await tx.branchProfile.findUnique({ where: { organizationId: id } });
    const prior = profile?.structure as unknown as Structure | undefined;
    const from = prior?.rollout?.version ?? profile?.template ?? 0;
    const version = input.version;
    check(version >= from, '不允许降级或覆盖较新版本', 409);
    const release =
      version > latest ? await tx.branchTemplateRelease.findUnique({ where: { version } }) : null;
    check(release || templates.some((t) => t.version === version), '目标版本尚未发布', 409);
    const snapshot = release?.manifest as unknown as Snapshot | undefined;
    if (snapshot)
      check(
        fingerprint(snapshot.standard) === fingerprint(standardCatalog()),
        '此版本依赖的标准结构已变化，请发布兼容版本',
        409,
      );
    const features = selected(input.keys, snapshot?.features ?? []);
    const plan = profile && version >= latest ? await inspect(tx, org, profile) : null;
    const blockers = [...(plan?.blockers ?? [])],
      changes = [...(plan?.changes ?? [])];
    if (!profile) {
      if (
        (await tx.officePolicy.count({ where: { organizationId: id } })) ||
        (await tx.collabWorkspace.count({ where: { organizationId: id, moduleParentId: null } }))
      )
        blockers.push('存在独立工作区或审批配置，请先核对归属');
      changes.push('建立或复用部门与岗位，配置本所角色及数据范围');
      if (version >= latest)
        changes.push(
          '新增独立工作区及标准业务表 · ' +
            Object.values(modules)
              .map((v) => v[0])
              .join('、'),
        );
    }
    const state: Rollout = structuredClone(prior?.rollout ?? { version, tables: {}, fields: {} });
    state.version = version;
    state.definitions ??= {};
    const proposed: Defaults = { ...state.defaults };
    if (input.presets.includes('approval') && snapshot?.defaults.threshold)
      proposed.threshold = snapshot.defaults.threshold;
    if (input.presets.includes('smart') && snapshot) {
      for (const k of ['monthlyLimit', 'personalLimit'] as const)
        if (snapshot.defaults[k]) proposed[k] = snapshot.defaults[k];
    }
    if (fingerprint(proposed) !== fingerprint(state.defaults ?? {})) {
      changes.push('更新审批或预算建议值，保留已保存的分所设置，需在岗位授权页确认');
      state.defaults = proposed;
    }
    if (
      input.presets.includes('performance') &&
      snapshot?.performance &&
      fingerprint(state.performance ?? null) !== fingerprint(snapshot.performance)
    ) {
      state.performance = snapshot.performance;
      changes.push('提供绩效公式供核对，不修改在用结算规则');
    }
    if (input.presets.includes('payroll') && snapshot?.payroll && !state.payroll) {
      state.payroll = true;
      changes.push('开通空白工资表模板下载');
    }
    const additions: { feature: Feature; tableId?: string; fields: Feature['fields'] }[] = [];
    const reserved = new Set<string>();
    for (const feature of features) {
      const baseId = prior?.bases[feature.source];
      const tables = baseId ? (plan?.tables.filter((t) => t.baseId === baseId) ?? []) : [];
      const linked = state.tables[feature.key];
      const table = feature.table
        ? tables.find((t) => t.id === linked)
        : tables.find(
            (t) =>
              !t.archived && (feature.kind ? t.inventoryKind === feature.kind : t.source === feature.source),
          );
      const slot = feature.source + '|' + feature.table;
      if (feature.table && !linked) {
        if (
          tables.some((t) => t.name === feature.table) ||
          reserved.has(slot) ||
          ['业务记录', '数据表'].includes(feature.table)
        ) {
          blockers.push(feature.label + ' 同名表已存在，保留原表');
          continue;
        }
        reserved.add(slot);
        changes.push('新建空表 ' + feature.label);
      } else if ((linked && !table) || table?.archived || (linked && table?.source !== 'CUSTOM')) {
        blockers.push(feature.label + ' 已移动、归档或变更类型');
        continue;
      }
      if (linked && table && table.name !== feature.table) {
        blockers.push(feature.label + ' 表名与已下发的分所表不同，请核对或取消勾选');
        continue;
      }
      const fields: Feature['fields'] = [];
      for (const field of feature.fields) {
        const ref = state.fields[field.key];
        if (field.key === printKey && table) {
          const local = table.fields.filter(
            (f) => !f.archived && f.name.normalize('NFKC').trim() === '合同附件(打印)',
          );
          if (
            local.length > 1 ||
            local.some(
              (f) =>
                f.type !== 'FILE' ||
                (f.options as Prisma.JsonObject | null)?.businessKey ||
                (ref && f.id !== ref),
            )
          ) {
            blockers.push(feature.label + ' 已有同名或类型不兼容的字段，请核对打印合同列');
            continue;
          }
          // A later change to the suggested help text must not replace local instructions or files.
          if (local.length === 1) {
            if (local[0].required !== field.required)
              blockers.push(feature.label + ' 必填设置不一致，保留分所设置，请先核对');
            continue;
          }
          if (ref && !local.length) {
            blockers.push(feature.label + ' 已更名或移除，请恢复打印合同列');
            continue;
          }
        }
        if (ref) {
          const old = table?.fields.find((f) => f.id === ref);
          if (!old || old.archived || old.type !== field.type)
            blockers.push(feature.label + ' / ' + field.name + ' 已归档、移除或类型冲突');
          else if (state.definitions[field.key] !== fingerprint(field)) {
            blockers.push(
              feature.label + ' / ' + field.name + ' 已下发的字段定义发生变化，保留原字段，请核对或取消勾选',
            );
          }
          continue;
        }
        const name = slot + '|' + (feature.kind ?? '') + '|' + field.name;
        if (reserved.has(name) || table?.fields.some((f) => f.name === field.name)) {
          blockers.push(feature.label + ' / ' + field.name + ' 与分所字段重名，保留原字段');
          continue;
        }
        if (
          feature.table &&
          table &&
          field.required &&
          (await tx.collabRecord.findFirst({
            where: { tableId: table.id, archived: false },
            select: { id: true },
          }))
        ) {
          blockers.push(feature.label + ' / ' + field.name + ' 为必填附件，已有记录需先补齐，暂不新增');
          continue;
        }
        reserved.add(name);
        fields.push(field);
        changes.push(
          field.type === 'FILE'
            ? '新增附件列 ' +
                (feature.table ? feature.label + ' / ' + field.name : feature.label) +
                (field.required ? '（必填）' : '（选填）') +
                '，不复制文件'
            : '新增字段 ' + feature.label + ' · ' + field.name + ' (' + field.type + ')',
        );
      }
      if (fields.length) additions.push({ feature, tableId: table?.id, fields });
    }
    if (version > from) changes.push('版本 ' + from + ' → ' + version);
    const digest = fingerprint([
      id,
      org.code,
      from,
      profile?.revision,
      version,
      release?.digest,
      plan?.digest,
      input.keys,
      input.presets,
      changes,
      blockers,
    ]);
    const result = { id, from, version, changes, blockers, digest, applied: false };
    if (!apply || blockers.length || !changes.length) return result;
    check(target.digest === digest, '配置已变化，请重新预览差异', 409);
    if (!profile || profile.template < latest) {
      await this.service.installTx(tx, id, {
        revision: profile?.revision ?? 0,
        target: Math.min(version, latest),
      });
    }
    const saved = await tx.branchProfile.findUniqueOrThrow({ where: { organizationId: id } });
    const s = saved.structure as unknown as Structure;
    if (plan && profile?.template === latest && plan.changes.length) {
      await ensurePosts(tx, org, s);
      await createLedgers(tx, this.actor, org, s, plan.missingTables);
      if (plan.fields.length) {
        await tx.collabField.createMany({ data: plan.fields });
        await tx.collabTable.updateMany({
          where: { id: { in: plan.fields.map((f) => f.tableId) } },
          data: { schemaVersion: { increment: 1 } },
        });
      }
    }
    for (const { feature, tableId, fields } of additions) {
      const baseId = s.bases[feature.source];
      let dest = tableId;
      if (!dest && feature.table) {
        const [, writers, readers] = modules[feature.source];
        const rules = Object.fromEntries(
          [...writers, ...readers].map((role) => [
            s.roles[role],
            {
              ...defaultRule(writers.includes(role) ? 'EDITOR' : 'READER'),
              rows: ['lawyer', 'sales'].includes(role) ? 'SELF' : 'ALL',
              remove: false,
              copy: false,
              automate: false,
              share: false,
              import: false,
            },
          ]),
        );
        const table = await tx.collabTable.create({
          data: {
            baseId,
            name: feature.table,
            createdBy: this.actor.userId,
            position: await tx.collabTable.count({ where: { baseId } }),
            views: { create: { name: '总表', ownerId: this.actor.userId, shared: true, isDefault: true } },
            rolePolicy: { create: { rules: json(rules) } },
          },
        });
        dest = state.tables[feature.key] = table.id;
      }
      if (!dest)
        dest = (
          await tx.collabTable.findFirstOrThrow({
            where: {
              baseId,
              archived: false,
              ...(feature.kind ? { inventoryKind: feature.kind } : { source: feature.source }),
            },
          })
        ).id;
      const existing = await tx.collabField.findMany({
        where: { tableId: dest },
        select: { position: true, name: true },
      });
      let position = Math.max(-1, ...existing.map((f) => f.position)) + 1;
      for (const field of fields) {
        check(!existing.some((f) => f.name === field.name), '字段重名，请保留分所自定义配置', 409);
        const created = await tx.collabField.create({
          data: {
            tableId: dest,
            name: field.name,
            type: field.type,
            options: json(field.options),
            position: position++,
            required: field.type === 'FILE' && field.required === true,
          },
        });
        state.fields[field.key] = created.id;
        state.definitions[field.key] = fingerprint(field);
      }
      await tx.collabTable.update({ where: { id: dest }, data: { schemaVersion: { increment: 1 } } });
    }
    if (release) s.rollout = state;
    if (release || profile?.template === latest)
      await tx.branchProfile.update({
        where: { organizationId: id },
        data: {
          structure: json(s),
          revision: { increment: 1 },
          updatedBy: this.actor.userId,
        },
      });
    await audit(tx, this.actor.userId, id, 'BRANCH_TEMPLATE_APPLY', { from, version, digest, changes });
    return { ...result, applied: true };
  }
}
