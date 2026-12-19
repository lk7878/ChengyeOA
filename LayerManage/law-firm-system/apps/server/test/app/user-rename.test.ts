import assert from 'node:assert/strict';
import test from 'node:test';
import mm from 'egg-mock';
import { BcryptPasswordHasher } from '../../app/domain/security/password-hasher';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { createApiSession } from '../helpers/auth-session';

process.env.EGG_TYPESCRIPT = 'true';
const app = mm.app();
const db = createTestPrisma();
const password = 'Synthetic-login-245!';
let hash: string;
let administrator: { id: string; token: string };

async function account(username: string, code: string, system = false) {
  const user = await db.user.create({ data: { username, password: hash, mustChangePassword: false } });
  const role = await db.role.upsert({
    where: { code }, update: {}, create: { name: code, code, type: system ? 'SYSTEM' : 'BUSINESS' },
  });
  await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
  const { token } = await createApiSession(db, user.id, system ? 'MFA' : 'PASSWORD');
  return { id: user.id, token, roleId: role.id };
}

function update(id: string, data: Record<string, unknown>, token = administrator.token) {
  return app.httpRequest().put('/api/v1/users/' + id).set('Authorization', 'Bearer ' + token).send(data);
}

function login(username: string) {
  return app.httpRequest().post('/api/v1/auth/login').send({ username, password });
}

test.before(async () => {
  await app.ready();
  hash = await new BcryptPasswordHasher(4).hash(password);
});
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  administrator = await account('admin', 'SYSTEM_SUPER_ADMIN', true);
});
test.after(async () => {
  await clearTestApplicationData(db);
  await db.$disconnect();
  await app.close();
  await mm.restore();
});

test('管理员改正普通账号后原密码有效，保留员工、授权与资料，旧会话和登录挑战失效', async () => {
  const { id, token, roleId } = await account('lawyerr', 'LAWYER');
  const employee = await db.employee.create({ data: {
    employeeNo: 'QA-001', name: '虚拟律师', phone: '0', type: 'LAWYER', entryDate: new Date(),
  } });
  const before = await db.user.update({ where: { id }, data: { employeeId: employee.id } });
  const folder = await db.personalFile.create({ data: { ownerId: id, name: '虚拟资料', kind: 'FOLDER', accessPolicy: {} } });
  const second = await login('lawyerr').expect(200);
  const challenge = await db.authChallenge.create({ data: {
    userId: id, tokenHash: 'synthetic', type: 'PASSWORD_CHANGE', expiresAt: new Date(Date.now() + 60000),
  } });
  const response = await update(id, { username: '  Lawyer.01 ', expectedUsername: 'lawyerr' }).expect(200);
  assert.equal(response.body.data.username, 'lawyer.01');
  assert.equal(response.body.data.id, id);
  assert.equal(response.body.data.password, undefined);
  const after = await db.user.findUniqueOrThrow({ where: { id } });
  assert.equal(after.employeeId, employee.id);
  assert.equal(after.password, hash);
  assert.equal(after.credentialVersion, before.credentialVersion + 1);
  assert.equal(await db.userRole.count({ where: { userId: id, roleId, revokedAt: null } }), 1);
  assert.equal((await db.personalFile.findUniqueOrThrow({ where: { id: folder.id } })).ownerId, id);
  assert.ok((await db.authChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).consumedAt);
  assert.equal(await db.authSession.count({ where: { userId: id, revokedReason: 'USERNAME_CHANGED' } }), 2);
  for (const old of [token, second.body.data.token]) {
    await app.httpRequest().get('/api/v1/auth/me').set('Authorization', 'Bearer ' + old).expect(401);
  }
  await login('lawyerr').expect(401);
  const fresh = await login('lawyer.01').expect(200);
  assert.equal(fresh.body.data.mode, 'AUTHENTICATED');
  const me = await app.httpRequest().get('/api/v1/auth/me').set('Authorization', 'Bearer ' + fresh.body.data.token).expect(200);
  assert.equal(me.body.data.username, 'lawyer.01');
  const audit = await db.operationLog.findFirstOrThrow({ where: { action: 'RENAME_USER', targetId: id } });
  assert.equal(audit.userId, administrator.id);
  assert.equal(JSON.parse(audit.oldValues!).username, 'lawyerr');
  assert.equal(JSON.parse(audit.newValues!).username, 'lawyer.01');
  assert.ok(!JSON.stringify(audit).includes(hash));
});

test('同名、错误格式、过期编辑均不改变账号和会话，未改名不触发退出', async () => {
  const { id, token } = await account('correct', 'STAFF');
  const other = await account('reserved', 'STAFF');
  await db.user.update({ where: { id: other.id }, data: { status: 'DISABLED' } });
  await update(id, { username: ' Reserved ', status: 'DISABLED' }).expect(409);
  await update(id, { username: 'bad name' }).expect(400);
  await update(id, { username: 'next', expectedUsername: 'stale' }).expect(409);
  await update(id, { username: ' CORRECT ', status: 'ENABLED' }).expect(200);
  await app.httpRequest().get('/api/v1/auth/me').set('Authorization', 'Bearer ' + token).expect(200);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).username, 'correct');
  assert.equal(await db.operationLog.count({ where: { action: 'RENAME_USER' } }), 0);
});

test('有用户编辑权限的普通人员仍不能改名，超级管理员也不能改本人或其他管理账号', async () => {
  const editor = await account('editor', 'EDITOR');
  const target = await account('staff', 'STAFF');
  await db.role.update({ where: { id: editor.roleId }, data: {
    permissions: { create: { permission: { connect: { code: 'user.update' } } } },
  } });
  const scope = await db.dataScope.create({ data: { name: '全部', scopeType: 'ALL' } });
  await db.roleDataScope.create({ data: { roleId: editor.roleId, dataScopeId: scope.id, resource: 'user' } });
  await update(target.id, { username: 'oops', status: 'DISABLED' }, editor.token).expect(403);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'ENABLED');
  await update(target.id, { status: 'DISABLED' }, editor.token).expect(200);
  await update(target.id, { username: 'fixed' }).expect(200);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'DISABLED');
  await update(administrator.id, { username: 'other' }).expect(409);
  for (const code of ['SYSTEM_ADMIN', 'SYSTEM_SUPER_ADMIN']) {
    const admin = await account('qa.' + code.toLowerCase(), code, true);
    await update(admin.id, { username: 'other' }).expect(409);
  }
});

test('并发改为同一用户名仅允许一人成功，另一个账号保留原名', async () => {
  const first = await account('first', 'STAFF');
  const second = await account('second', 'STAFF');
  const results = await Promise.all([first, second].map(u => update(u.id, { username: 'shared' })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(await db.operationLog.count({ where: { action: 'RENAME_USER' } }), 1);
  assert.equal(await db.user.count({ where: { username: { in: ['first', 'second'] } } }), 1);
});
