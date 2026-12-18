import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHmac, randomUUID } from 'node:crypto'
import { Billing } from '../src/billing.js'
import { KnowledgePublication } from '../src/knowledge-publication.js'
import { OaTasks } from '../src/oa-tasks.js'
test('分所知识库只读、任务隔离、按调用时归属限额和签名月报', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'virtual-branch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const kb = new KnowledgePublication(root)
  kb.acl.update((data) => {
    data.a = { name: '甲所' }
    data.b = { name: '乙所' }
    data.common = { name: '通用' }
  })
  const perms = ['branch.library:a', 'branch.library:common']
  assert.deepEqual(
    kb.libraries('lawyer', perms).map((l) => l.id),
    ['a', 'common'],
  )
  assert.throws(() => kb.authorize('b', 'lawyer', 'read', perms))
  assert.throws(() => kb.authorize('a', 'lawyer', 'review', [...perms, 'knowledge.review']))
  assert.equal(kb.authorize('a', 'lawyer', 'read', perms).name, '甲所')
  const tasks = new OaTasks(root, kb, {})
  tasks.store.update((s) => {
    s.private = { id: 'private', owner: '甲律师' }
  })
  assert.equal(tasks.list('乙律师').length, 0)
  assert.throws(() => tasks.get('private', '乙律师'))
  const bill = new Billing(root, { clock: () => '2024-03-15T00:00:00.000Z' })
  bill.addPrice(
    { connection: 'c', model: 'm', input: '1', output: '1', effectiveAt: '2024-03-01T00:00:00Z' },
    'root',
  )
  const actor = { id: 'one', office: { id: 'a', personalLimit: 10, monthlyLimit: 11 } }
  function start(a) {
    return bill.start({
      actor: a,
      task: { id: 'task-' + a.id, oaUserId: a.id, title: 'private' },
      connection: 'c',
      model: 'm',
    })
  }
  function charge(a, amount) {
    bill.finish(start(a), { usage: { prompt_tokens: amount * 1000000, completion_tokens: 0 } })
  }
  charge(actor, 8)
  assert.deepEqual(bill.budget(actor), { warning: true, blocked: false })
  charge(actor, 2)
  assert.throws(() => start(actor), /预算/)
  const second = { ...actor, id: 'two' }
  charge(second, 1)
  assert.throws(() => start(second), /预算/)
  const other = { id: 'three', office: { id: 'b', monthlyLimit: 100 } }
  charge(other, 3)
  start(other)
  bill.start({ connection: 'system', model: 'm' })
  const secret = randomUUID(),
    { payload, signature } = bill.statement('2024-03', secret)
  assert.equal(
    signature,
    createHmac('sha256', secret)
      .update('branch-statement:v1:' + JSON.stringify(payload))
      .digest('hex'),
  )
  assert.deepEqual(
    payload.offices.map((o) => [o.id, o.amount, o.pending, o.users.length]),
    [
      ['a', '11.00', 0, 2],
      ['b', '3.00', 1, 1],
    ],
  )
  assert.equal(payload.unassigned.pending, 1)
  assert.ok(!JSON.stringify(payload).includes('private'))
  assert.throws(() => bill.statement('2024-03', 'short'))
})

test('签名月报下载要求管理员身份且不允许选择无效月份', async (t) => {
  const { default: Fastify } = await import('fastify')
  const { registerBilling } = await import('../src/billing-routes.js')
  const root = await mkdtemp(path.join(tmpdir(), 'branch-http-'))
  const before = {
    DATA_DIR: process.env.DATA_DIR,
    SMART_CASE_CLIENT_SECRET: process.env.SMART_CASE_CLIENT_SECRET,
  }
  process.env.DATA_DIR = root
  process.env.SMART_CASE_CLIENT_SECRET = randomUUID()
  const app = Fastify()
  t.after(async () => {
    await app.close()
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(root, { recursive: true, force: true })
  })
  app.decorate('aiPolicy', { connections: { list: () => ({ active: [] }) } })
  app.addHook('preHandler', async (req) => {
    req.oa = { id: 'test', isSystemSuperAdmin: req.headers['x-role'] === 'admin' }
  })
  await registerBilling(app)
  const url = '/api/billing/branch-statement?month=2024-03'
  assert.equal((await app.inject({ url })).statusCode, 403)
  const headers = { 'x-role': 'admin' }
  assert.equal((await app.inject({ url: url + 'X', headers })).statusCode, 400)
  const result = await app.inject({ url, headers })
  assert.equal(result.statusCode, 200)
  assert.match(result.headers['cache-control'], /no-store/)
  assert.match(result.headers['content-disposition'], /branch-2024-03.json/)
  const { payload, signature } = result.json()
  assert.equal(
    signature,
    createHmac('sha256', process.env.SMART_CASE_CLIENT_SECRET)
      .update('branch-statement:v1:' + JSON.stringify(payload))
      .digest('hex'),
  )
})
