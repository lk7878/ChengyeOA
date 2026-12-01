import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import mm from 'egg-mock';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { createInvoiceEmployeeFixture, createInvoiceReviewerFixture, issuedInvoiceFixture } from '../helpers/invoice-reviewer';
import { createApiSession } from '../helpers/auth-session';
import { hashPhone } from '../../app/domain/crm/lead-policy';

// SPEC-011 Task 10: invoice HTTP API 端到端测试（开票申请 create/approve/reject/complete 全链、
// 动作路由、白名单、错误码透传、404 锁）。
// 串行运行：npx tsx --test --test-concurrency=1 --test-force-exit test/app/invoice-api.test.ts

process.env.EGG_TYPESCRIPT = 'true';

const app = mm.app();
let prisma: PrismaClient;

type ScopeFixture =
  | { kind: 'ALL' }
  | { kind: 'SELF' }
  | { kind: 'TEAM'; professionalTeamId: string }
  | { kind: 'BRANCH'; organizationId: string; includeDescendants?: boolean }
  | { kind: 'ORG'; organizationId: string };

interface FinanceSessionOptions {
  permissions: string[];
  scope?: ScopeFixture;
  employeeId?: string | null;
}

/** 业务会话夹具（仿 contract-api T10 先例）：BUSINESS 角色 + RolePermission connect by code + 每 resource 一行数据范围。 */
async function createFinanceSession(options: FinanceSessionOptions): Promise<{ userId: string; token: string }> {
  const suffix = randomUUID();
  const user = await prisma.user.create({
    data: {
      username: `finance.inv.${suffix}`,
      password: 'not-used',
      employeeId: options.employeeId ?? null,
    },
  });
  const role = await prisma.role.create({
    data: {
      name: `FINANCE INV ${suffix}`,
      code: `FIN_INV_${suffix.replaceAll('-', '').slice(0, 20).toUpperCase()}`,
      type: 'BUSINESS',
      permissions: {
        create: options.permissions.map(code => ({ permission: { connect: { code } } })),
      },
    },
  });
  const scope = options.scope ?? { kind: 'ALL' };
  const resources = [...new Set(options.permissions.map(code => code.split('.')[0]))];
  for (const resource of resources) {
    const dataScope = await prisma.dataScope.create({
      data: {
        name: `Scope ${resource} ${suffix}`,
        scopeType: scope.kind,
        includeDescendants: scope.kind === 'BRANCH' ? scope.includeDescendants ?? true : false,
        organizationId: scope.kind === 'BRANCH' || scope.kind === 'ORG' ? scope.organizationId : null,
        professionalTeamId: scope.kind === 'TEAM' ? scope.professionalTeamId : null,
      },
    });
    await prisma.roleDataScope.create({
      data: { roleId: role.id, resource, dataScopeId: dataScope.id },
    });
  }
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  const token = (await createApiSession(prisma, user.id)).token;
  return { userId: user.id, token };
}

function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

const FULL_INVOICE_PERMISSIONS = [
  'invoice.create', 'invoice.read', 'invoice.approve', 'invoice.complete',
];

async function createCustomerFixture(createdBy: string) {
  return prisma.customer.create({
    data: {
      customerNo: `CU-INV-${randomUUID()}`,
      name: '开票客户',
      phone: '13900001111',
      phoneHash: hashPhone('13900001111'),
      status: 'INTENT',
      createdBy,
    },
  });
}

async function seedContract(overrides: Partial<Prisma.ContractUncheckedCreateInput> & {
  customerId: string;
  createdBy: string;
}) {
  return prisma.contract.create({
    data: {
      contractNo: `CT-INV-${randomUUID()}`,
      contractType: 'FIRST_SIGN',
      title: '开票宿主合同',
      sourceType: 'CUSTOMER',
      status: 'EFFECTIVE',
      amount: new Prisma.Decimal('12000.00'),
      ...overrides,
    },
  });
}

test.before(async () => {
  prisma = createTestPrisma();
  await app.ready();
});

test.beforeEach(async () => {
  await clearTestApplicationData(prisma);
});

test.after(async () => {
  await clearTestApplicationData(prisma);
  await prisma.$disconnect();
  await app.close();
  await mm.restore();
});

test('requires authentication for every invoice endpoint', async () => {
  await app.httpRequest().get('/api/v1/invoices').expect(401);
  await app.httpRequest().post('/api/v1/invoices').send({ contractId: randomUUID(), amount: '1' }).expect(401);
  await app.httpRequest().get(`/api/v1/invoices/${randomUUID()}`).expect(401);
  await app.httpRequest().post(`/api/v1/invoices/${randomUUID()}/approve`).send({}).expect(401);
  await app.httpRequest().post(`/api/v1/invoices/${randomUUID()}/reject`).send({ comment: 'x' }).expect(401);
  await app.httpRequest().post(`/api/v1/invoices/${randomUUID()}/complete`).send({}).expect(401);
});

test('rejects authenticated users without invoice permissions', async () => {
  const ordinary = await createFinanceSession({ permissions: [] });
  const denied = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(ordinary.token))
    .send({ contractId: randomUUID(), amount: '100' })
    .expect(403);
  assert.equal(denied.body.message, 'PERMISSION_DENIED');
  await app.httpRequest().get('/api/v1/invoices').set(bearer(ordinary.token)).expect(403);
  await app.httpRequest()
    .post(`/api/v1/invoices/${randomUUID()}/complete`)
    .set(bearer(ordinary.token))
    .send({})
    .expect(403);

  // 只有 invoice.read：读通、写与动作拒。
  const reader = await createFinanceSession({ permissions: ['invoice.read'] });
  await app.httpRequest().get('/api/v1/invoices').set(bearer(reader.token)).expect(200);
  await app.httpRequest()
    .post(`/api/v1/invoices/${randomUUID()}/approve`)
    .set(bearer(reader.token))
    .send({})
    .expect(403);
});

test('finance selects a reviewer who can open only their assignment, then completes the invoice', async () => {
  const finance = await createInvoiceEmployeeFixture(prisma, 'FINANCE');
  const session = await createFinanceSession({ permissions: ['invoice.create', 'invoice.read'], employeeId: finance.id });
  const reviewer = await createInvoiceReviewerFixture(prisma);
  const reviewerToken = (await createApiSession(prisma, reviewer.id)).token;
  const other = await createInvoiceReviewerFixture(prisma);
  const otherToken = (await createApiSession(prisma, other.id)).token;
  const manager = await createFinanceSession({ permissions: FULL_INVOICE_PERMISSIONS });
  const customer = await createCustomerFixture(session.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: session.userId });

  const created = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ contractId: contract.id, amount: '5000', reason: '首期开票', reviewerId: reviewer.id })
    .expect(200);
  assert.equal(created.body.code, 200);
  assert.match(created.body.data.requestNo, /^INV\d{6}-[0-9A-Z]{6}$/);
  assert.equal(created.body.data.status, 'PENDING');
  assert.equal(created.body.data.amount, '5000.00');
  assert.equal(created.body.data.contractId, contract.id);
  assert.equal(created.body.data.customerId, customer.id);
  const invoiceId = created.body.data.id as string;

  const detail = await app.httpRequest()
    .get(`/api/v1/invoices/${invoiceId}`)
    .set(bearer(session.token))
    .expect(200);
  assert.equal(detail.body.data.id, invoiceId);
  assert.equal(detail.body.data.canReview, false);
  assert.equal(detail.body.data.contractNo, contract.contractNo);
  const reviewDetail = await app.httpRequest().get(`/api/v1/invoices/${invoiceId}`).set(bearer(reviewerToken)).expect(200);
  assert.equal(reviewDetail.body.data.canReview, true);
  await app.httpRequest().get('/api/v1/invoices').set(bearer(reviewerToken)).expect(403);
  await app.httpRequest().get(`/api/v1/invoices/${invoiceId}`).set(bearer(otherToken)).expect(404);
  await app.httpRequest().post(`/api/v1/invoices/${invoiceId}/approve`).set(bearer(manager.token)).send({}).expect(404);
  await app.httpRequest().post(`/api/v1/invoices/${invoiceId}/complete`).set(bearer(reviewerToken)).send({}).expect(403);
  const notice = await prisma.notification.findFirstOrThrow({ where: { relatedId: invoiceId, userId: reviewer.id } });
  assert.equal(notice.routeUrl, `/invoices/${invoiceId}`);
  assert.equal(notice.isRead, false);

  const list = await app.httpRequest()
    .get('/api/v1/invoices')
    .set(bearer(session.token))
    .expect(200);
  assert.equal(list.body.data.total, 1);
  assert.equal(list.body.data.list[0].id, invoiceId);

  const approved = await app.httpRequest()
    .post(`/api/v1/invoices/${invoiceId}/approve`)
    .set(bearer(reviewerToken))
    .send({ comment: '同意' })
    .expect(200);
  assert.equal(approved.body.data.status, 'APPROVED');
  assert.equal(approved.body.data.approvedBy, reviewer.id);
  const approvedDetail = await app.httpRequest().get(`/api/v1/invoices/${invoiceId}`).set(bearer(session.token)).expect(200);
  assert.equal(approvedDetail.body.data.canComplete, true);
  assert.equal((await prisma.notification.findUniqueOrThrow({ where: { id: notice.id } })).isRead, true);
  assert.equal(await prisma.notification.count({ where: { relatedId: invoiceId, userId: session.userId, relatedType: 'INVOICE_REVIEW_RESULT' } }), 1);
  assert.ok(approved.body.data.approvedAt);

  await app.httpRequest().post(`/api/v1/invoices/${invoiceId}/complete`)
    .set(bearer(session.token)).send({ invoiceNo: 'INV-NO-2026-001' }).expect(422);

  const completed = await app.httpRequest()
    .post(`/api/v1/invoices/${invoiceId}/complete`)
    .set(bearer(session.token))
    .send({ invoiceNo: 'INV-NO-2026-001', attachments: [issuedInvoiceFixture] })
    .expect(200);
  assert.equal(completed.body.data.status, 'COMPLETED');
  assert.equal(completed.body.data.invoiceNo, 'INV-NO-2026-001');
  assert.ok(completed.body.data.completedAt);

  const issuedDetail = await app.httpRequest().get(`/api/v1/invoices/${invoiceId}`).set(bearer(session.token)).expect(200);
  assert.equal(issuedDetail.body.data.canAddIssuedFiles, false);
  const [file] = issuedDetail.body.data.issuedFiles;
  assert.deepEqual(file, { id: file.id, fileName: issuedInvoiceFixture.fileName });
  const filePath = `/api/v1/invoices/${invoiceId}/issued-files/${file.id}`;
  const download = await app.httpRequest().get(filePath).set(bearer(session.token))
    .expect('Cache-Control', 'private, no-store').expect(200);
  assert.equal(download.body.toString('base64'), issuedInvoiceFixture.base64);
  await app.httpRequest().get(filePath + '?preview=1').set(bearer(session.token)).expect('X-OA-Preview', 'pdf').expect(200);
  await app.httpRequest().get(filePath).set(bearer(reviewerToken)).expect(403);
  const outsideScope = await createFinanceSession({ permissions: ['invoice.read'], scope: { kind: 'SELF' } });
  await app.httpRequest().get(filePath).set(bearer(outsideScope.token)).expect(404);
  await app.httpRequest().get(`/api/v1/invoices/${randomUUID()}/issued-files/${file.id}`).set(bearer(session.token)).expect(404);

  // 幂等：complete 重放返回现状不翻倍。
  const replay = await app.httpRequest()
    .post(`/api/v1/invoices/${invoiceId}/complete`)
    .set(bearer(session.token))
    .send({ invoiceNo: 'INV-NO-2026-001' })
    .expect(200);
  assert.equal(replay.body.data.status, 'COMPLETED');
  assert.equal(
    await prisma.eventLog.count({ where: { eventType: 'invoice.completed', objectId: invoiceId } }),
    1,
  );
  assert.equal(
    await prisma.operationLog.count({
      where: { action: 'INVOICE_COMPLETE', targetType: 'INVOICE_REQUEST', targetId: invoiceId },
    }),
    1,
  );

  // 列表 status 过滤。
  const completedList = await app.httpRequest()
    .get('/api/v1/invoices?status=COMPLETED')
    .set(bearer(session.token))
    .expect(200);
  assert.equal(completedList.body.data.total, 1);
  const pendingList = await app.httpRequest()
    .get('/api/v1/invoices?status=PENDING')
    .set(bearer(session.token))
    .expect(200);
  assert.equal(pendingList.body.data.total, 0);
});

test('finance can supplement a historical invoice once and retain the original completion', async () => {
  const finance = await createInvoiceEmployeeFixture(prisma, 'FINANCE');
  const session = await createFinanceSession({ permissions: ['invoice.create', 'invoice.read'], employeeId: finance.id });
  const reviewer = await createInvoiceReviewerFixture(prisma);
  const reviewerToken = (await createApiSession(prisma, reviewer.id)).token;
  const customer = await createCustomerFixture(session.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: session.userId });
  const completedAt = new Date('2026-10-01T01:02:03Z');
  const historical = await prisma.invoiceRequest.create({ data: {
    requestNo: 'INV2026-LEGACY', contractId: contract.id, customerId: customer.id, amount: '10.00',
    reviewerId: reviewer.id, approvedBy: reviewer.id, approvedAt: completedAt,
    status: 'COMPLETED', invoiceNo: '1234567', completedAt, completedBy: session.userId, createdBy: session.userId,
  } });
  const invoicePath = `/api/v1/invoices/${historical.id}`;
  const filePath = invoicePath + '/issued-files';
  const detail = await app.httpRequest().get(invoicePath).set(bearer(session.token)).expect(200);
  assert.equal(detail.body.data.canAddIssuedFiles, true);
  assert.deepEqual(detail.body.data.issuedFiles, []);

  const body = { version: historical.version, attachments: [issuedInvoiceFixture] };
  await app.httpRequest().post(filePath).set(bearer(reviewerToken)).send(body).expect(403);
  await app.httpRequest().post(filePath).set(bearer(session.token)).send({ ...body, version: body.version + 1 }).expect(409);
  const added = await app.httpRequest().post(filePath).set(bearer(session.token)).send(body).expect(200);
  assert.equal(added.body.data.version, historical.version + 1);
  const replay = await app.httpRequest().post(filePath).set(bearer(session.token)).send(body).expect(200);
  assert.equal(replay.body.data.version, added.body.data.version);
  const conflicting = { ...body, attachments: [{ ...issuedInvoiceFixture, fileName: '另一张发票.pdf' }] };
  await app.httpRequest().post(filePath).set(bearer(session.token)).send(conflicting).expect(409);

  const refreshed = await app.httpRequest().get(invoicePath).set(bearer(session.token)).expect(200);
  assert.equal(refreshed.body.data.canAddIssuedFiles, false);
  assert.equal(refreshed.body.data.issuedFiles.length, 1);
  assert.equal(refreshed.body.data.invoiceNo, historical.invoiceNo);
  assert.equal(refreshed.body.data.completedAt, completedAt.toISOString());
  assert.equal(refreshed.body.data.completedBy, historical.completedBy);
  assert.equal(refreshed.body.data.approvedBy, historical.approvedBy);
  assert.equal(refreshed.body.data.status, 'COMPLETED');
  assert.equal(await prisma.eventLog.count({ where: { objectId: historical.id, eventType: 'invoice.completed' } }), 0);
  assert.equal(await prisma.operationLog.count({
    where: { targetId: historical.id, userId: session.userId, action: 'INVOICE_ATTACHMENTS_ADDED' },
  }), 1);
});

test('supports reject transition and keeps capacity accounting', async () => {
  const session = await createFinanceSession({ permissions: FULL_INVOICE_PERMISSIONS });
  const reviewer = await createInvoiceReviewerFixture(prisma);
  const reviewerToken = (await createApiSession(prisma, reviewer.id)).token;
  const customer = await createCustomerFixture(session.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: session.userId });

  const created = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '3000', reason: '驳回测试' })
    .expect(200);
  const invoiceId = created.body.data.id as string;

  const rejected = await app.httpRequest()
    .post(`/api/v1/invoices/${invoiceId}/reject`)
    .set(bearer(reviewerToken))
    .send({ comment: '发票信息有误' })
    .expect(200);
  assert.equal(rejected.body.data.status, 'REJECTED');

  // REJECTED 释放占用：同一合同可再开满额申请。
  const recreated = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '12000' })
    .expect(200);
  assert.equal(recreated.body.data.status, 'PENDING');
});

test('carries invoice validation and state error codes through the API envelope', async () => {
  const session = await createFinanceSession({ permissions: FULL_INVOICE_PERMISSIONS });
  const reviewer = await createInvoiceReviewerFixture(prisma);
  const reviewerToken = (await createApiSession(prisma, reviewer.id)).token;
  const customer = await createCustomerFixture(session.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: session.userId });

  // body 未知键：400 VALIDATION_FAILED。
  const unknownKey = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '100', bogus: true })
    .expect(400);
  assert.equal(unknownKey.body.message, 'VALIDATION_FAILED');

  // 合同不存在：404 CONTRACT_NOT_FOUND。
  const noContract = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: randomUUID(), amount: '100' })
    .expect(404);
  assert.equal(noContract.body.message, 'CONTRACT_NOT_FOUND');

  // 开票申请不存在：404 INVOICE_NOT_FOUND。
  const missing = await app.httpRequest()
    .get(`/api/v1/invoices/${randomUUID()}`)
    .set(bearer(session.token))
    .expect(404);
  assert.equal(missing.body.message, 'INVOICE_NOT_FOUND');

  // 超额：合同金额 12000，申请 12001 → 400 INVOICE_AMOUNT_EXCEEDED。
  const exceeded = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '12001' })
    .expect(400);
  assert.equal(exceeded.body.message, 'INVOICE_AMOUNT_EXCEEDED');

  // complete 非 APPROVED（PENDING）→ 409 INVOICE_STATE_INVALID。
  const pending = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '2000' })
    .expect(200);
  const stateInvalid = await app.httpRequest()
    .post(`/api/v1/invoices/${pending.body.data.id}/complete`)
    .set(bearer(session.token))
    .send({})
    .expect(409);
  assert.equal(stateInvalid.body.message, 'INVOICE_STATE_INVALID');

  // 审批时额度重验 409（协调者裁决 EXCEEDED 双态）：创建后直改合同金额使聚合超标。
  const forApprove = await app.httpRequest()
    .post('/api/v1/invoices')
    .set(bearer(session.token))
    .send({ reviewerId: reviewer.id, contractId: contract.id, amount: '6000' })
    .expect(200);
  await prisma.contract.update({
    where: { id: contract.id },
    data: { amount: new Prisma.Decimal('5000.00') },
  });
  const approveExceeded = await app.httpRequest()
    .post(`/api/v1/invoices/${forApprove.body.data.id}/approve`)
    .set(bearer(reviewerToken))
    .send({})
    .expect(409);
  assert.equal(approveExceeded.body.message, 'INVOICE_AMOUNT_EXCEEDED');
});

test('enforces the contract data scope on invoice lists', async () => {
  const customer = await createCustomerFixture('seed');
  const employee = await prisma.employee.create({
    data: {
      employeeNo: `EMP_INV_${randomUUID().replaceAll('-', '').slice(0, 8)}`,
      name: '范围员工',
      phone: `1${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      type: 'SALES',
      status: 'FORMAL',
      entryDate: new Date('2025-01-01'),
    },
  });
  const reader = await createFinanceSession({
    permissions: ['invoice.read'],
    scope: { kind: 'SELF' },
    employeeId: employee.id,
  });
  const ownContract = await seedContract({ customerId: customer.id, createdBy: reader.userId });
  const otherContract = await seedContract({ customerId: customer.id, createdBy: 'seed' });
  await prisma.invoiceRequest.create({
    data: {
      requestNo: `INV-SEED-${randomUUID()}`,
      contractId: ownContract.id,
      customerId: customer.id,
      amount: new Prisma.Decimal('100.00'),
      status: 'PENDING',
      createdBy: reader.userId,
    },
  });
  await prisma.invoiceRequest.create({
    data: {
      requestNo: `INV-SEED-${randomUUID()}`,
      contractId: otherContract.id,
      customerId: customer.id,
      amount: new Prisma.Decimal('100.00'),
      status: 'PENDING',
      createdBy: 'seed',
    },
  });

  const list = await app.httpRequest()
    .get('/api/v1/invoices')
    .set(bearer(reader.token))
    .expect(200);
  assert.equal(list.body.data.total, 1);
  assert.equal(list.body.data.list[0].contractId, ownContract.id);

  const hidden = await app.httpRequest()
    .get(`/api/v1/invoices/${(await prisma.invoiceRequest.findFirstOrThrow({ where: { contractId: otherContract.id } })).id}`)
    .set(bearer(reader.token))
    .expect(404);
  assert.equal(hidden.body.message, 'INVOICE_NOT_FOUND');
});


test('eligible role options exclude system administrators and a legacy pending invoice can be reassigned with audit', async () => {
  const applicant = await createInvoiceEmployeeFixture(prisma, 'PARTNER');
  const session = await createFinanceSession({ permissions: FULL_INVOICE_PERMISSIONS, employeeId: applicant.id });
  const otherFinance = await createFinanceSession({ permissions: FULL_INVOICE_PERMISSIONS });
  const customer = await createCustomerFixture(session.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: session.userId });
  const partner = await createInvoiceReviewerFixture(prisma);
  const admin = await createInvoiceReviewerFixture(prisma);
  const adminRole = await prisma.role.create({ data: { name: '测试系统管理员', code: 'SYSTEM_ADMIN', type: 'SYSTEM' } });
  await prisma.userRole.create({ data: { userId: admin.id, roleId: adminRole.id } });
  const director = await createInvoiceReviewerFixture(prisma, 'SENIOR_LAWYER');
  const directorRole = await prisma.role.create({ data: {
    name: '测试律师主任', code: 'TEST_DIRECTOR', type: 'BUSINESS',
    permissions: { create: { permission: { connect: { code: 'invoice.review.assigned' } } } },
  } });
  await prisma.userRole.create({ data: { userId: director.id, roleId: directorRole.id } });
  const partnerToken = (await createApiSession(prisma, partner.id)).token;
  const directorToken = (await createApiSession(prisma, director.id)).token;
  const disabled = await createInvoiceReviewerFixture(prisma);
  await prisma.user.update({ where: { id: disabled.id }, data: { status: 'DISABLED' } });

  const options = await app.httpRequest().get('/api/v1/invoices/reviewers').set(bearer(session.token)).expect(200);
  assert.deepEqual(new Set(options.body.data.map((entry: { id: string }) => entry.id)), new Set([partner.id, director.id]));
  for (const reviewerId of [undefined, admin.id, disabled.id, session.userId]) {
    await app.httpRequest().post('/api/v1/invoices').set(bearer(session.token))
      .send({ contractId: contract.id, amount: '1000', reviewerId }).expect(422);
  }

  const legacy = await prisma.invoiceRequest.create({ data: {
    requestNo: `LEGACY-${randomUUID()}`, contractId: contract.id, customerId: customer.id,
    amount: '1000', createdBy: session.userId,
  } });
  const detail = await app.httpRequest().get(`/api/v1/invoices/${legacy.id}`).set(bearer(session.token)).expect(200);
  assert.equal(detail.body.data.canAssignReviewer, true);
  assert.equal(detail.body.data.canReview, false);
  await app.httpRequest().post(`/api/v1/invoices/${legacy.id}/approve`).set(bearer(session.token)).send({}).expect(404);
  const path = `/api/v1/invoices/${legacy.id}/assign-reviewer`;
  await app.httpRequest().post(path).set(bearer(otherFinance.token))
    .send({ reviewerId: partner.id, version: 1 }).expect(404);
  await app.httpRequest().post(path).set(bearer(session.token))
    .send({ reviewerId: partner.id, version: 1 }).expect(200);
  await app.httpRequest().post(path).set(bearer(session.token))
    .send({ reviewerId: partner.id, version: 1 }).expect(200);
  await app.httpRequest().post(path).set(bearer(session.token))
    .send({ reviewerId: director.id, version: 1 }).expect(409);
  const reassigned = await app.httpRequest().post(path).set(bearer(session.token))
    .send({ reviewerId: director.id, version: 2 }).expect(200);
  assert.equal(reassigned.body.data.version, 3);
  await app.httpRequest().get(`/api/v1/invoices/${legacy.id}`).set(bearer(partnerToken)).expect(404);
  assert.equal((await prisma.notification.findFirstOrThrow({ where: { relatedId: legacy.id, userId: partner.id } })).isRead, true);
  assert.equal(await prisma.operationLog.count({ where: { targetId: legacy.id, action: 'INVOICE_ASSIGN_REVIEWER' } }), 2);
  const approved = await app.httpRequest().post(`/api/v1/invoices/${legacy.id}/approve`)
    .set(bearer(directorToken)).send({}).expect(200);
  assert.equal(approved.body.data.approvedBy, director.id);
});


test('assigned invoice materials remain fixed and attachment access follows assignment, role and status', async t => {
  const finance = await createFinanceSession({ permissions: ['invoice.create', 'invoice.read'] });
  const reviewer = await createInvoiceReviewerFixture(prisma);
  const alternate = await createInvoiceReviewerFixture(prisma);
  const role = await prisma.role.create({ data: {
    name: '开票审核资料测试', code: 'INVOICE_MATERIAL_FIXTURE', type: 'BUSINESS',
    permissions: { create: { permission: { connect: { code: 'invoice.review.materials' } } } },
  } });
  await prisma.userRole.createMany({ data: [reviewer.id, alternate.id].map(userId => ({ roleId: role.id, userId })) });
  const firstToken = (await createApiSession(prisma, reviewer.id)).token;
  const alternateToken = (await createApiSession(prisma, alternate.id)).token;
  const customer = await createCustomerFixture(finance.userId);
  const contract = await seedContract({ customerId: customer.id, createdBy: finance.userId });
  const linked = await prisma.case.create({ data: {
    caseNo: 'CA-REVIEW-MATERIAL', title: '合成开票案件', customerId: customer.id, contractId: contract.id,
    caseType: '民事', createdBy: finance.userId,
  } });
  const storage = path.join(process.cwd(), 'var', 'storage', 'case-files');
  await mkdir(storage, { recursive: true });
  const filePath = randomUUID();
  const bytes = Buffer.from('%PDF-1.4\nsynthetic material\n');
  await writeFile(path.join(storage, filePath), bytes);
  t.after(() => rm(path.join(storage, filePath), { force: true }));
  const fileData = { caseId: linked.id, fileName: '盖章合同.pdf', filePath, fileType: 'application/pdf', fileSize: bytes.length, uploadedBy: finance.userId, category: '合同附件' };
  const included = await prisma.caseFile.create({ data: fileData });
  const other = await prisma.caseFile.create({ data: { ...fileData, fileName: '未送审旧合同.pdf' } });
  await prisma.caseSealRequest.create({ data: {
    caseId: linked.id, contractId: contract.id, registrationId: randomUUID(), assigneeId: reviewer.id,
    submittedBy: finance.userId, status: 'STAMPED', stampedFileIds: [included.id], snapshot: {},
  } });

  const create = await app.httpRequest().post('/api/v1/invoices').set(bearer(finance.token))
    .send({ contractId: contract.id, amount: '1000', reviewerId: reviewer.id }).expect(200);
  const resource = `/api/v1/invoices/${create.body.data.id}`;
  const fileUrl = `${resource}/review-files/${included.id}`;
  const firstRead = await app.httpRequest().get(resource).set(bearer(firstToken)).expect(200);
  assert.equal(firstRead.headers['cache-control'], 'private, no-store');
  assert.equal(firstRead.body.data.reviewMaterials.source, 'SUBMITTED');
  assert.equal(firstRead.body.data.reviewMaterials.caseNo, linked.caseNo);
  assert.equal(firstRead.body.data.reviewMaterials.customerName, customer.name);
  assert.equal(firstRead.body.data.reviewMaterials.contractAmount, '12000.00');
  assert.deepEqual(firstRead.body.data.reviewMaterials.attachments, [{ id: included.id, fileName: included.fileName }]);

  const original = await app.httpRequest().get(fileUrl).set(bearer(firstToken)).expect(200);
  assert.equal(original.headers['cache-control'], 'private, no-store');
  assert.deepEqual(original.body, bytes);
  const preview = await app.httpRequest().get(fileUrl + '?preview=1').set(bearer(firstToken)).expect(200);
  assert.equal(preview.headers['x-oa-preview'], 'pdf');
  await app.httpRequest().get(`${resource}/review-files/${other.id}`).set(bearer(firstToken)).expect(404);
  await app.httpRequest().get(fileUrl).set(bearer(alternateToken)).expect(404);
  await app.httpRequest().get(fileUrl).expect(401);
  const financialView = await app.httpRequest().get(resource).set(bearer(finance.token)).expect(200);
  assert.equal(financialView.body.data.reviewMaterials, undefined);
  await app.httpRequest().get(fileUrl).set(bearer(finance.token)).expect(404);

  await prisma.contract.update({ where: { id: contract.id }, data: { amount: '13000' } });
  await app.httpRequest().post(`${resource}/assign-reviewer`).set(bearer(finance.token))
    .send({ reviewerId: alternate.id, version: 1 }).expect(200);
  await app.httpRequest().get(fileUrl).set(bearer(firstToken)).expect(404);
  const nextRead = await app.httpRequest().get(resource).set(bearer(alternateToken)).expect(200);
  assert.deepEqual(nextRead.body.data.reviewMaterials, firstRead.body.data.reviewMaterials);
  await app.httpRequest().get(fileUrl).set(bearer(alternateToken)).expect(200);
  await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
  const revoked = await app.httpRequest().get(resource).set(bearer(alternateToken)).expect(200);
  assert.equal(revoked.body.data.reviewMaterials, undefined);
  await app.httpRequest().get(fileUrl).set(bearer(alternateToken)).expect(404);
  await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: 'permission:invoice.review.materials' } });
  await prisma.caseFile.update({ where: { id: included.id }, data: { retiredAt: new Date() } });
  await app.httpRequest().get(fileUrl).set(bearer(alternateToken)).expect(404);
  await prisma.caseFile.update({ where: { id: included.id }, data: { retiredAt: null } });
  await app.httpRequest().post(`${resource}/approve`).set(bearer(alternateToken)).send({}).expect(200);
  const history = await app.httpRequest().get(resource).set(bearer(alternateToken)).expect(200);
  assert.equal(history.body.data.reviewMaterials.attachmentsAvailable, false);
  assert.deepEqual(history.body.data.reviewMaterials.attachments, []);
  assert.equal(history.body.data.reviewMaterials.contractAmount, '12000.00');
  await app.httpRequest().get(fileUrl).set(bearer(alternateToken)).expect(404);
});
