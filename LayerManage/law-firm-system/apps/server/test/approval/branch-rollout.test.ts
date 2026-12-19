import type { Structure } from '../../app/application/branches/template';
import { CaseService } from '../../app/application/case/case-service';
import { CaseRegistrationService } from '../../app/application/case/registration-service';
import { CaseNumberingService } from '../../app/application/case/case-numbering';
import { requireCaseAccess } from '../../app/application/case/case-scope';
import { localApprovers } from '../../app/application/branches/route';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { randomUUID as key, createHmac, createDecipheriv, randomBytes } from 'node:crypto';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { BranchService } from '../../app/application/branches/service';
import { BranchReports } from '../../app/application/branches/reports';
import { billingIdentity } from '../../app/application/branches/scope';
import { StockService } from '../../app/application/inventory/stock-service';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { OfficeService } from '../../app/application/office/office-service';
import { CostService } from '../../app/application/finance/cost-service';
const db = createTestPrisma();
const auth = (id: string) => new AuthorizationContextLoader(db).load(id);
const workflow = async (id: string) => new WorkflowService(db, await auth(id));
async function act(uid: string, id: string, action: string, extra: Record<string, unknown> = {}) {
  const i = await db.workflowInstance.findUniqueOrThrow({ where: { id } });
  return (await workflow(uid)).act(
    id,
    { version: i.version, action, ...extra } as Parameters<WorkflowService['act']>[1],
    key(),
  );
}
const request = (workflowId: string) => db.officeRequest.findUniqueOrThrow({ where: { workflowId } });
async function office(name: string, isHeadquarters = false) {
  const id = key();
  return db.organization.create({
    data: { id, name, isHeadquarters, type: 'BRANCH', path: '/' + id, code: key() },
  });
}
async function user(organizationId: string, name: string, type = 'ADMIN') {
  const employee = await db.employee.create({
    data: { employeeNo: key(), name, phone: '000', type, status: 'FORMAL', entryDate: new Date('2020-01-01') },
  });
  const position = await db.position.create({
    data: { organizationId, name, categoryCode: 'ADMIN', code: key() },
  });
  await db.employeeAssignment.create({
    data: {
      organizationId,
      employeeId: employee.id,
      positionId: position.id,
      assignmentType: 'PRIMARY',
      startedAt: new Date('2020-01-01'),
    },
  });
  return (
    await db.user.create({ data: { username: 'virtual-' + key(), employeeId: employee.id, password: 'unused' } })
  ).id;
}
test('分所开通、分岗、库存、审批、付款、智慧办案月结与调离', async (t) => {
  const oldKey = process.env.MFA_ENCRYPTION_KEY_V1;
  process.env.MFA_ENCRYPTION_KEY_V1 = randomBytes(32).toString('base64');
  const old = process.env.SMART_CASE_CLIENT_SECRET;
  process.env.SMART_CASE_CLIENT_SECRET = key();
  t.after(async () => {
    if (oldKey === undefined) delete process.env.MFA_ENCRYPTION_KEY_V1;
    else process.env.MFA_ENCRYPTION_KEY_V1 = oldKey;
    if (old === undefined) delete process.env.SMART_CASE_CLIENT_SECRET;
    else process.env.SMART_CASE_CLIENT_SECRET = old;
    await clearTestApplicationData(db);
    await db.$disconnect();
  });
  await clearTestApplicationData(db);
  const hq = await office('模拟总所', true),
    a = await office('模拟甲所'),
    b = await office('模拟乙所');
  const dept = key();
  await db.organization.create({
    data: {
      id: dept,
      name: '律师部',
      type: 'DEPARTMENT',
      parentId: a.id,
      level: a.level + 1,
      path: a.path + '/' + dept,
      code: key(),
    },
  });
  const root = await user(hq.id, '管理员'),
    central = await user(hq.id, '总所复核员');
  await db.userRole.create({
    data: {
      user: { connect: { id: root } },
      role: { create: { name: 'root', code: 'SYSTEM_SUPER_ADMIN', type: 'SYSTEM' } },
    },
  });
  const permissions = async (codes: string[]) => ({
    create: (await db.permission.findMany({ where: { code: { in: codes } } })).map((p) => ({
      permissionId: p.id,
    })),
  });
  await db.role.create({
    data: {
      name: '智慧办案使用者',
      code: 'SMART_CASE_USER',
      type: 'BUSINESS',
      permissions: await permissions(['menu.smart_case']),
    },
  });
  await db.userRole.create({
    data: {
      user: { connect: { id: central } },
      role: {
        create: {
          name: '复核',
          code: 'HQ_REVIEW',
          type: 'BUSINESS',
          permissions: await permissions(['approval.read', 'approval.process']),
        },
      },
    },
  });
  const admin = await auth(root),
    svc = new BranchService(db, admin);
  assert.equal((await svc.list()).branches.length, 2);
  for (const name of ['丙', '丁', '戊']) {
    const other = await office('模拟' + name + '所');
    await svc.install(other.id, { confirmed: true, target: 2, revision: 0 });
    const result = await svc.preview(other.id);
    assert.equal(result.people.length, 0);
    assert.equal(result.template, 2);
  }
  assert.equal((await svc.list()).branches.length, 5);
  await assert.rejects(svc.install(hq.id, { confirmed: true, target: 2, revision: 0 }));
  const install = async (id: string, target: number, revision: number) =>
    svc.install(id, { confirmed: true, target, revision });
  await install(a.id, 1, 0);
  assert.equal((await install(a.id, 1, 0)).repeated, true);
  await assert.rejects(install(a.id, 2, 0));
  await install(a.id, 2, 1);
  await install(b.id, 2, 0);
  assert.equal((await install(a.id, 2, 2)).repeated, true);
  async function setup(id: string, lawyerOrg: string) {
    const p = await svc.preview(id);
    const { departments, bases } = p.structure as unknown as Structure;
    assert.equal(departments['律师部'], lawyerOrg || departments['律师部']);
    const lawyer = await user(departments['律师部'], '律师', 'LAWYER'),
      front = await user(departments['行政部'], '前台'),
      reviewer = await user(id, '审核'),
      director = await user(id, '主任'),
      finance = await user(id, '财务');
    const seal = await user(id, '印章');
    const members = {
      seal: [seal],
      lawyer: [lawyer],
      smart: [lawyer],
      front: [front],
      reviewer: [reviewer],
      director: [director],
      finance: [finance],
    };
    const input = {
      revision: p.revision,
      confirmed: true,
      members,
      libraries: ['common', id],
      personalLimit: 20,
      monthlyLimit: 100,
      threshold: 200,
      hqReviewer: central,
    };
    await assert.rejects(svc.configure(id, { ...input, members: { ...members, smart: [front] } }), /律师/);
    await assert.rejects(svc.configure(id, { ...input, members: { ...members, finance: [central] } }), /主职/);
    await svc.configure(id, input);
    await assert.rejects(svc.configure(id, input), /刷新/);
    assert.equal((await svc.preview(id)).warnings.length, 0);
    return {
      seal,
      lawyer,
      front,
      reviewer,
      director,
      finance,
      cases: bases.CASES,
      base: bases.INVENTORY_ITEMS,
      input,
    };
  }
  const trial = await office('模拟试运行分所');
  await new CaseNumberingService(db, admin).save({
    version: 0,
    prefix: 'CY',
    digits: 6,
    effectiveAt: new Date().toISOString(),
    branches: [
      { organizationId: a.id, code: 'AA' },
      { organizationId: b.id, code: 'BB' },
      { organizationId: trial.id, code: 'TT' },
    ],
  });
  const A = await setup(a.id, dept),
    B = await setup(b.id, '');
  assert.equal(await db.branchProfile.count(), 5);
  assert.equal(await db.collabBase.count(), 50);
  await assert.rejects(
    svc.configure(a.id, { ...A.input, revision: 3, members: { ...A.input.members, finance: [A.front] } }),
    /分岗/,
  );
  const lawyer = await auth(A.lawyer),
    front = await auth(A.front),
    finance = await auth(A.finance);
  assert.equal(lawyer.permissionCodes.includes('menu.smart_case'), true);
  assert.equal(front.permissionCodes.includes('menu.smart_case'), false);
  assert.throws(() => new BranchService(db, front));
  assert.deepEqual((await billingIdentity(db, lawyer.employeeId))?.libraries, ['common', a.id].sort());
  assert.deepEqual(await localApprovers(db, A.lawyer, [A.director, B.director, central]), [A.director]);
  const table = await db.collabTable.findFirstOrThrow({ where: { baseId: A.cases, source: 'CASES' } });
  const customer = await db.customer.create({
    data: {
      name: '虚拟客户',
      customerNo: key(),
      phone: '000',
      phoneHash: 'seed',
      status: 'SIGNED',
      createdBy: A.lawyer,
    },
  });
  const cases = new CaseService(db, { actorUserId: A.lawyer }, lawyer);
  const draft = {
    branchId: dept,
    worksheetId: table.id,
    caseType: '民事',
    customerId: customer.id,
    lawyerId: lawyer.employeeId!,
    intakeData: { contractSigning: '无需签署' },
  };
  await assert.rejects(cases.createCase({ ...draft, branchId: b.id }));
  const c = await cases.createCase(draft);
  assert.ok(c.caseNo.includes('AA'));
  await requireCaseAccess(db, lawyer, c.id, 'case.read');
  await assert.rejects(requireCaseAccess(db, await auth(B.lawyer), c.id, 'case.read'));
  await assert.rejects(requireCaseAccess(db, await auth(B.director), c.id, 'case.read'));
  const registration = await new CaseRegistrationService(db, lawyer).detail(table.id, c.id);
  assert.deepEqual(
    registration.reviewers.map((r) => r.id),
    [A.director],
  );
  assert.deepEqual(
    registration.sealReviewers.map((r) => r.id),
    [A.seal],
  );
  assert.equal(registration.canSubmit, true);
  const submitter = new CaseRegistrationService(db, lawyer);
  await assert.rejects(
    submitter.submit(table.id, c.id, { version: registration.version, reviewerId: B.director }),
  );
  const approval = await submitter.submit(table.id, c.id, {
    version: registration.version,
    reviewerId: A.director,
  });
  await act(A.director, approval.workflowInstanceId, 'APPROVE');
  assert.equal((await db.caseRegistration.findFirstOrThrow({ where: { caseId: c.id } })).status, 'APPROVED');
  const stock = new StockService(db, front);
  assert.equal(await stock.canIssue(A.base), true);
  assert.equal(await stock.canIssue(B.base), false);
  await assert.rejects(stock.list(B.base));
  const item = await stock.createItem(A.base, { name: '虚拟纸张', specification: 'A4', unit: '包' });
  const now = new Date().toISOString();
  const receipt = await stock.create(
    A.base,
    {
      kind: 'RECEIPT',
      occurredAt: now,
      reason: '模拟采购',
      supplier: '模拟供应商',
      lines: [{ itemId: item.id, quantity: 12, price: 20 }],
    },
    key(),
  );
  const wf = await workflow(A.front),
    voucher = await wf.upload('合成.pdf', Buffer.from('%PDF-1.4 synthetic'));
  const org = (await db.employeeAssignment.findFirstOrThrow({ where: { employeeId: front.employeeId! } }))
    .organizationId;
  const claim = await wf.startOffice(
    {
      kind: 'REIMBURSEMENT',
      organizationId: org,
      content: {
        reason: '采购',
        receiptNo: receipt.number,
        date: now.slice(0, 10),
        category: '办公费',
        amount: 240,
        payee: '虚拟',
        bank: '虚拟银行',
        account: 'test-only',
        vouchers: [voucher.id],
      },
    },
    key(),
  );
  await assert.rejects(act(B.reviewer, claim.id, 'APPROVE', { values: { approvedAmount: 240 } }));
  await assert.rejects(
    act(A.reviewer, claim.id, 'APPROVE', { values: { approvedAmount: 240 }, nextApproverIds: [B.director] }),
    /固定/,
  );
  await act(A.reviewer, claim.id, 'APPROVE', { values: { approvedAmount: 240 } });
  await act(A.director, claim.id, 'APPROVE');
  assert.equal(await db.costEntry.count(), 0);
  await act(central, claim.id, 'APPROVE');
  const r = await request(claim.id);
  assert.equal(String(r.approvedAmount), '240');
  const proof = await (await workflow(A.finance)).upload('虚拟付款.pdf', Buffer.from('%PDF-1.4 synthetic'));
  const pay = {
    version: r.version,
    occurredAt: new Date().toISOString(),
    amount: 240,
    method: '模拟登记',
    account: 'test-only',
    proofIds: [proof.id],
  };
  await assert.rejects(new OfficeService(db, await auth(B.finance)).execute(r.id, pay, key()));
  await new OfficeService(db, finance).execute(r.id, pay, key());
  const supply = await (
    await workflow(A.lawyer)
  ).startOffice(
    {
      kind: 'OFFICE_SUPPLIES',
      organizationId: dept,
      content: {
        reason: '测试领用',
        lines: [{ itemCode: item.code, item: item.name, spec: 'A4', unit: '包', quantity: 3 }],
      },
    },
    key(),
  );
  await act(A.reviewer, supply.id, 'APPROVE');
  const order = await request(supply.id);
  await new OfficeService(db, front).execute(
    order.id,
    { version: order.version, occurredAt: new Date().toISOString(), quantities: { '0': 3 } },
    key(),
  );
  const count = await stock.create(
    A.base,
    {
      kind: 'COUNT',
      occurredAt: new Date().toISOString(),
      reason: '模拟损耗',
      lines: [{ itemId: item.id, actual: 8 }],
    },
    key(),
  );
  await assert.rejects(
    new StockService(db, await auth(B.reviewer)).review(count.id, {
      version: 1,
      action: 'APPROVE',
      note: '越权',
    }),
  );
  await new StockService(db, await auth(A.reviewer)).review(count.id, {
    version: 1,
    action: 'APPROVE',
    note: '属实',
  });
  assert.equal(String((await stock.list(A.base)).items[0].stock), '8');
  const smallVoucher = await wf.upload('模拟出行.pdf', Buffer.from('%PDF-1.4 synthetic travel'));
  const small = await wf.startOffice(
    {
      kind: 'REIMBURSEMENT',
      organizationId: org,
      content: {
        reason: '出行',
        date: now.slice(0, 10),
        category: '交通费',
        amount: 50,
        payee: '虚拟',
        bank: '虚拟银行',
        account: 'test-only',
        vouchers: [smallVoucher.id],
      },
    },
    key(),
  );
  await act(A.reviewer, small.id, 'RETURN', { returnNode: 'start', remark: '补充说明' });
  await assert.rejects(act(A.front, small.id, 'RESUBMIT', { values: { amount: 201 } }), /变更金额/);
  await act(A.front, small.id, 'RESUBMIT', { values: { reason: '出行补充' } });
  await act(A.reviewer, small.id, 'APPROVE', { values: { approvedAmount: 50 } });
  await act(A.director, small.id, 'APPROVE');
  assert.equal((await request(small.id)).status, 'APPROVED');
  const reports = new BranchReports(db, admin),
    local = new BranchReports(db, finance);
  const month = '2024-03';
  const summary = {
    id: a.id,
    amount: '12.30',
    pending: 0,
    calls: 1,
    tasks: 1,
    users: [{ id: A.lawyer, amount: '12.30', pending: 0, calls: 1, tasks: 1 }],
  };
  const payload = {
    month,
    generatedAt: '2024-04-02T00:00:00Z',
    offices: [summary],
    unassigned: { id: '', amount: '0.00', pending: 0, calls: 0, tasks: 0 },
  };
  const sign = () => ({
    payload,
    signature: createHmac('sha256', process.env.SMART_CASE_CLIENT_SECRET!)
      .update('branch-statement:v1:' + JSON.stringify(payload))
      .digest('hex'),
  });
  await assert.rejects(reports.ingest({ ...sign(), signature: '0'.repeat(64) }));
  summary.pending = 1;
  await reports.ingest(sign());
  const pending = (await local.report(month))[0].ai!;
  await assert.rejects(local.book(a.id, { month, digest: pending.digest!, confirmed: true }));
  summary.pending = 0;
  payload.generatedAt = '2024-04-03T00:00:00Z';
  await reports.ingest(sign());
  await reports.ingest(sign());
  const rows = await local.report(month);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, a.id);
  assert.equal(rows[0].ai?.canBook, true);
  const book = { month, digest: rows[0].ai!.digest!, confirmed: true };
  await assert.rejects(new BranchReports(db, await auth(B.finance)).book(a.id, book));
  const entry = await local.book(a.id, book);
  assert.equal((await local.book(a.id, book)).repeated, true);
  assert.equal(String((await local.report(month))[0].cost), '12.3');
  const cost = new CostService(db, { actorUserId: A.finance }, finance);
  assert.ok(await cost.getCostEntry(entry.costId));
  await assert.rejects(cost.deleteCostEntry(entry.costId));
  summary.amount = '13.00';
  await assert.rejects(reports.ingest(sign()));
  assert.equal(await db.costEntry.count(), 3);
  await svc.configure(a.id, {
    ...A.input,
    revision: A.input.revision + 1,
    members: { ...A.input.members, smart: [] },
  });
  assert.equal((await auth(A.lawyer)).permissionCodes.includes('menu.smart_case'), false);
  await svc.configure(a.id, { ...A.input, revision: A.input.revision + 2 });
  await db.employeeAssignment.updateMany({
    where: { employeeId: lawyer.employeeId! },
    data: { endedAt: new Date() },
  });
  const former = await auth(A.lawyer);
  assert.equal(former.permissionCodes.includes('menu.smart_case'), false);
  assert.equal(former.permissionCodes.includes('case.read'), false);
  await t.test('已有案件、财务记录或账单禁止重置，不能操作总所', async () => {
    await assert.rejects(svc.resetPreview(hq.id));
    const plan = await svc.resetPreview(a.id);
    assert.ok(plan.blockers.includes('存在案件') && plan.blockers.includes('存在财务成本'));
    await assert.rejects(svc.maintain(a.id, 'reset', { ...plan, confirmed: true }), /案件/);
  });
  await install(trial.id, 2, 0);
  const T = await setup(trial.id, '');
  const read = () => svc.preview(trial.id);
  const initial = await read();
  const branchA = await db.branchProfile.findUniqueOrThrow({ where: { organizationId: a.id } });
  const ts = initial.structure as unknown as Structure;
  const ct = await db.collabTable.findFirstOrThrow({ where: { baseId: T.cases, source: 'CASES' } });
  const data = await db.collabRecord.create({
    data: { tableId: ts.expense!, createdBy: root, updatedBy: root, ownerId: root, values: { note: '测试费用' } },
  });
  await t.test('检查与增量更新保留自定义列、业务记录和人员，重复执行无变化', async () => {
    const clean = await svc.updates(trial.id);
    assert.deepEqual(clean.blockers, []);
    assert.deepEqual(clean.changes, []);
    const untouched = await db.collabTable.findFirstOrThrow({ where: { baseId: ts.bases.CUSTOMERS } });
    await db.collabTable.update({ where: { id: untouched.id }, data: { name: '留存工作表', source: 'CUSTOM' } });
    const f = await db.collabField.findFirstOrThrow({ where: { tableId: ct.id } });
    await db.collabField.delete({ where: { id: f.id } });
    const custom = await db.collabField.create({ data: { tableId: ct.id, name: '本所自定义', type: 'TEXT' } });
    await db.rolePermission.deleteMany({
      where: { roleId: ts.roles.finance, permission: { code: 'cost.read' } },
    });
    const plan = await svc.updates(trial.id);
    assert.ok(plan.changes.some((v) => v.includes('新增业务记录表')));
    assert.ok(plan.changes.some((v) => v.includes(f.name)));
    assert.ok(plan.changes.some((v) => v.includes('cost.read')));
    await assert.rejects(svc.maintain(trial.id, 'upgrade', { ...clean, confirmed: true }), /差异/);
    await svc.maintain(trial.id, 'upgrade', { ...plan, confirmed: true });
    assert.equal(await db.collabTable.count({ where: { baseId: ts.bases.CUSTOMERS, source: 'CUSTOMERS' } }), 1);
    assert.equal((await db.collabTable.findUniqueOrThrow({ where: { id: untouched.id } })).name, '留存工作表');
    assert.deepEqual((await read()).settings, initial.settings);
    assert.deepEqual(await db.collabRecord.findUnique({ where: { id: data.id } }), data);
    assert.deepEqual(await db.collabField.findUnique({ where: { id: custom.id } }), custom);
    const again = await svc.updates(trial.id);
    assert.deepEqual(again.changes, []);
    assert.equal((await svc.maintain(trial.id, 'upgrade', { ...again, confirmed: true })).repeated, true);
  });
  await t.test('重置需二次确认、影响范围稳定，先备份、再重建，保留人员与其他分所', async () => {
    assert.equal(initial.mode, 'TRIAL');
    const stock = new StockService(db, await auth(T.front));
    await stock.createItem(T.base, { name: '虚拟固体胶', specification: '10g', unit: '支' });
    const plan = await svc.resetPreview(trial.id);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.summary.items, 1);
    await assert.rejects(svc.maintain(trial.id, 'reset', { ...plan, confirmed: true, code: 'wrong' }), /编码/);
    await assert.rejects(svc.maintain(trial.id, 'reset', { ...plan, confirmed: true, expires: 1 }), /过期/);
    await db.collabRecord.update({ where: { id: data.id }, data: { values: { note: '新测试费用' } } });
    await assert.rejects(svc.maintain(trial.id, 'reset', { ...plan, confirmed: true }), /影响范围/);
    assert.equal(await db.branchBackup.count(), 0);
    const original = await db.collabBase.findUniqueOrThrow({ where: { id: T.base } });
    const conflict = await db.collabBase.create({
      data: { workspaceId: original.workspaceId, name: '试运行归档-' + original.id },
    });
    const fail = { ...(await svc.resetPreview(trial.id)), confirmed: true };
    await assert.rejects(svc.maintain(trial.id, 'reset', fail), { code: 'P2002' });
    assert.equal(await db.branchBackup.count(), 0);
    assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: data.id } })).archived, false);
    assert.deepEqual((await read()).settings, initial.settings);
    await db.collabBase.delete({ where: { id: conflict.id } });
    const execute = { ...(await svc.resetPreview(trial.id)), confirmed: true };
    const result = await svc.maintain(trial.id, 'reset', execute);
    const backup = await db.branchBackup.findUniqueOrThrow({ where: { id: result.backupId } });
    assert.equal(backup.organizationId, trial.id);
    assert.ok(!Buffer.from(backup.ciphertext).includes('新测试费用'));
    const packed = Buffer.from(backup.ciphertext);
    const k = createHmac('sha256', Buffer.from(process.env.MFA_ENCRYPTION_KEY_V1!, 'base64'))
      .update('chengye-oa:branch:backup:v1')
      .digest();
    const dec = createDecipheriv('aes-256-gcm', k, packed.subarray(0, 12));
    dec.setAAD(Buffer.from(backup.id));
    dec.setAuthTag(packed.subarray(12, 28));
    const before = JSON.parse(
      gunzipSync(Buffer.concat([dec.update(packed.subarray(28)), dec.final()])).toString(),
    );
    assert.equal(before.records.find((r: { id: string }) => r.id === data.id).values.note, '新测试费用');
    assert.deepEqual(before.profile.settings, initial.settings);
    assert.equal(before.inventory[0].name, '虚拟固体胶');
    await assert.rejects(svc.maintain(trial.id, 'reset', execute), /刷新/);
    const fresh = await read();
    assert.equal(fresh.people.length, initial.people.length);
    assert.deepEqual(fresh.settings, {});
    assert.notEqual((fresh.structure as unknown as Structure).bases.INVENTORY_ITEMS, T.base);
    assert.equal(
      await db.inventoryItem.count({ where: { baseId: (fresh.structure as unknown as Structure).bases.INVENTORY_ITEMS } }),
      0,
    );
    assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: data.id } })).archived, true);
    assert.equal((await auth(T.front)).permissionCodes.includes('inventory.manage'), false);
    await assert.rejects(stock.list(T.base));
    assert.deepEqual(await db.branchProfile.findUnique({ where: { organizationId: a.id } }), branchA);
    assert.deepEqual((await svc.updates(trial.id)).changes, []);
  });
  await t.test('正式运营只允许增量维护，禁止重置', async () => {
    const fresh = await read();
    await svc.configure(trial.id, { ...T.input, revision: fresh.revision });
    const plan = await svc.resetPreview(trial.id);
    await svc.maintain(trial.id, 'activate', { confirmed: true, revision: plan.revision, code: trial.code });
    const live = await read();
    assert.equal(live.mode, 'LIVE');
    await assert.rejects(svc.resetPreview(trial.id), /正式运营/);
    await assert.rejects(
      svc.maintain(trial.id, 'reset', { ...plan, confirmed: true, revision: live.revision }),
      /正式运营/,
    );
    assert.deepEqual((await svc.updates(trial.id)).changes, []);
  });
});
