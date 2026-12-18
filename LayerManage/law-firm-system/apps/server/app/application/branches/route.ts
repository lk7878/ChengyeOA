import type { OfficePolicy, Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { officeSchema, OfficeKind, decimal } from '../office/office-schema';
import { primaryOffice } from './scope';
import type { Settings } from './service';

type Tx = Prisma.TransactionClient;
async function officeOf(tx: Tx, id: string) {
  const user = await tx.user.findFirst({ where: { id, status: 'ENABLED' }, select: { employeeId: true } });
  return primaryOffice(tx, user?.employeeId);
}
export async function routeOffice(
  tx: Tx,
  policy: OfficePolicy,
  kind: OfficeKind,
  applicant: string,
  amount: unknown,
) {
  const schema = officeSchema(kind, policy.reviewerId);
  const office = await officeOf(tx, applicant);
  const p = await tx.branchProfile.findUnique({ where: { organizationId: office?.id ?? policy.organizationId } });
  if (!p) {
    check(
      !(await tx.branchProfile.count({ where: { organizationId: policy.organizationId } })),
      '仅本分所主职员工可以申请',
      403,
    );
    return schema;
  }
  const settings = p.settings as unknown as Settings;
  check(
    office?.id === policy.organizationId && settings.members?.reviewer?.[0] === policy.reviewerId,
    '请先核对分所归属及行政审批配置',
    409,
  );
  check((await officeOf(tx, policy.reviewerId))?.id === office.id, '行政审核人已调离，请先完成交接', 409);
  const follow = schema.nodes.find((n) => n.id === 'followup')!;
  schema.nodes = schema.nodes.filter((n) => n.id !== 'followup');
  schema.edges = schema.edges.filter((e) => e.from === 'start');
  let previous = 'review';
  const add = async (id: string, name: string, uid: string, central = false) => {
    const current = await officeOf(tx, uid);
    check(
      uid !== applicant && (central ? current?.isHeadquarters : current?.id === office.id),
      name + '无法办理，请先核对任职及回避关系',
      409,
    );
    schema.nodes.push({ ...follow, id, name, rule: { type: 'USER', ids: [uid] }, y: schema.nodes.length * 100 });
    schema.edges.push({ id: 'to-' + id, from: previous, to: id });
    previous = id;
  };
  if (kind === 'REIMBURSEMENT') {
    await add('director', '分所主任复核', settings.members.director[0]);
    if (settings.threshold && settings.hqReviewer && decimal(amount).gte(settings.threshold))
      await add('central', '总所复核', settings.hqReviewer, true);
  }
  schema.edges.push({ id: 'to-end', from: previous, to: 'end' });
  return schema;
}
export async function localApprovers(tx: Tx, applicant: string, ids: string[]) {
  const office = await officeOf(tx, applicant);
  if (!office || !(await tx.branchProfile.count({ where: { organizationId: office.id } }))) return ids;
  const result = [];
  for (const id of new Set(ids)) if ((await officeOf(tx, id))?.id === office.id) result.push(id);
  return result;
}
