import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import ExcelJS from 'exceljs';
import mm from 'egg-mock';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { createApiSession } from '../helpers/auth-session';

process.env.EGG_TYPESCRIPT = 'true';
const app = mm.app(), db = createTestPrisma();
const evidence: Record<string, unknown> = { environment: 'isolated test database', steps: [], fixtures: [] };
const steps = evidence.steps as unknown[], fixtures = evidence.fixtures as unknown[];
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
test.before(async () => { await app.ready(); await clearTestApplicationData(db); });
test.after(async () => {
  await clearTestApplicationData(db);
  evidence.cleaned = true;
  if (process.env.HR_ACCEPTANCE_REPORT) writeFileSync(process.env.HR_ACCEPTANCE_REPORT, JSON.stringify(evidence, null, 2));
  await app.close(); await db.$disconnect(); await mm.restore();
});

async function person(name: string, permissions: string[]) {
  const user = await db.user.create({ data: { username: `hr-acceptance-${name}-${randomUUID()}`, password: 'not-used' } });
  const role = await db.role.create({ data: { name, code: randomUUID(), type: 'BUSINESS', permissions: { create: permissions.map(code => ({ permission: { connect: { code } } })) } } });
  for (const resource of new Set(permissions.map(p => p.split('.')[0]))) {
    const scope = await db.dataScope.create({ data: { name: `acceptance-${resource}`, scopeType: 'ALL', includeDescendants: false } });
    await db.roleDataScope.create({ data: { roleId: role.id, resource, dataScopeId: scope.id } });
  }
  await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
  fixtures.push({ type: 'user', id: user.id, role: name });
  return { id: user.id, token: (await createApiSession(db, user.id)).token };
}

async function workbook(bytes: Buffer) {
  const book = new ExcelJS.Workbook(); await book.xlsx.load(Uint8Array.from(bytes).buffer);
  return [2, 3, 4].map(index => {
    const row = book.worksheets[0].getRow(index);
    return { employeeNo: row.getCell(1).text, other: row.getCell(5).value, gross: row.getCell(6).result ?? row.getCell(6).value, net: row.getCell(8).result ?? row.getCell(8).value };
  });
}

test('HTTP acceptance: HR confirmation, exact persisted wages, duplicate import protection, independent approval and idempotent payout registration', async () => {
  const hr = await person('人事', ['employee.read', 'performance.read', 'performance.create', 'performance.confirm']);
  const finance = await person('财务', ['payroll.read', 'payroll.create', 'payroll.update', 'approval.read', 'approval.apply']);
  const stranger = await person('其他财务', ['payroll.read', 'payroll.create', 'payroll.update', 'approval.read', 'approval.apply']);
  const reviewer = await person('审批人', ['approval.read', 'approval.process']);
  const designer = await person('流程配置', ['approval.read', 'approval.manage']);
  const employees = await Promise.all(['T001', 'T002', 'T003'].map(employeeNo => db.employee.create({ data: { employeeNo, name: `合成员工${employeeNo}`, phone: '0', type: 'PARTNER', status: 'FORMAL', entryDate: new Date('2020-01-01') } })));
  fixtures.push(...employees.map(e => ({ type: 'employee', id: e.id, employeeNo: e.employeeNo })));
  const ids: string[] = [];
  for (const [index, amount, period] of [[0, '250.10', '2026-11'], [0, '0.20', '2026-10'], [1, '100.00', '2026-11']] as const) {
    const created = (await app.httpRequest().post('/api/v1/performances').set(auth(hr.token)).send({ employeeId: employees[index].id, period, type: 'MONTHLY', bonus: amount, score: '90', kpiData: '{}', idempotencyKey: randomUUID() }).expect(200)).body.data;
    ids.push(created.id); fixtures.push({ type: 'performance', id: created.id });
    const bonusInput = { version: created.version, payPeriod: '2026-12', financeUserId: finance.id };
    await app.httpRequest().post(`/api/v1/performances/${created.id}/confirm-bonus`).set(auth(hr.token)).send(bonusInput).expect(409);
    await app.httpRequest().post(`/api/v1/performances/${created.id}/confirm-bonus`).set(auth(finance.token)).send(bonusInput).expect(403);
    const confirmed = (await app.httpRequest().post(`/api/v1/performances/${created.id}/confirm`).set(auth(hr.token)).send({ version: created.version }).expect(200)).body.data;
    const input = { ...bonusInput, version: confirmed.version };
    await app.httpRequest().post(`/api/v1/performances/${created.id}/confirm-bonus`).set(auth(hr.token)).send(input).expect(200);
    await app.httpRequest().post(`/api/v1/performances/${created.id}/confirm-bonus`).set(auth(hr.token)).send(input).expect(200);
  }
  assert.equal(await db.hrPayrollBonus.count(), 3);
  steps.push({ stage: 'HR confirmation', awards: 3, repeatConfirmationDuplicates: 0, financeConfirmation: '403', beforeAssessmentConfirmation: '409' });
  const options = (await app.httpRequest().get('/api/v1/performances/bonus-finance-options').set(auth(hr.token)).expect(200)).body.data;
  assert.ok(options.some((o: { id: string }) => o.id === finance.id));
  await app.httpRequest().get('/api/v1/performances/bonus-finance-options').set(auth(finance.token)).expect(403);

  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('验收工资');
  sheet.addRow(['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资']);
  sheet.addRow(['T001', '合成员工一', 1500, 800, 500, { formula: 'C2+D2+E2', result: 2000 }, 10, { formula: 'F2-G2', result: 1990 }]);
  sheet.addRow(['T002', '合成员工二', 1000, 840, 0, { formula: 'SUM(C3:E3)', result: 1000 }, 25.55, { formula: 'F3-G3', result: 974.45 }]);
  sheet.addRow(['T003', '无奖金对照', 1000, 0, 50, 1050, 0, 1050]);
  const originalBytes = Buffer.from(await book.xlsx.writeBuffer());
  async function makeBatch(title: string) {
    const file = (await app.httpRequest().post('/api/v1/approval-files').set(auth(finance.token)).attach('file', originalBytes, '合成工资.xlsx').expect(200)).body.data;
    const batch = (await app.httpRequest().post('/api/v1/payroll-batches').set(auth(finance.token)).send({ title, period: '2026-12', attachmentId: file.id }).expect(200)).body.data;
    fixtures.push({ type: 'payrollBatch', id: batch.id, sourceAttachmentId: file.id }); return batch;
  }
  const batch = await makeBatch('人事奖金端到端验收');
  const path = `/api/v1/payroll-batches/${batch.id}`;
  const getBatch = async () => (await app.httpRequest().get(path).set(auth(finance.token)).expect(200)).body.data;
  async function download(id: string, purpose = 'DOWNLOAD') {
    const result = (await app.httpRequest().get(`/api/v1/approval-files/${id}?purpose=${purpose}`).set(auth(finance.token)).expect(200)).body.data;
    return Buffer.from(result.base64, 'base64');
  }
  const candidates = (await app.httpRequest().get(path + '/hr-bonuses').set(auth(finance.token)).expect(200)).body.data;
  assert.deepEqual(candidates.map((r: { performanceId: string }) => r.performanceId).sort(), [...ids].sort());
  await app.httpRequest().get(path + '/hr-bonuses').set(auth(stranger.token)).expect(409);
  await app.httpRequest().post(path + '/hr-bonuses').send({ version: 1, ids }).expect(401);
  await Promise.all([1, 2].map(() => app.httpRequest().post(path + '/hr-bonuses').set(auth(finance.token)).send({ version: 1, ids }).expect(200)));
  const imported = await getBatch(), importedBytes = await download(imported.attachmentId);
  const expected = [{ employeeNo: 'T001', other: 750.3, gross: 3050.3, net: 3040.3 }, { employeeNo: 'T002', other: 100, gross: 1940, net: 1914.45 }, { employeeNo: 'T003', other: 50, gross: 1050, net: 1050 }];
  assert.deepEqual(await workbook(importedBytes), expected);
  assert.deepEqual(await workbook(await download(imported.attachmentId, 'PREVIEW')), expected);
  assert.equal(hash(await download(batch.attachmentId)), hash(originalBytes));
  assert.equal(imported.version, 2); assert.equal(imported.hrBonuses.length, 3);
  assert.equal(await db.operationLog.count({ where: { action: 'HR_BONUS_PAYROLL', targetId: batch.id } }), 1);
  await app.httpRequest().post(path + '/hr-bonuses').set(auth(finance.token)).send({ version: imported.version, ids }).expect(200);
  assert.equal((await getBatch()).version, 2);
  assert.equal(hash(await download((await getBatch()).attachmentId)), hash(importedBytes));
  await app.httpRequest().post(path + '/hr-bonuses').set(auth(finance.token)).send({ version: 2, ids: [ids[0]] }).expect(409);
  const other = await makeBatch('跨批重复入薪验收');
  await app.httpRequest().post(`/api/v1/payroll-batches/${other.id}/hr-bonuses`).set(auth(finance.token)).send({ version: 1, ids }).expect(409);
  assert.equal((await db.payrollBatch.findUniqueOrThrow({ where: { id: other.id } })).version, 1);
  assert.equal(hash(await download(other.attachmentId)), hash(originalBytes));
  steps.push({ stage: 'import and duplicate protection', values: expected, concurrentSameBatch: 'one import audit and one file version', sameBatchRetry: 'unchanged hash', partialSelection: '409', otherBatch: '409 and unchanged source', originalOtherPayPreserved: true });

  const definition = (await app.httpRequest().post('/api/v1/workflows/definitions').set(auth(designer.token)).send({ name: '合成工资独立审批', publish: true, schema: { fields: [], nodes: [{ id: 's', name: '开始', type: 'START', x: 0, y: 0 }, { id: 'r', name: '工资审核', type: 'APPROVAL', x: 100, y: 0, rule: { type: 'USER', ids: [reviewer.id] }, mode: 'ALL' }, { id: 'e', name: '结束', type: 'END', x: 200, y: 0 }], edges: [{ id: '1', from: 's', to: 'r' }, { id: '2', from: 'r', to: 'e' }], settings: { allowCorrection: false } } }).expect(200)).body.data;
  const instance = (await app.httpRequest().post('/api/v1/workflows/instances').set(auth(finance.token)).set('idempotency-key', randomUUID()).send({ definitionId: definition.id, title: '合成人事奖金工资', content: {}, payrollBatchId: batch.id, payrollVersion: imported.version }).expect(200)).body.data;
  fixtures.push({ type: 'workflowInstance', id: instance.id });
  const detail = (await app.httpRequest().get(`/api/v1/workflows/instances/${instance.id}`).set(auth(reviewer.token)).expect(200)).body.data;
  const snapshotId = detail.content.oaPayrollFile[0];
  const snapshotBytes = Buffer.from((await app.httpRequest().get(`/api/v1/workflows/files/${snapshotId}?instance=${instance.id}`).set(auth(reviewer.token)).expect(200)).body.data.base64, 'base64');
  assert.deepEqual(await workbook(snapshotBytes), expected); assert.equal(hash(snapshotBytes), hash(importedBytes));
  const proof = (await app.httpRequest().post('/api/v1/approval-files').set(auth(finance.token)).attach('file', Buffer.from('%PDF-1.4 synthetic receipt'), '合成发放凭证.pdf').expect(200)).body.data;
  const payout = { version: (await getBatch()).version, paidOn: '2020-12-01', attachmentId: proof.id, confirmedPaid: true };
  await app.httpRequest().post(path + '/disbursement').set(auth(finance.token)).send(payout).expect(409);
  await app.httpRequest().post(path + '/hr-bonuses/release').set(auth(finance.token)).send({ version: payout.version }).expect(409);
  await app.httpRequest().post(`/api/v1/workflows/instances/${instance.id}/actions`).set(auth(finance.token)).set('idempotency-key', randomUUID()).send({ action: 'APPROVE', version: instance.version }).expect(403);
  await app.httpRequest().post(`/api/v1/workflows/instances/${instance.id}/actions`).set(auth(reviewer.token)).set('idempotency-key', randomUUID()).send({ action: 'APPROVE', version: instance.version }).expect(200);
  assert.equal((await getBatch()).instance.status, 'APPROVED');
  steps.push({ stage: 'approval', approvalSnapshotValues: expected, snapshotMatchesImportedFile: true, payoutBeforeApproval: '409', financeSelfApproval: '403', independentReviewer: 'APPROVED' });

  const input = { ...payout, version: (await getBatch()).version };
  await Promise.all([1, 2].map(() => app.httpRequest().post(path + '/disbursement').set(auth(finance.token)).send(input).expect(200)));
  const paid = await getBatch();
  assert.equal(paid.paymentSummary.bonusesPaid, 3); assert.equal(paid.canRegisterDisbursement, false);
  assert.equal(paid.disbursement.attachment.id, proof.id);
  assert.equal(await db.payrollDisbursement.count({ where: { batchId: batch.id } }), 1);
  assert.equal(await db.operationLog.count({ where: { targetId: batch.id, action: 'PAYROLL_DISBURSEMENT' } }), 1);
  assert.equal(await db.hrPayrollBonus.count({ where: { payrollId: batch.id, status: 'PAID' } }), 3);
  const finalBytes = await download(paid.attachmentId);
  assert.equal(hash(finalBytes), hash(importedBytes)); assert.deepEqual(await workbook(finalBytes), expected);
  await app.httpRequest().post(`/api/v1/payroll-batches/${other.id}/hr-bonuses`).set(auth(finance.token)).send({ version: 1, ids }).expect(409);
  await app.httpRequest().post(path + '/disbursement').set(auth(finance.token)).send({ ...input, paidOn: '2020-12-02' }).expect(409);
  steps.push({ stage: 'payout registration', values: expected, paidAwards: 3, concurrentRequests: 2, disbursements: 1, disbursementAudits: 1, fileHashUnchanged: true, paidAwardReimport: '409' });
  evidence.passed = true;
});
