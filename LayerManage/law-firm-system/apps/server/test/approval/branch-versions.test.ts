import ExcelJS from 'exceljs';
import { branchPayrollTemplate } from '../../app/application/branches/payroll-template';
import { checkPayrollTotals } from '../../app/application/performance/payroll-workbook';
import { SettlementService } from '../../app/application/performance/settlement-service';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { BranchVersions } from '../../app/application/branches/versions';
import { BranchService } from '../../app/application/branches/service';
import type { Structure } from '../../app/application/branches/template';

test('总所结构生成草稿、审核发布、分所差异预览、批量开通与增量升级', async (t) => {
  const db = createTestPrisma();
  t.after(async () => {
    await clearTestApplicationData(db);
    await db.$disconnect();
  });
  await clearTestApplicationData(db);
  const root = await db.user.create({
    data: {
      username: 'test-admin',
      password: 'unused',
      userRoles: {
        create: { role: { create: { code: 'SYSTEM_SUPER_ADMIN', name: '系统超级管理员', type: 'SYSTEM' } } },
      },
    },
  });
  const actor = await new AuthorizationContextLoader(db).load(root.id);
  assert.throws(() => new BranchVersions(db, { ...actor, isSystemSuperAdmin: false }), /超级管理员/);
  const versions = new BranchVersions(db, actor),
    svc = new BranchService(db, actor);
  const org = async (name: string, isHeadquarters = false) => {
    const id = randomUUID();
    return db.organization.create({
      data: { id, name, isHeadquarters, type: 'BRANCH', path: '/' + id, code: id },
    });
  };
  const h = await org('模拟总所', true),
    a = await org('模拟贵阳'),
    b = await org('模拟分所乙'),
    c = await org('模拟分所丙');
  const deptId = randomUUID();
  const dept = await db.organization.create({
    data: {
      id: deptId,
      level: h.level + 1,
      name: '总所律师部',
      parentId: h.id,
      code: 'HQ-LAW',
      path: h.path + '/' + deptId,
      type: 'DEPARTMENT',
    },
  });
  const w = await db.collabWorkspace.create({
    data: { name: '总所', organizationId: dept.id, ownerId: root.id },
  });
  const base = await db.collabBase.create({
    data: { moduleSource: 'CASES', workspaceId: w.id, name: '总所案件' },
  });
  const table = await db.collabTable.create({
    data: {
      baseId: base.id,
      name: '登记',
      createdBy: root.id,
      source: 'CASES',
      fields: {
        create: [
          { name: '材料份数', type: 'NUMBER', defaultValue: 99999 },
          { name: '助理账号', type: 'USER', options: { userId: 'secret-user' } },
        ],
      },
    },
  });
  const extra = await db.collabTable.create({
    data: {
      baseId: base.id,
      name: '分所跟进表',
      createdBy: root.id,
      fields: {
        create: [
          { name: '周次', type: 'TEXT' },
          {
            name: '处理状态',
            type: 'SINGLE_SELECT',
            options: { choices: [{ id: 'hq-status-id', name: '已处理' }] },
          },
        ],
      },
    },
  });
  await db.collabRecord.create({
    data: {
      tableId: extra.id,
      createdBy: root.id,
      updatedBy: root.id,
      ownerId: root.id,
      values: { note: 'private-hq-row' },
    },
  });
  await db.casePayPolicy.create({
    data: { scopeId: 'personal', formula: '基数 * 0.65', fields: [], financeIds: [], basis: 'received' },
  });
  const page = await versions.catalog();
  assert.equal(page.draft.version, 3);
  assert.equal(page.draft.catalog.features.length, 2);
  assert.ok(page.draft.warnings.length);
  assert.doesNotMatch(JSON.stringify(page), /secret-user|99999|private-hq-row|hq-status-id/);
  const args = {
    title: '首次发布',
    keys: page.draft.catalog.features.map((f) => f.key),
    confirmed: true,
    performance: true,
    payroll: true,
    digest: page.draft.digest,
    defaults: { threshold: 5000, monthlyLimit: 800 },
  };
  await assert.rejects(versions.publish({ ...args, confirmed: false }));
  await db.collabField.create({ data: { tableId: table.id, name: '回访渠道', type: 'TEXT' } });
  await assert.rejects(versions.publish(args), /变化/);
  const draft = (await versions.catalog()).draft;
  await versions.publish({ ...args, digest: draft.digest });
  await assert.rejects(versions.publish({ ...args, digest: draft.digest }), /变化/);
  assert.equal((await versions.catalog()).draft.pending, false);
  await svc.install(a.id, { revision: 0, confirmed: true, target: 2 });
  const req = {
    version: 3,
    keys: args.keys,
    presets: ['performance', 'payroll', 'approval', 'smart'],
    targets: [a, b, h].map((o) => ({ id: o.id, digest: '' })),
  };
  const plan = await versions.batch(req, false);
  assert.deepEqual(
    plan.map((p) => p.blockers.length),
    [0, 0, 1],
    JSON.stringify(plan),
  );
  assert.equal(await db.branchProfile.count(), 1);
  const confirm = {
    ...req,
    confirmed: true,
    targets: plan.map((p) => ({ id: p.id, digest: 'digest' in p ? p.digest! : 'invalid' })),
  };
  const done = await versions.batch(confirm, true);
  assert.deepEqual(
    done.map((p) => p.applied),
    [true, true, false],
    JSON.stringify(done),
  );
  const branch = await svc.preview(a.id);
  const s = branch.structure as unknown as Structure;
  assert.equal(s.rollout!.version, 3);
  assert.equal(s.rollout!.payroll, true);
  assert.equal(branch.settings.threshold, 5000);
  assert.equal(await db.userRole.count(), 1);
  const employee = await db.employee.create({
    data: { employeeNo: 'T1', name: '虚拟律师', phone: '0', type: 'JUNIOR_LAWYER', entryDate: new Date(0) },
  });
  const position = await db.position.findFirstOrThrow({ where: { organizationId: s.departments['律师部'] } });
  await db.employeeAssignment.create({
    data: {
      organizationId: s.departments['律师部'],
      employeeId: employee.id,
      positionId: position.id,
      assignmentType: 'PRIMARY',
      startedAt: new Date(0),
    },
  });
  const user = await db.user.create({
    data: { username: 'qa-user', password: 'unused', employeeId: employee.id },
  });
  const ctx = await new AuthorizationContextLoader(db).load(user.id);
  await assert.rejects(branchPayrollTemplate(db, ctx, true), /无权/);
  ctx.permissionCodes.push('payroll.create', 'case.read');
  const file = await branchPayrollTemplate(db, ctx, true);
  assert.ok(Buffer.isBuffer(file));
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(file).buffer);
  const sheet = book.worksheets[0];
  sheet.getCell('A2').value = '0001';
  sheet.getCell('C2').value = 5000;
  sheet.getCell('D2').value = 720;
  sheet.getCell('E2').value = 80;
  sheet.getCell('G2').value = 40;
  checkPayrollTotals(book, true);
  assert.equal(sheet.getCell('F2').result, 5800);
  assert.equal(sheet.getCell('H2').result, 5760);
  const pay = new SettlementService(db, ctx);
  const policy = {
    mode: 'personal',
    employeeId: employee.id,
    memberDefaultsOnly: true,
    basis: 'received',
    version: 0,
    branchTemplateVersion: 3,
  };
  await assert.rejects(pay.policy({ ...policy, branchTemplateVersion: 4 }), /分所模板/);
  await pay.policy(policy);
  assert.equal(
    (await db.casePayPolicy.findUniqueOrThrow({ where: { employeeId: employee.id } })).formula,
    '基数 * 0.65',
  );
  await assert.rejects(pay.policy({ ...policy, version: 1 }), /分所模板/);
  const tables = await db.collabTable.findMany({
    where: { baseId: s.bases.CASES },
    include: { fields: true },
  });
  const cases = tables.find((t) => t.source === 'CASES')!;
  const number = cases.fields.find((f) => f.name === '材料份数')!;
  assert.equal(number.defaultValue, null);
  assert.ok(!cases.fields.some((f) => ['助理账号', '回访渠道'].includes(f.name)));
  const custom = tables.find((t) => t.name === '分所跟进表')!;
  assert.equal(await db.collabRecord.count({ where: { tableId: custom.id } }), 0);
  const opts = JSON.stringify(custom.fields.find((f) => f.name === '处理状态')!.options);
  assert.match(opts, /已处理/);
  assert.doesNotMatch(opts, /hq-status-id/);
  assert.ok((await versions.batch(req, false))[0].changes.length === 0);
  const local = await db.collabField.create({ data: { name: '回访渠道', type: 'TEXT', tableId: cases.id } });
  const newer = (await versions.catalog()).draft;
  const keys = newer.catalog.features.map((f) => f.key);
  await versions.publish({ ...args, digest: newer.digest, title: '新增渠道', keys });
  const step = { ...req, version: 4, keys, targets: [a, b].map((o) => ({ id: o.id, digest: '' })) };
  const preview = await versions.batch(step, false);
  assert.match(preview[0].blockers.join(' '), /重名/);
  const updated = await versions.batch(
    { ...step, targets: preview.map((p) => ({ id: p.id, digest: p.digest! })), confirmed: true },
    true,
  );
  assert.deepEqual(
    updated.map((x) => x.applied),
    [false, true],
  );
  assert.ok(await db.collabField.findUnique({ where: { id: local.id } }));
  assert.equal((await svc.preview(b.id)).edition, 4);
  assert.match((await versions.batch(req, false))[1].blockers.join(), /降级/);
  const historical = await versions.batch({ ...req, targets: [{ id: c.id, digest: '' }] }, false);
  assert.equal(historical[0].blockers.length, 0);
  assert.doesNotMatch(historical[0].changes.join(), /回访渠道/);
  const stale = await versions.batch(
    { ...req, confirmed: true, targets: [{ id: c.id, digest: 'stale' }] },
    true,
  );
  assert.match(stale[0].blockers.join(), /重新预览/);
  assert.equal(await db.branchProfile.count({ where: { organizationId: c.id } }), 0);
  await db.collabField.updateMany({
    where: { tableId: table.id, name: '材料份数' },
    data: { name: '材料总数' },
  });
  const rename = (await versions.catalog()).draft;
  await versions.publish({ ...args, keys, digest: rename.digest, title: '字段改名' });
  const retained = await versions.batch({ ...step, version: 5 }, false);
  assert.match(retained[1].blockers.join(), /定义发生变化/);
  assert.equal((await db.collabField.findUniqueOrThrow({ where: { id: number.id } })).name, '材料份数');
  assert.equal(await db.operationLog.count({ where: { action: 'BRANCH_TEMPLATE_PUBLISH' } }), 3);
});
