import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTestPrisma } from '../helpers/test-database';

test('existing saved views expose the unique case number first and label 025 only as a historical serial', async () => {
  const db = createTestPrisma();
  try {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_table (id TEXT, source TEXT) ON COMMIT DROP');
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_field (id TEXT, "tableId" TEXT, name TEXT, options JSONB, archived BOOLEAN) ON COMMIT DROP');
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_view (id TEXT, "tableId" TEXT, config JSONB, version INT) ON COMMIT DROP');
      await tx.$executeRawUnsafe(`INSERT INTO collab_table VALUES ('cases','CASES')`);
      await tx.$executeRawUnsafe(`INSERT INTO collab_field VALUES ('serial','cases','案件编号ID','{"businessKey":"contractDisplayId"}',false),('number','cases','案件编号','{"businessKey":"caseNo"}',true)`);
      await tx.$executeRawUnsafe(`INSERT INTO collab_view VALUES ('view','cases','{"visibleFields":["serial"],"filters":[]}',1)`);
      const migration = await readFile('prisma/migrations/20261130180000_case_numbering/migration.sql', 'utf8');
      const presentation = migration.slice(migration.indexOf('-- Preserve field IDs'), migration.indexOf('INSERT INTO collab_field'));
      for (const statement of presentation.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
      const fields = await tx.$queryRaw<{id:string;archived:boolean;options:{displayName:string}}[]>`SELECT id, archived, options FROM collab_field`;
      assert.equal(fields.find(f => f.id === 'serial')!.options.displayName, '历史序号');
      assert.equal(fields.find(f => f.id === 'number')!.options.displayName, '案件编号');
      assert.equal(fields.find(f => f.id === 'number')!.archived, false);
      const views = await tx.$queryRaw<{config:{visibleFields:string[]}}[]>`SELECT config FROM collab_view`;
      assert.deepEqual(views[0].config.visibleFields, ['number', 'serial']);
    });
  } finally { await db.$disconnect(); }
});


test('retiring serial removes it from saved views without changing numbers, other columns or stored references', async () => {
  const db = createTestPrisma();
  try {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_table (id TEXT, source TEXT, "schemaVersion" INT) ON COMMIT DROP');
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_field (id TEXT, "tableId" TEXT, options JSONB, archived BOOLEAN) ON COMMIT DROP');
      await tx.$executeRawUnsafe('CREATE TEMP TABLE collab_view (id TEXT, "tableId" TEXT, config JSONB, version INT) ON COMMIT DROP');
      await tx.$executeRawUnsafe(`INSERT INTO collab_table VALUES ('cases','CASES',5)`);
      await tx.$executeRawUnsafe(`INSERT INTO collab_field VALUES ('serial','cases','{"businessKey":"contractDisplayId"}',false),('number','cases','{"businessKey":"caseNo"}',false)`);
      await tx.$executeRawUnsafe(`INSERT INTO collab_view VALUES ('view','cases','{"visibleFields":["number","serial","customer"],"widths":{"serial":100,"number":200},"sorts":[{"fieldId":"number","direction":"asc"}]}',1),('default','cases','{}',1)`);
      const sql = await readFile('prisma/migrations/20261201030000_retire_case_serial/migration.sql','utf8');
      for (const statement of sql.replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
      const fields = await tx.$queryRaw<{id:string;archived:boolean}[]>`SELECT id,archived FROM collab_field`;
      assert.equal(fields.length,2);
      assert.equal(fields.find(f=>f.id==='serial')!.archived,true);
      assert.equal(fields.find(f=>f.id==='number')!.archived,false);
      const views=await tx.$queryRaw<{id:string;config:unknown}[]>`SELECT id,config FROM collab_view`;
      assert.deepEqual(views.find(v=>v.id==='view')!.config,{visibleFields:['number','customer'],widths:{number:200},sorts:[{fieldId:'number',direction:'asc'}]});
      assert.deepEqual(views.find(v=>v.id==='default')!.config,{});
    });
  } finally { await db.$disconnect(); }
});
