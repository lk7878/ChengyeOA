import { sealPrintContracts } from '../../app/application/case/seal-service';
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
  const fallback = (await versions.catalog()).draft.catalog.features.find((f) => f.builtIn)!;
  assert.equal(fallback.fields[0].name, '合同附件（打印）');
  const print = await db.collabField.create({
    data: {
      name: '合同附件（打印）',
      tableId: table.id,
      type: 'FILE',
      options: { helpText: '用于送审' },
      defaultValue: ['hq-private-file'],
    },
  });
  await db.collabAttachment.create({
    data: {
      id: 'hq-private-file',
      name: '总所私有.pdf',
      tableId: table.id,
      ownerId: root.id,
      mimeType: 'application/pdf',
      size: 100,
      storageKey: 'hq-secret-key',
    },
  });
  await db.collabExtension.create({
    data: {
      tableId: table.id,
      recordId: 'test-case',
      values: { [print.id]: ['hq-private-file'] },
      updatedBy: root.id,
    },
  });
  await db.collabTable.create({
    data: {
      baseId: base.id,
      source: 'INVOICES',
      name: '发票业务表',
      createdBy: root.id,
      fields: {
        create: [
          { name: '发票／收款凭证', type: 'FILE', required: true, options: { helpText: '上传凭证' } },
          { name: '特殊文档', type: 'FILE', options: { targetTableId: 'private-target' } },
          { name: '关联表', type: 'RELATION', options: { targetTableId: 'private-target' } },
        ],
      },
    },
  });
  const page = await versions.catalog();
  assert.equal(page.draft.version, 3);
  assert.equal(page.draft.catalog.features.length, 4);
  assert.equal(page.draft.catalog.features.filter((f) => f.builtIn).length, 1);
  assert.equal(page.draft.catalog.features.filter((f) => f.recommended).length, 1);
  assert.match(page.draft.warnings.join(), /人员或组织/);
  assert.match(page.draft.warnings.join(), /跨表关联/);
  assert.match(page.draft.warnings.join(), /附件含特殊配置/);
  assert.ok(page.draft.warnings.length);
  assert.doesNotMatch(
    JSON.stringify(page),
    /secret-user|99999|private-hq-row|hq-status-id|private-target|hq-private-file|总所私有|hq-secret-key/,
  );
  const args = {
    title: '首次发布',
    keys: page.draft.catalog.features.filter((f) => !f.builtIn).map((f) => f.key),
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
  const templated = (await svc.preview(a.id)).structure as unknown as Structure;
  const legacy = await db.collabTable.findFirstOrThrow({
    where: { baseId: templated.bases.CASES, source: 'CASES' },
  });
  const localPrint = await db.collabField.create({
    data: { tableId: legacy.id, name: '合同附件(打印)', type: 'FILE', options: { helpText: '分所独立说明' } },
  });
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
  assert.match(plan[1].changes.join(), /合同附件（打印）.*选填/);
  assert.match(plan[1].changes.join(), /发票／收款凭证.*必填/);
  assert.doesNotMatch(plan[0].changes.join(), /合同附件（打印）/);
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
  assert.equal(cases.fields.filter((f) => f.name.normalize('NFKC') === '合同附件(打印)').length, 1);
  assert.deepEqual(cases.fields.find((f) => f.id === localPrint.id)?.options, { helpText: '分所独立说明' });
  const bs = (await svc.preview(b.id)).structure as unknown as Structure;
  const bTable = await db.collabTable.findFirstOrThrow({
    where: { baseId: bs.bases.CASES, source: 'CASES' },
  });
  const field = await db.collabField.findFirstOrThrow({
    where: { tableId: bTable.id, name: '合同附件（打印）' },
  });
  assert.equal(field.type, 'FILE');
  assert.equal(field.required, false);
  assert.equal(field.defaultValue, null);
  assert.deepEqual(field.options, { helpText: '用于送审' });
  assert.notEqual(field.id, print.id);
  const voucher = await db.collabField.findFirstOrThrow({
    where: { table: { baseId: bs.bases.INVOICES, source: 'INVOICES' }, name: '发票／收款凭证' },
  });
  assert.equal(voucher.required, true);
  assert.equal(voucher.type, 'FILE');
  assert.equal(voucher.defaultValue, null);
  assert.deepEqual(voucher.options, { helpText: '上传凭证' });
  assert.equal(await db.collabAttachment.count(), 1);
  assert.deepEqual(await sealPrintContracts(db, bTable.id, 'test-case'), []);
  await db.collabAttachment.create({
    data: {
      id: 'local-file',
      name: '分所.pdf',
      tableId: bTable.id,
      ownerId: root.id,
      mimeType: 'application/pdf',
      size: 120,
      storageKey: 'local-key',
    },
  });
  await db.collabExtension.create({
    data: {
      tableId: bTable.id,
      recordId: 'test-case',
      values: { [field.id]: ['local-file', 'hq-private-file'] },
      updatedBy: root.id,
    },
  });
  assert.deepEqual(await sealPrintContracts(db, bTable.id, 'test-case'), [
    { id: 'local-file', fileName: '分所.pdf', worksheetId: bTable.id },
  ]);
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
  await db.collabField.update({ where: { id: print.id }, data: { options: { helpText: '新版总所说明' } } });
  await db.collabField.update({ where: { id: field.id }, data: { options: { helpText: '本所留存说明' } } });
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
  assert.deepEqual((await db.collabField.findUniqueOrThrow({ where: { id: field.id } })).options, {
    helpText: '本所留存说明',
  });
  assert.equal((await sealPrintContracts(db, bTable.id, 'test-case'))[0].id, 'local-file');
  await db.collabField.update({ where: { id: field.id }, data: { required: true } });
  assert.match((await versions.batch(step, false))[1].blockers.join(), /必填设置不一致/);
  await db.collabField.update({ where: { id: field.id }, data: { required: false } });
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
