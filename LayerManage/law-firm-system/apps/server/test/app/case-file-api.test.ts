import { seedCaseNumbering } from '../helpers/case-numbering';
// SPEC-042 Task 3: 案件文件 HTTP API 端到端测试（上传/列表/下载/删除 + 权限 403 + 错误码）。
// 串行运行：npx tsx --test --test-concurrency=1 --test-force-exit test/app/case-file-api.test.ts

import assert from 'node:assert/strict';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { MfaSecretCrypto } from '../../app/domain/security/mfa-factor-crypto';
import { decodeBase32 } from '../../app/domain/security/base32';
import test from 'node:test';
import type { PrismaClient } from '@prisma/client';
import mm from 'egg-mock';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { createApiSession } from '../helpers/auth-session';

process.env.EGG_TYPESCRIPT = 'true';

const app = mm.app();
let prisma: PrismaClient;
let numberingOrganizationId: string;

const FULL_FILE_PERMISSIONS = ['case.read', 'case.create', 'case.file.read', 'case.file.manage'];

async function createFileSession(permissions: string[]): Promise<{ userId: string; token: string }> {
  if (permissions.includes('case.create') && !permissions.includes('customer.read')) permissions = [...permissions, 'customer.read'];
  const suffix = randomUUID();
  const user = await prisma.user.create({
    data: { username: `casefile.api.${suffix}`, password: 'not-used', employeeId: null },
  });
  const role = await prisma.role.create({
    data: {
      name: `CASE FILE API ${suffix}`,
      code: `CF_API_${suffix.replaceAll('-', '').slice(0, 20).toUpperCase()}`,
      type: 'BUSINESS',
      permissions: {
        create: permissions.map(code => ({ permission: { connect: { code } } })),
      },
    },
  });
  const resources = [...new Set(permissions.map(code => code.split('.')[0]))];
  for (const resource of resources) {
    const dataScope = await prisma.dataScope.create({
      data: {
        name: `Scope ${resource} ${suffix}`,
        scopeType: 'ALL',
        includeDescendants: false,
        organizationId: null,
        professionalTeamId: null,
      },
    });
    await prisma.roleDataScope.create({ data: { roleId: role.id, resource, dataScopeId: dataScope.id } });
  }
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  const token = (await createApiSession(prisma, user.id)).token;
  return { userId: user.id, token };
}

function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

// Permanent deletion uses a separate administrator and a real target-bound proof.
async function administratorDelete(fileId: string, expectedStatus = 200) {
  const user = await prisma.user.create({ data: { username: `file-admin.${randomUUID()}`, password: 'not-used' } });
  const role = await prisma.role.upsert({ where: { code: 'SYSTEM_SUPER_ADMIN' }, update: {}, create: { code: 'SYSTEM_SUPER_ADMIN', name: 'File test administrator', type: 'SYSTEM' } });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  const secret = 'JBSWY3DPEHPK3PXP';
  const encrypted = new MfaSecretCrypto(new Map([[1, Buffer.from('0123456789abcdef0123456789abcdef')]])).encrypt(secret);
  await prisma.mfaFactor.create({ data: { userId: user.id, encryptedSecret: encrypted.ciphertext, secretIv: encrypted.iv, secretAuthTag: encrypted.authTag, keyVersion: encrypted.keyVersion, verifiedAt: new Date() } });
  const session = await createApiSession(prisma, user.id);
  const path = `/api/v1/files/${fileId}`;
  const challenge = await app.httpRequest().delete(path).set(bearer(session.token)).send({}).expect(403);
  assert.equal(challenge.body.message, 'STEP_UP_REQUIRED');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const code = String((digest.readUInt32BE(digest[digest.length - 1] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
  const proof = await app.httpRequest().post('/api/v1/auth/step-up').set(bearer(session.token))
    .set('Origin', 'http://localhost:3000').set('X-CSRF-Token', session.csrfToken).set('Cookie', `chengye_csrf=${session.csrfToken}`)
    .send({ purpose: 'ADMIN_HIGH_RISK', target: challenge.body.errors.target, code }).expect(200);
  return app.httpRequest().delete(path).set(bearer(session.token)).set('X-Step-Up-Token', proof.body.data.stepUpToken).send({}).expect(expectedStatus);
}

async function seedCustomer(): Promise<string> {
  const customer = await prisma.customer.create({
    data: {
      customerNo: `CU-${randomUUID()}`,
      name: '文件案客户',
      phone: '13800000000',
      phoneHash: 'seed',
      status: 'SIGNED',
      createdBy: 'seed',
    },
  });
  return customer.id;
}

const SAMPLE_BASE64 = Buffer.from('api case file content').toString('base64');

async function seedLawyer(): Promise<string> {
  return (await prisma.employee.create({ data: { employeeNo: randomUUID(), name: '主办律师', phone: '13800000002', type: 'PARTNER', status: 'FORMAL', entryDate: new Date() } })).id;
}

test.before(async () => {
  prisma = createTestPrisma();
  await app.ready();
});

test.beforeEach(async () => {
  await clearTestApplicationData(prisma);
  numberingOrganizationId = await seedCaseNumbering(prisma);
});

test.after(async () => {
  await clearTestApplicationData(prisma);
  await prisma.$disconnect();
  await app.close();
  await mm.restore();
});

test('requires authentication for every case file endpoint', async () => {
  const caseId = randomUUID();
  const fileId = randomUUID();
  await app.httpRequest().get(`/api/v1/cases/${caseId}/files`).expect(401);
  await app.httpRequest().post(`/api/v1/cases/${caseId}/files`).send({ fileName: 'x', fileType: 'text/plain', base64: SAMPLE_BASE64 }).expect(401);
  await app.httpRequest().get(`/api/v1/files/${fileId}/download`).expect(401);
  await app.httpRequest().delete(`/api/v1/files/${fileId}`).expect(401);
});

test('rejects authenticated users without case.file permissions', async () => {
  const session = await createFileSession(['case.read', 'case.create']);
  const customerId = await seedCustomer();
  const created = await app.httpRequest()
    .post('/api/v1/cases')
    .set(bearer(session.token))
    .send({ branchId: numberingOrganizationId, title: '文件案', customerId, lawyerId: await seedLawyer(), caseType: '民事' })
    .expect(200);
  const caseId = created.body.data.id as string;

  await app.httpRequest().get(`/api/v1/cases/${caseId}/files`).set(bearer(session.token)).expect(403);
  await app.httpRequest()
    .post(`/api/v1/cases/${caseId}/files`)
    .set(bearer(session.token))
    .send({ fileName: 'x', fileType: 'text/plain', base64: SAMPLE_BASE64 })
    .expect(403);
  await app.httpRequest().get(`/api/v1/files/${randomUUID()}/download`).set(bearer(session.token)).expect(403);
  await app.httpRequest().delete(`/api/v1/files/${randomUUID()}`).set(bearer(session.token)).expect(403);
});

test('creates intake and contract attachment above 1MB together and downloads the original bytes', async () => {
  const session = await createFileSession(FULL_FILE_PERMISSIONS);
  const base64 = Buffer.alloc(1024 * 1024 + 16, 65).toString('base64');
  const created = await app.httpRequest().post('/api/v1/cases').set(bearer(session.token)).send({ branchId: numberingOrganizationId,
    title: '合同附件建档', customerId: await seedCustomer(), lawyerId: await seedLawyer(), caseType: '合同纠纷',
    intakeData: { contractNumber: 'HT-API', signedDate: '2026-09-14', fixedAgencyFee: '1234.50' },
    attachments: [{ fileName: '合同.pdf', fileType: 'application/pdf', category: '合同附件', base64 }],
  }).expect(200);
  const detail = await app.httpRequest().get(`/api/v1/cases/${created.body.data.id}`).set(bearer(session.token)).expect(200);
  assert.equal(detail.body.data.intakeData.fixedAgencyFee, '1234.50');
  const files = await app.httpRequest().get(`/api/v1/cases/${created.body.data.id}/files`).set(bearer(session.token)).expect(200);
  assert.equal(files.body.data.list[0].category, '合同附件');
  const fileId = files.body.data.list[0].id;
  const downloaded = await app.httpRequest().get(`/api/v1/files/${fileId}/download`).set(bearer(session.token)).expect(200);
  assert.equal(downloaded.body.data.base64, base64);
  await administratorDelete(fileId);
});

test('uploads, lists, downloads, and deletes a case file end to end', async () => {
  const session = await createFileSession(FULL_FILE_PERMISSIONS);
  const customerId = await seedCustomer();
  const created = await app.httpRequest()
    .post('/api/v1/cases')
    .set(bearer(session.token))
    .send({ branchId: numberingOrganizationId, title: '证据案', customerId, lawyerId: await seedLawyer(), caseType: '民事' })
    .expect(200);
  const caseId = created.body.data.id as string;

  const uploaded = await app.httpRequest()
    .post(`/api/v1/cases/${caseId}/files`)
    .set(bearer(session.token))
    .send({ fileName: '证据.txt', fileType: 'text/plain', base64: SAMPLE_BASE64 })
    .expect(200);
  assert.equal(uploaded.body.code, 200);
  assert.equal(uploaded.body.data.fileName, '证据.txt');
  assert.equal(uploaded.body.data.fileSize, Buffer.byteLength('api case file content'));
  const fileId = uploaded.body.data.id as string;

  const list = await app.httpRequest()
    .get(`/api/v1/cases/${caseId}/files`)
    .set(bearer(session.token))
    .expect(200);
  assert.equal(list.body.data.total, 1);
  assert.equal(list.body.data.list[0].id, fileId);

  const download = await app.httpRequest()
    .get(`/api/v1/files/${fileId}/download`)
    .set(bearer(session.token))
    .expect(200);
  assert.equal(download.body.data.base64, SAMPLE_BASE64);
  assert.equal(download.body.data.fileName, '证据.txt');

  const deniedDelete = await app.httpRequest().delete(`/api/v1/files/${fileId}`).set(bearer(session.token)).expect(403);
  assert.equal(deniedDelete.body.message, 'ADMIN_HIGH_RISK_ONLY');
  const removed = await administratorDelete(fileId);
  assert.equal(removed.body.data.id, fileId);

  const afterDelete = await app.httpRequest()
    .get(`/api/v1/cases/${caseId}/files`)
    .set(bearer(session.token))
    .expect(200);
  assert.equal(afterDelete.body.data.total, 0);
});

test('carries case file validation and not-found error codes', async () => {
  const session = await createFileSession(FULL_FILE_PERMISSIONS);
  const customerId = await seedCustomer();
  const created = await app.httpRequest()
    .post('/api/v1/cases')
    .set(bearer(session.token))
    .send({ branchId: numberingOrganizationId, title: '文件案', customerId, lawyerId: await seedLawyer(), caseType: '民事' })
    .expect(200);
  const caseId = created.body.data.id as string;

  // 案件不存在 → 404 CASE_NOT_FOUND。
  const missingCase = await app.httpRequest()
    .post(`/api/v1/cases/${randomUUID()}/files`)
    .set(bearer(session.token))
    .send({ fileName: 'x', fileType: 'text/plain', base64: SAMPLE_BASE64 })
    .expect(404);
  assert.equal(missingCase.body.message, 'CASE_NOT_FOUND');

  // 非法 base64 → 400 CASE_FILE_INVALID。
  const badBase64 = await app.httpRequest()
    .post(`/api/v1/cases/${caseId}/files`)
    .set(bearer(session.token))
    .send({ fileName: 'x', fileType: 'text/plain', base64: '!!!' })
    .expect(400);
  assert.equal(badBase64.body.message, 'CASE_FILE_INVALID');

  // 文件不存在 → 404 CASE_FILE_NOT_FOUND。
  const missingFile = await app.httpRequest()
    .get(`/api/v1/files/${randomUUID()}/download`)
    .set(bearer(session.token))
    .expect(404);
  assert.equal(missingFile.body.message, 'CASE_FILE_NOT_FOUND');
  await administratorDelete(randomUUID(), 404);
});

test('assigned seal reviewer removes current attachment through API, retains download/preview history, and can upload again', async () => {
  const session = await createFileSession([...FULL_FILE_PERMISSIONS, 'case.seal.manage']);
  const outsider = await createFileSession(['case.seal.manage']);
  const customerId = await seedCustomer();
  const contract = await prisma.contract.create({ data: { contractNo: randomUUID(), contractType: 'FORMAL', title: '合成盖章合同', customerId, amount: 100, status: 'SIGNED', createdBy: session.userId } });
  const parent = await prisma.case.create({ data: { caseNo: randomUUID(), title: '合成附件案件', caseType: '民事', customerId, contractId: contract.id, status: 'ACCEPTED', createdBy: session.userId, branchId: numberingOrganizationId } });
  const seal = await prisma.caseSealRequest.create({ data: { caseId: parent.id, contractId: contract.id, registrationId: randomUUID(), assigneeId: session.userId, submittedBy: session.userId, status: 'STAMPED', snapshot: {} } });
  const path = `/api/v1/case-seals/${seal.id}/attachments`;
  try {
    await app.httpRequest().get(`/api/v1/case-seals/for-case/${parent.id}`).expect(401);
    await app.httpRequest().post(path).send({}).expect(401);
    const payload = { version: 1, removeIds: [], reason: '补传文件', attachments: [{ fileName: '合同.txt', fileType: 'text/plain', category: '合同附件', base64: SAMPLE_BASE64 }] };
    await app.httpRequest().post(path).set(bearer(outsider.token)).send(payload).expect(404);
    await app.httpRequest().post(path).set(bearer(session.token)).send(payload).expect(200);
    const detail = (await app.httpRequest().get(`/api/v1/case-seals/for-case/${parent.id}`).set(bearer(session.token)).expect(200)).body.data;
    assert.equal(detail.canChangeAttachments, true);
    const fileId = detail.stampedFiles[0].id;
    const removal = { version: detail.version, removeIds: [fileId], attachments: [], reason: '误传移除' };
    await app.httpRequest().post(path).set(bearer(session.token)).send(removal).expect(200);
    await app.httpRequest().post(path).set(bearer(session.token)).send(removal).expect(409);
    const history = (await app.httpRequest().get(`/api/v1/case-seals/${seal.id}`).set(bearer(session.token)).expect(200)).body.data;
    assert.equal(history.stampedFiles.length, 0);
    assert.equal(history.retiredFiles[0].id, fileId);
    const filePath = `/api/v1/case-seals/${seal.id}/files/${fileId}`;
    await app.httpRequest().get(filePath).set(bearer(outsider.token)).expect(404);
    assert.equal((await app.httpRequest().get(filePath).set(bearer(session.token)).expect(200)).body.data.base64, SAMPLE_BASE64);
    const preview = await app.httpRequest().get(filePath + '?preview=1').set(bearer(session.token)).expect(200);
    assert.equal(preview.headers['x-oa-preview'], 'text');
    assert.equal(preview.text ?? Buffer.from(preview.body).toString(), Buffer.from(SAMPLE_BASE64, 'base64').toString());
    const list = (await app.httpRequest().get(`/api/v1/cases/${parent.id}/files`).set(bearer(session.token)).expect(200)).body.data;
    assert.equal(list.total, 0);
    await app.httpRequest().post(path).set(bearer(session.token)).send({ ...payload, version: history.version }).expect(200);
    assert.equal((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status, 'SIGNED');
  } finally {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    for (const file of await prisma.caseFile.findMany({ where: { caseId: parent.id } })) await fs.rm(path.join(process.cwd(), 'var/storage/case-files', file.filePath), { force: true });
  }
});


test('creator can retrieve stamped contracts through both authenticated HTTP download and preview without generic file permission',async()=>{
 const creator=await createFileSession([]),stranger=await createFileSession([]);
 const customerId=await seedCustomer();
 const contract=await prisma.contract.create({data:{contractNo:randomUUID(),title:'合成盖章合同',contractType:'FORMAL',customerId,status:'SIGNED',createdBy:creator.userId}});
 const row=await prisma.case.create({data:{caseNo:randomUUID(),title:'合成盖章案件',customerId,contractId:contract.id,caseType:'民事',createdBy:creator.userId,status:'ACCEPTED'}});
 const bytes=Buffer.from('%PDF-1.4\nsynthetic stamped contract\n%%EOF');
 const storage=path.join(process.cwd(),'var/storage/case-files');await mkdir(storage,{recursive:true});
 const storageKey=randomUUID();await writeFile(path.join(storage,storageKey),bytes);
 try{
  const file=await prisma.caseFile.create({data:{caseId:row.id,fileName:'盖章合同.pdf',fileType:'application/pdf',category:'合同附件',filePath:storageKey,fileSize:bytes.length,uploadedBy:stranger.userId}});
  await prisma.caseSealRequest.create({data:{caseId:row.id,contractId:contract.id,registrationId:randomUUID(),assigneeId:stranger.userId,submittedBy:creator.userId,status:'STAMPED',snapshot:{},stampedFileIds:[file.id]}});
  const url='/api/v1/files/'+file.id+'/download';
  await app.httpRequest().get(url).expect(401);
  await app.httpRequest().get(url).set(bearer(stranger.token)).expect(403);
  await app.httpRequest().get(url+'?preview=1').set(bearer(stranger.token)).expect(403);
  const download=await app.httpRequest().get(url).set(bearer(creator.token)).expect(200);
  assert.equal(download.body.data.base64,bytes.toString('base64'));
  const preview=await app.httpRequest().get(url+'?preview=1').set(bearer(creator.token)).expect(200);
  assert.equal(preview.headers['x-oa-preview'],'pdf');
  assert.equal(preview.headers['cache-control'],'private, no-store');
  assert.deepEqual(preview.body,bytes);
  await prisma.caseFile.update({where:{id:file.id},data:{retiredAt:new Date()}});
  await app.httpRequest().get(url).set(bearer(creator.token)).expect(403);
 }finally{await unlink(path.join(storage,storageKey));}
});
