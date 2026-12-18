import { CollabField, CollabTable, PrismaClient } from '@prisma/client';
import type { AuthorizationContext } from '../authorization/authorization-service';
import { CollaborationService } from './collaboration-service';
import { fail, object, text } from './collaboration-policy';
import { isProspectTable } from './prospect-assignment';
import { worksheetContext } from './worksheet-business-grants';
import { recordFieldLevel } from './worksheet-roles';

export function signingTable(table: CollabTable, moduleSource: string | null) {
  // Older workbooks predate followSupportKind. Never convert an unrelated text column.
  return table.source === 'CUSTOM' && (table.followSupportKind === 'SIGNING_CONVERSION' ||
    (moduleSource === 'FOLLOWS' && !table.followSupportKind && table.name === '签约转化表'));
}
export const signingName = (field: CollabField) =>
  !field.archived && field.name === '客户姓名' && field.type === 'TEXT';

export async function prospectCustomer(db: PrismaClient, actor: AuthorizationContext,
  baseId: string, ref: string, medical: boolean) {
  const [tableId, id, ...rest] = ref.split(':');
  if (!tableId || !id || rest.length) fail('COLLAB_INVALID_VALUE');
  const source = new CollaborationService(db, await worksheetContext(db, actor, tableId));
  const { table, access, fields } = await source.tableAccess(tableId);
  if (!isProspectTable(table) || table.baseId !== baseId ||
    (medical && table.name !== '刘佳律师客资表')) fail('COLLAB_INVALID_SOURCE');
  const {record} = await source.record(tableId, id);
  const nameField=fields.find(f=>f.name==='客户姓名' && f.type==='TEXT');
  if (!nameField || (access.viewIds && !(await source.prospectNames(tableId,nameField,fields,access,'',id)).length)) fail('COLLAB_NOT_FOUND',404);
  const read = (...names: string[]) => {
    const field = fields.find(f => names.includes(f.name) && ['TEXT','PHONE'].includes(f.type));
    if (!field || access.masked?.includes(field.id) || recordFieldLevel(access,id,field.id)<2) return null;
    return record.values[field.id] ?? null;
  };
  const customerName = text(read('客户姓名'));
  return { id, customerName, ...(medical ? {
    phone: read('联系方式','联系电话'), region: read('地区'), wechat: read('微信名'), douyinName: read('抖音号'),
  } : {}) };
}

export async function prospectOptions(db: PrismaClient, actor: AuthorizationContext,
  baseId: string, keyword: string, medical: boolean) {
  const sources = await db.collabTable.findMany({where:{baseId, source:'CUSTOM', archived:false,
    name:medical ? '刘佳律师客资表' : {contains:'客资'}},orderBy:[{position:'asc'},{id:'asc'}]});
  const options: {value:string;label:string}[] = [];
  for (const table of sources) {
    try {
      const svc = new CollaborationService(db, await worksheetContext(db,actor,table.id));
      const {fields,access} = await svc.tableAccess(table.id);
      const name = fields.find(f=>f.name==='客户姓名' && f.type==='TEXT');
      if (!name || access.masked?.includes(name.id) || access.conditional?.includes(name.id)) continue;
      const rows = await svc.prospectNames(table.id, name, fields, access, keyword.trim());
      for (const row of rows) {
        const duplicate = rows.some(other=>other.id!==row.id && other.name===row.name);
        options.push({value:table.id+':'+row.id,label:row.name+' · '+table.name+(duplicate?' · '+row.id.slice(-6):'')});
      }
    } catch(e) {
      if (!['COLLAB_FORBIDDEN','COLLAB_NOT_FOUND','COLLAB_FIELD_UNAVAILABLE'].includes((e as {code:string}).code)) throw e;
    }
  }
  return options;
}

export async function signingOptions(db: PrismaClient, actor: AuthorizationContext, tableId:string, keyword:string) {
  const {table,fields,moduleSource} = await new CollaborationService(db,actor).tableAccess(tableId);
  const name = fields.find(signingName);
  if (!signingTable(table,moduleSource) || !name || object(name.options).worksheetMasked) fail('COLLAB_INVALID_SOURCE');
  return prospectOptions(db,actor,table.baseId,keyword,false);
}
