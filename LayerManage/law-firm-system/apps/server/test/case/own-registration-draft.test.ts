import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { CaseRegistrationService } from '../../app/application/case/registration-service';

test('own editable registration draft deletion needs edit access, never broad delete permission, and preserves source materials', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    async function person(name: string, admin = false) {
      const user = await db.user.create({ data: { username: name, password: 'unused' } });
      const codes = ['case.read', 'case.update', 'customer.read'];
      const role = await db.role.create({ data: { name, code: admin ? 'SYSTEM_SUPER_ADMIN' : name,
        type: admin ? 'SYSTEM' : 'BUSINESS', permissions: { create: PERMISSION_CATALOG.filter(p => codes.includes(p.code)).map(p => ({ permissionId: p.id })) } } });
      const scope = await db.dataScope.create({ data: { name, scopeType: 'ALL' } });
      await db.roleDataScope.create({ data: { roleId: role.id, resource: 'case', dataScopeId: scope.id } });
      await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date(0) } });
      return new AuthorizationContextLoader(db).load(user.id);
    }
    const admin = await person('draft-admin', true);
    const lawyer = await person('draft-owner');
    const other = await person('draft-other');
    assert.equal(lawyer.permissionCodes.includes('case.delete'), false);
    assert.equal(lawyer.permissionCodes.includes('approval.apply'), false);
    const orgId = randomUUID();
    await db.organization.create({ data: { id: orgId, code: orgId, name: '草稿删除隔离组织', type: 'FIRM', path: '/' + orgId } });
    const owner = new CollaborationService(db, admin);
    const workspace = await owner.createWorkspace({ name: '草稿删除验收', organizationId: orgId }, randomUUID());
    const base = await owner.createBase(workspace.id, { name: '案件' }, randomUUID());
    const table = await owner.createTable(base.id, { name: '案件登记', source: 'CASES' }, randomUUID());
    for (const actor of [lawyer, other]) await db.collabMember.create({ data: { workspaceId: workspace.id, principalId: actor.userId, role: 'EDITOR', rowScope: 'ALL' } });
    const customer = await db.customer.create({ data: { customerNo: randomUUID(), name: '合成客户', phone: '0', phoneHash: randomUUID(), createdBy: lawyer.userId } });
    const createDraft = () => db.case.create({ data: { caseNo: randomUUID(), title: '合成删除草稿', caseType: '民事', branchId: orgId,
      customerId: customer.id, createdBy: lawyer.userId, registrationRequired: true } });
    const service = new CaseRegistrationService(db, lawyer);
    const editor = new CollaborationService(db, lawyer);
    const draft = await createDraft();
    const material = await db.caseFile.create({ data: { caseId: draft.id, fileName: '合成附件.txt',
      fileType: 'text/plain', filePath: 'synthetic-not-on-disk', fileSize: 8, uploadedBy: lawyer.userId } });
    const capability = async (id: string) => (await editor.record(table.id, id)).record as { version: number; canDeleteOwnDraft?: boolean };
    const shown = await capability(draft.id);
    assert.equal(shown.canDeleteOwnDraft, true);
    assert.equal((await editor.describe(table.id)).canDeleteRecords, false);
    await assert.rejects(new CaseRegistrationService(db, other).deleteOwnDraft(table.id, draft.id, { version: shown.version }));
    await assert.rejects(service.deleteOwnDraft(table.id, draft.id, { version: shown.version + 1 }), /已变化/);
    const results = await Promise.allSettled([service.deleteOwnDraft(table.id, draft.id, { version: shown.version }), service.deleteOwnDraft(table.id, draft.id, { version: shown.version })]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const deleted = await db.case.findUniqueOrThrow({ where: { id: draft.id } });
    assert.ok(deleted.deletedAt);
    assert.equal(deleted.version, draft.version + 1);
    assert.equal(await db.operationLog.count({ where: { targetId: draft.id, action: 'CASE_DELETE' } }), 1);
    await assert.rejects(editor.record(table.id, draft.id));
    assert.equal(await db.customer.count({ where: { id: customer.id } }), 1);
    assert.equal(await db.caseFile.count({ where: { id: material.id } }), 1);

    // Pending and approved registrations remain protected.
    for (const status of ['PENDING', 'APPROVED']) {
      const row = await createDraft();
      await db.caseRegistration.create({ data: { caseId: row.id, tableId: table.id, caseVersion: row.version,
        recordVersion: row.version, submittedBy: lawyer.userId, reviewerId: other.userId, status } });
      assert.equal((await capability(row.id)).canDeleteOwnDraft, false);
      await assert.rejects(service.deleteOwnDraft(table.id, row.id, { version: row.version }));
      assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).deletedAt, null);
    }
    for (const status of ['WITHDRAWN', 'REJECTED']) {
      const row = await createDraft();
      await db.caseRegistration.create({ data: { caseId: row.id, tableId: table.id, caseVersion: row.version,
        recordVersion: row.version, submittedBy: lawyer.userId, reviewerId: other.userId, status } });
      assert.equal((await capability(row.id)).canDeleteOwnDraft, true);
      await service.deleteOwnDraft(table.id, row.id, { version: row.version });
      assert.ok((await db.case.findUniqueOrThrow({ where: { id: row.id } })).deletedAt);
    }
    const accepted = await createDraft();
    await db.case.update({ where: { id: accepted.id }, data: { status: 'ACCEPTED' } });
    assert.equal((await capability(accepted.id)).canDeleteOwnDraft, false);
    await assert.rejects(service.deleteOwnDraft(table.id, accepted.id, { version: accepted.version }));
    const linked = await createDraft();
    const contract = await db.contract.create({ data: { contractNo: randomUUID(), title: '合成关联合同', customerId: customer.id, amount: 100, contractType: 'FORMAL', status: 'DRAFT', createdBy: lawyer.userId } });
    await db.case.update({ where: { id: linked.id }, data: { contractId: contract.id } });
    assert.equal((await capability(linked.id)).canDeleteOwnDraft, false);
    await assert.rejects(service.deleteOwnDraft(table.id, linked.id, { version: linked.version }));
    const revoked = await createDraft();
    await db.collabMember.deleteMany({ where: { workspaceId: workspace.id, principalId: lawyer.userId } });
    await assert.rejects(service.deleteOwnDraft(table.id, revoked.id, { version: revoked.version }));
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: revoked.id } })).deletedAt, null);
  } finally {
    await clearTestApplicationData(db);
    await db.$disconnect();
  }
});
