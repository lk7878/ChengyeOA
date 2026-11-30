import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

/** Explicit numbering setup for tests that create new cases; legacy fixtures still use direct inserts. */
export async function seedCaseNumbering(db: PrismaClient, ids?: string[]) {
  if (!ids) {
    const id = randomUUID();
    await db.organization.create({ data: { id, code: 'NUMBERING_TEST', name: '合成编号所', type: 'FIRM', path: '/' + id } });
    ids = [id];
  }
  const data = { prefix: 'CY', digits: 6, effectiveAt: new Date('2020-01-01'), branches: ids.map((organizationId, i) => ({ organizationId, code: 'TEST' + i })) };
  await db.caseNumberRule.upsert({ where: { version: 1 }, create: { version: 1, ...data }, update: data });
  return ids[0];
}
