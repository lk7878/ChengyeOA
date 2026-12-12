import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@prisma/client';
import mm from 'egg-mock';
import { SessionService } from '../../app/application/auth/session-service';
import { JwtTokenService } from '../../app/domain/security/token-service';
import { cleanupCalendarAttachments } from '../../app/application/calendar/calendar-service';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
const JSZip = require('jszip');
process.env.EGG_TYPESCRIPT = 'true';
const app = mm.app();
let db: PrismaClient, users: {id:string}[], tokens: string[];
const payload = {title:'附件合成验收日程', startAt:'2030-01-01T08:00:00Z',endAt:'2030-01-01T09:00:00Z',visibility:'PRIVATE',invitees:[],reminders:[]};
const pdf = Buffer.from('%PDF-1.4\ncalendar attachment fixture\n%%EOF');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=', 'base64');
const auth = (i=0) => 'Bearer ' + tokens[i];
const upload = (name='材料.pdf', bytes=pdf, i=0, mutation=key()) => app.httpRequest().post('/api/v1/calendar/files')
  .set('Authorization',auth(i)).set('Idempotency-Key',mutation).send({name,content:bytes.toString('base64')});
const save = (data: object, id?:string, i=0) => app.httpRequest()[id?'patch':'post']('/api/v1/calendar/events'+(id?'/'+id:''))
  .set('Authorization',auth(i)).set('Idempotency-Key',key()).send({...payload,...data});
const read = (id:string, i=0, preview=false) => app.httpRequest().get('/api/v1/calendar/files/'+id+(preview?'?preview=1':''))
  .set('Authorization',auth(i));
const detail = (id:string, i=0) => app.httpRequest().get('/api/v1/calendar/events/'+id).set('Authorization',auth(i));
test.before(async()=>{ db=createTestPrisma(); await app.ready(); });
test.beforeEach(async()=>{
  await clearTestApplicationData(db);
  users=await Promise.all(['calendar-owner','calendar-guest','calendar-outsider'].map(username=>db.user.create({data:{username,password:'unused'}})));
  const sessions=new SessionService(db,new JwtTokenService('01234567890123456789012345678901'));
  tokens=await Promise.all(users.map(async user=>(await sessions.create(user.id,'PASSWORD',{})).accessToken));
});
test.after(async()=>{ await clearTestApplicationData(db); await db.$disconnect(); await app.close(); await mm.restore(); });

test('upload is authenticated, idempotent, bounded and validates contents, including Word documents',async()=>{
  await app.httpRequest().post('/api/v1/calendar/files').send({}).expect(401);
  const mutation=key(), file=(await upload('材料.pdf',pdf,0,mutation).expect(200)).body.data;
  assert.deepEqual((await upload('材料.pdf',pdf,0,mutation).expect(200)).body.data,file);
  assert.equal(await db.calendarAttachment.count(),1);
  assert.equal(file.bytes,undefined);
  await upload('其他.pdf',pdf,0,mutation).expect(409);
  await upload('假材料.pdf',Buffer.from('not a pdf')).expect(422);
  await upload('../材料.pdf').expect(422);
  await upload('图片.svg',Buffer.from('<svg/>')).expect(422);
  await upload('空.pdf',Buffer.alloc(0)).expect(422);
  await upload('超限.pdf',Buffer.alloc(10*1024*1024+3)).expect(422);
  const zip=new JSZip();
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Calendar attachment test</w:t></w:r></w:p></w:body></w:document>');
  const doc=await zip.generateAsync({type:'nodebuffer'});
  const word=(await upload('说明.docx',doc).expect(200)).body.data;
  assert.match(word.mimeType,/wordprocessingml/);
  assert.deepEqual((await read(word.id).expect(200)).body,doc);
  if (process.env.OA_PREVIEW_WASM_CLI) {
    const preview=await read(word.id,0,true).expect(200);
    assert.equal(preview.headers['x-oa-preview'],'pdf');
    assert.equal(preview.body.subarray(0,5).toString(),'%PDF-');
  }
  await upload('伪装.xlsx',doc).expect(422);
  zip.file('word/_rels/document.xml.rels','<Relationship TargetMode="External" Target="file:///secret"/>');
  await upload('外部链接.docx',await zip.generateAsync({type:'nodebuffer'})).expect(422);
  await read(file.id,1).expect(404);
  await app.httpRequest().get('/api/v1/calendar/files/'+file.id).expect(401);
});

test('private → invited → public → private attachments follow live access for preview and original download',async()=>{
  const file=(await upload().expect(200)).body.data;
  const image=(await upload('图片.png',png).expect(200)).body.data;
  const event=(await save({attachmentIds:[file.id,image.id]}).expect(200)).body.data;
  const response=await read(file.id).expect(200);
  assert.deepEqual(response.body,pdf);
  assert.equal(response.headers['cache-control'],'private, no-store');
  assert.match(response.headers['content-disposition'],/attachment/);
  assert.equal((await read(image.id,0,true).expect(200)).headers['x-oa-preview'],'image/png');
  await read(file.id,1,true).expect(404);
  await save({version:1,visibility:'INVITEES',invitees:[users[1].id]},event.id).expect(200); // old clients preserve attachments
  const guest=(await detail(event.id,1).expect(200)).body.data;
  assert.equal(guest.attachments.length,2); assert.equal(guest.attachments[0].bytes,undefined);
  await read(file.id,1).expect(200);
  assert.equal((await read(file.id,1,true).expect(200)).headers['x-oa-preview'],'pdf');
  await read(file.id,2).expect(404);
  await save({version:2,visibility:'PUBLIC'},event.id).expect(200);
  await read(file.id,2,true).expect(200);
  await save({version:3,visibility:'PRIVATE'},event.id).expect(200);
  await detail(event.id,1).expect(404);
  for(const account of [1,2]) for(const preview of [false,true]) await read(file.id,account,preview).expect(404);
  await read(file.id).expect(200);
});

test('cross-owner and cross-event attachment injection are rejected atomically; invitees cannot edit',async()=>{
  const file=(await upload().expect(200)).body.data;
  const other=(await upload('其他.pdf',pdf,1).expect(200)).body.data;
  await save({attachmentIds:[other.id]}).expect(404);
  assert.equal(await db.calendarEvent.count(),0);
  const event=(await save({attachmentIds:[file.id],visibility:'INVITEES',invitees:[users[1].id]}).expect(200)).body.data;
  await save({attachmentIds:[file.id]}).expect(404);
  await save({version:1,attachmentIds:[]},event.id,1).expect(403);
  await save({version:1,attachmentIds:[other.id]},event.id).expect(404);
  assert.equal((await detail(event.id).expect(200)).body.data.version,1);
  await read(file.id,1).expect(200);
});

test('removing an invite, removing an attachment and cancelling a calendar revoke direct URLs',async()=>{
  const file=(await upload().expect(200)).body.data;
  const second=(await upload('保留.pdf').expect(200)).body.data;
  const event=(await save({attachmentIds:[file.id,second.id],visibility:'INVITEES',invitees:[users[1].id]}).expect(200)).body.data;
  await save({version:1,visibility:'INVITEES',invitees:[]},event.id).expect(200);
  await read(file.id,1,true).expect(404);
  await save({version:1,attachmentIds:[]},event.id).expect(409);
  await read(file.id).expect(200);
  await save({version:2,attachmentIds:[second.id]},event.id).expect(200);
  await read(file.id).expect(404);
  await read(file.id,0,true).expect(404);
  await save({version:3,attachmentIds:[file.id]},event.id).expect(404);
  await app.httpRequest().post('/api/v1/calendar/events/'+event.id+'/cancel').set('Authorization',auth())
    .set('Idempotency-Key',key()).send({version:3}).expect(200);
  await read(second.id).expect(404);
  assert.deepEqual((await detail(event.id).expect(200)).body.data.attachments,[]);
});

test('concurrent attachment binding succeeds once; expired abandoned and removed files are cleaned without deleting linked files',async()=>{
  const file=(await upload().expect(200)).body.data;
  const results=await Promise.all([save({attachmentIds:[file.id]}),save({attachmentIds:[file.id]})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,404]);
  assert.equal(await db.calendarEvent.count(),1);
  const event=results.find(r=>r.status===200)!.body.data;
  const abandoned=(await upload('放弃.pdf').expect(200)).body.data;
  const expired=new Date(Date.now()-25*3600000);
  await db.calendarAttachment.updateMany({data:{createdAt:expired}});
  await read(abandoned.id).expect(404);
  await save({attachmentIds:[abandoned.id]}).expect(404);
  assert.equal((await cleanupCalendarAttachments(db)).count,1);
  await read(file.id).expect(200);
  await save({version:1,attachmentIds:[]},event.id).expect(200);
  assert.equal((await cleanupCalendarAttachments(db)).count,0);
  await db.calendarAttachment.update({where:{id:file.id},data:{removedAt:expired}});
  assert.equal((await cleanupCalendarAttachments(db)).count,1);
  assert.equal(await db.calendarAttachment.count(),0);
});
