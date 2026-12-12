import { AppointmentService, type AppointmentView } from '../crm/appointment-service';
import { Prisma, PrismaClient, CalendarEvent } from '@prisma/client';
import { CollaborationService } from '../collaboration/collaboration-service';
import { boolean, choice, exact, fail, integer, strings, text } from '../collaboration/collaboration-policy';
import { createHash } from 'node:crypto';
import { APPROVAL_FILE_LIMIT, validateApprovalFile } from '../../domain/approval/approval-file-validation';

export const calendarLock = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('calendar-reminders', 0))`;
function date(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value)))
    fail('CALENDAR_INVALID_TIME');
  return new Date(value);
}
const eventInclude = { invitations: true, reminders: { orderBy: { minutesBefore: 'desc' as const } } };
const attachmentSelect = { id: true, name: true, mimeType: true, size: true };
const draftCutoff = () => new Date(Date.now() - 24 * 3600000);
const attachmentTotalLimit = 100 * 1024 * 1024;

export class CalendarService extends CollaborationService {
  async uploadAttachment(raw: unknown, key: string) {
    const input = exact(raw, ['name', 'content']);
    const name = text(input.name, 200);
    if (typeof input.content !== 'string' || !input.content.length || input.content.length > 4 * Math.ceil(APPROVAL_FILE_LIMIT / 3))
      fail('CALENDAR_ATTACHMENT_SIZE');
    if (input.content.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.content)) fail('CALENDAR_ATTACHMENT_INVALID');
    const bytes = Buffer.from(input.content, 'base64');
    let mimeType: string;
    try { mimeType = validateApprovalFile(name, bytes); }
    catch { fail('CALENDAR_ATTACHMENT_INVALID'); }
    const hash = createHash('sha256').update(bytes).digest('hex');
    return this.write(key, ['calendar.upload', name, hash], async tx => {
      await calendarLock(tx);
      const pending = await tx.calendarAttachment.aggregate({ where: { ownerId: this.actor.userId, eventId: null,
        createdAt: { gt: draftCutoff() } }, _sum: { size: true }, _count: true });
      if (pending._count >= 100 || (pending._sum.size || 0) + bytes.length > attachmentTotalLimit)
        fail('CALENDAR_ATTACHMENT_QUOTA');
      return tx.calendarAttachment.create({ data: { ownerId: this.actor.userId, name, mimeType, size: bytes.length, bytes }, select: attachmentSelect });
    });
  }
  private readableAttachment(id: string): Prisma.CalendarAttachmentWhereInput {
    return { id, removedAt: null, OR: [
      { eventId: null, ownerId: this.actor.userId, createdAt: { gt: draftCutoff() } },
      { event: { cancelledAt: null, ...this.visible() } },
    ] };
  }
  async assertAttachmentReadable(id: string) {
    if (!await this.db.calendarAttachment.count({ where: this.readableAttachment(id) })) fail('CALENDAR_ATTACHMENT_NOT_FOUND', 404);
  }
  async calendarAttachment(id: string) {
    // Filter by live calendar visibility in the same query that reads the bytes.
    const file = await this.db.calendarAttachment.findFirst({ where: this.readableAttachment(id),
      select: { ...attachmentSelect, bytes: true } });
    if (!file) fail('CALENDAR_ATTACHMENT_NOT_FOUND', 404);
    return file;
  }
  private visible(): Prisma.CalendarEventWhereInput {
    return { OR: [{ ownerId: this.actor.userId }, { visibility: 'PUBLIC' },
      { visibility: 'INVITEES', invitations: { some: { userId: this.actor.userId } } }] };
  }
  async people(keyword = '') {
    const users = await this.db.user.findMany({ where: { status: 'ENABLED', OR: [
      { username: { contains: keyword.slice(0, 80), mode: 'insensitive' } },
      { employee: { name: { contains: keyword.slice(0, 80) } } },
    ] }, select: { id: true, username: true, employee: { select: { name: true } } }, orderBy: { username: 'asc' }, take: 50 });
    return users.map(u => ({ id: u.id, name: u.employee?.name || u.username, username: u.username }));
  }
  async events(raw: unknown) {
    const input = exact(raw, ['from', 'to', 'type']);
    const type = choice(input.type ?? 'ALL', ['ALL', 'EVENT', 'VISIT']);
    const from = date(input.from), to = date(input.to);
    if (to <= from || to.getTime() - from.getTime() > 93 * 86400000) fail('CALENDAR_INVALID_TIME');
    const rows = type === 'VISIT' ? [] : await this.db.calendarEvent.findMany({ where: { ...this.visible(), cancelledAt: null,
      startAt: { lt: to }, endAt: { gt: from } }, include: eventInclude, orderBy: [{ startAt: 'asc' }, { id: 'asc' }], take: 501 });
    const visits = type !== 'EVENT' && (this.actor.isSystemSuperAdmin || this.actor.permissionCodes.includes('appointment.read'))
      ? await this.appointments().calendarAppointments(from, to) : [];
    const combined = [...rows.map(e => ({ ...e, type: 'EVENT', mine: e.ownerId === this.actor.userId,
      myResponse: e.invitations.find(i => i.userId === this.actor.userId)?.status })), ...visits.map(visitEvent)]
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id));
    return { rows: combined.slice(0, 500), truncated: combined.length > 500 };
  }
  private appointments() {
    return new AppointmentService(this.db, { actorUserId: this.actor.userId }, this.actor);
  }

  async eventDetail(id: string) {
    if (id.startsWith('visit:')) {
      const visit = await this.appointments().getAppointment(id.slice(6));
      return { ...visitEvent(visit), recordUrl: '/leads/' + encodeURIComponent(visit.leadId), people: [] as {id:string;name:string;username:string}[],
        canConfirmVisit: ['PENDING', 'CONFIRMED'].includes(visit.status) &&
          (this.actor.isSystemSuperAdmin || this.actor.permissionCodes.includes('appointment.visit')) };
    }
    const event = await this.db.calendarEvent.findFirst({ where: { id, ...this.visible() }, include: eventInclude });
    if (!event) fail('CALENDAR_NOT_FOUND', 404);
    const people = await this.db.user.findMany({ where: { id: { in: [event.ownerId, ...event.invitations.map(i => i.userId)] } },
      select: { id: true, username: true, employee: { select: { name: true } } } });
    let recordUrl: string | null = null;
    if (event.tableId && event.recordId) {
      try { recordUrl = await this.recordLink(event.tableId, event.recordId); }
      catch (error) { if (![403, 404].includes(Number((error as {status?:number}).status))) throw error; }
    }
    const attachments = event.cancelledAt ? [] : await this.db.calendarAttachment.findMany({
      where: { eventId: event.id, removedAt: null, event: { cancelledAt: null, ...this.visible() } }, select: attachmentSelect, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return { ...event, attachments, mine: event.ownerId === this.actor.userId,
      myResponse: event.invitations.find(i => i.userId === this.actor.userId)?.status,
      people: people.map(u => ({ id: u.id, name: u.employee?.name || u.username, username: u.username })), recordUrl };
  }
  async recordLink(tableId: string, recordId: string) {
    await this.record(tableId, recordId);
    const table = await this.db.collabTable.findUniqueOrThrow({ where: { id: tableId } });
    return '/workspaces?' + new URLSearchParams({ base: table.baseId, table: tableId, record: recordId });
  }
  async saveEvent(id: string | undefined, raw: unknown, key: string) {
    const input = exact(raw, ['title', 'description', 'location', 'startAt', 'endAt', 'important', 'visibility',
      'invitees', 'reminders', 'tableId', 'recordId', 'version', 'attachmentIds']);
    const attachmentIds = input.attachmentIds === undefined ? undefined : strings(input.attachmentIds, 20);
    const startAt = date(input.startAt), endAt = date(input.endAt);
    if (endAt <= startAt) fail('CALENDAR_INVALID_TIME');
    const visibility = choice(input.visibility ?? 'PRIVATE', ['PRIVATE', 'INVITEES', 'PUBLIC']);
    const invitees = strings(input.invitees ?? [], 100).filter(u => u !== this.actor.userId);
    if (visibility === 'PRIVATE' && invitees.length) fail('CALENDAR_PRIVATE_INVITE');
    if (!Array.isArray(input.reminders) || input.reminders.length > 10) fail('CALENDAR_INVALID_REMINDERS');
    const reminders = [...new Set(input.reminders.map(v => integer(v, 0, 40320)))];
    const tableId = input.tableId ? text(input.tableId) : null, recordId = input.recordId ? text(input.recordId) : null;
    if (!!tableId !== !!recordId) fail('CALENDAR_INVALID_LINK');
    if (tableId && recordId) await this.recordLink(tableId, recordId);
    const data = { title: text(input.title, 200), description: input.description ? text(input.description, 5000) : '',
      location: input.location ? text(input.location, 300) : '', startAt, endAt,
      important: boolean(input.important ?? false), visibility, tableId, recordId };
    return this.write(key, ['calendar.save', id, input], async tx => {
      await calendarLock(tx);
      const old = id ? await tx.calendarEvent.findUnique({ where: { id }, include: eventInclude }) : null;
      if (id && (!old || old.cancelledAt)) fail('CALENDAR_NOT_FOUND', 404);
      if (old && old.ownerId !== this.actor.userId) fail('COLLAB_FORBIDDEN', 403);
      if (old && old.version !== integer(input.version)) fail('CALENDAR_VERSION_CONFLICT', 409);
      if (await tx.user.count({ where: { id: { in: invitees }, status: 'ENABLED' } }) !== invitees.length)
        fail('CALENDAR_INVALID_INVITEE');
      if (attachmentIds) {
        const attachments = await tx.calendarAttachment.findMany({ where: { id: { in: attachmentIds }, ownerId: this.actor.userId,
          removedAt: null, OR: [{ eventId: null, createdAt: { gt: draftCutoff() } }, ...(old ? [{ eventId: old.id }] : [])] },
          select: { id: true, size: true } });
        if (attachments.length !== attachmentIds.length) fail('CALENDAR_ATTACHMENT_NOT_FOUND', 404);
        if (attachments.reduce((sum, file) => sum + file.size, 0) > attachmentTotalLimit) fail('CALENDAR_ATTACHMENT_QUOTA');
      }
      const event = old ? await tx.calendarEvent.update({ where: { id: old.id }, data: { ...data, version: { increment: 1 } } })
        : await tx.calendarEvent.create({ data: { ...data, ownerId: this.actor.userId } });
      if (attachmentIds) {
        await tx.calendarAttachment.updateMany({ where: { eventId: event.id, removedAt: null, id: { notIn: attachmentIds } }, data: { removedAt: new Date() } });
        await tx.calendarAttachment.updateMany({ where: { id: { in: attachmentIds } }, data: { eventId: event.id } });
      }
      const moved = old && (old.startAt.getTime() !== startAt.getTime() || old.endAt.getTime() !== endAt.getTime());
      await tx.calendarInvitation.deleteMany({ where: { eventId: event.id, userId: { notIn: invitees } } });
      for (const userId of invitees) await tx.calendarInvitation.upsert({ where: { eventId_userId: { eventId: event.id, userId } },
        create: { eventId: event.id, userId }, update: moved ? { status: 'PENDING', respondedAt: null } : {} });
      await tx.calendarReminder.deleteMany({ where: { eventId: event.id } });
      await tx.calendarReminder.createMany({ data: reminders.map(minutesBefore => ({ eventId: event.id, minutesBefore,
        dueAt: new Date(startAt.getTime() - minutesBefore * 60000),
        // Preserve delivered nodes on a description-only edit; changing the time schedules new nodes.
        processedAt: !moved ? old?.reminders.find(r => r.minutesBefore === minutesBefore)?.processedAt : null,
      })) });
      const recipients = [...new Set([...invitees, ...(old?.invitations.map(i => i.userId) ?? [])])];
      for (const userId of recipients) await calendarNotice(tx, event, userId,
        invitees.includes(userId) ? old ? '日程已更新，请查看安排' : '你收到一项日程邀请' : '日程邀请已撤回', `change:${event.version}`);
      await auditCalendar(tx, this.actor.userId, old ? 'CALENDAR_UPDATE' : 'CALENDAR_CREATE', event.id, old,
        { ...event, ...(attachmentIds ? { attachmentIds } : {}) });
      return event;
    });
  }
  async respond(id: string, raw: unknown, key: string) {
    const input = exact(raw, ['status', 'version']);
    const status = choice(input.status, ['ACCEPTED', 'DECLINED', 'TENTATIVE']);
    return this.write(key, ['calendar.rsvp', id, input], async tx => {
      await calendarLock(tx);
      const event = await tx.calendarEvent.findUnique({ where: { id } });
      if (!event || event.cancelledAt) fail('CALENDAR_NOT_FOUND', 404);
      if (event.version !== integer(input.version)) fail('CALENDAR_VERSION_CONFLICT', 409);
      const old = await tx.calendarInvitation.findUnique({ where: { eventId_userId: { eventId: id, userId: this.actor.userId } } });
      if (!old) fail('COLLAB_FORBIDDEN', 403);
      if (old.status === status) return old;
      const result = await tx.calendarInvitation.update({ where: { id: old.id }, data: { status, respondedAt: new Date() } });
      await calendarNotice(tx, event, event.ownerId, '受邀成员更新了日程回复', `rsvp:${result.id}:${result.respondedAt!.getTime()}`);
      await auditCalendar(tx, this.actor.userId, 'CALENDAR_RSVP', id, old, result);
      return result;
    });
  }
  async cancel(id: string, raw: unknown, key: string) {
    const input = exact(raw, ['version']);
    return this.write(key, ['calendar.cancel', id, input], async tx => {
      await calendarLock(tx);
      const event = await tx.calendarEvent.findUnique({ where: { id }, include: eventInclude });
      if (!event || event.cancelledAt) fail('CALENDAR_NOT_FOUND', 404);
      if (event.ownerId !== this.actor.userId) fail('COLLAB_FORBIDDEN', 403);
      if (event.version !== integer(input.version)) fail('CALENDAR_VERSION_CONFLICT', 409);
      const result = await tx.calendarEvent.update({ where: { id }, data: { cancelledAt: new Date(), version: { increment: 1 } } });
      for (const invite of event.invitations) await calendarNotice(tx, event, invite.userId, '日程已取消', `cancel:${result.version}`);
      await auditCalendar(tx, this.actor.userId, 'CALENDAR_CANCEL', id, event, result);
      return result;
    });
  }
}
async function auditCalendar(tx: Prisma.TransactionClient, userId: string, action: string, targetId: string, before: unknown, after: unknown) {
  await tx.operationLog.create({ data: { userId, action, targetType: 'CALENDAR_EVENT', targetId,
    oldValues: JSON.stringify(before), newValues: JSON.stringify(after) } });
}

/** Abandoned uploads and detached files expire; linked materials are never deleted by this job. */
export async function cleanupCalendarAttachments(db: PrismaClient, now = new Date()) {
  const cutoff = new Date(now.getTime() - 24 * 3600000);
  return db.$transaction(async tx => {
    await calendarLock(tx);
    return tx.calendarAttachment.deleteMany({ where: { OR: [
      { eventId: null, createdAt: { lte: cutoff } }, { removedAt: { lte: cutoff } },
    ] } });
  });
}
async function calendarNotice(tx: Prisma.TransactionClient, event: CalendarEvent, userId: string, title: string, key: string) {
  await tx.notification.upsert({ where: { deduplicationKey: `calendar:${event.id}:${key}:${userId}` }, update: {},
    create: { userId, type: 'CALENDAR', title, content: '点击打开日程，查看安排及参与状态。',
      relatedType: 'CALENDAR_EVENT', relatedId: event.id, routeUrl: '/calendar?event=' + event.id,
      deduplicationKey: `calendar:${event.id}:${key}:${userId}` } });
}

/** Persisted due jobs catch up after downtime. Job completion and recipient notifications commit together. */
export async function deliverCalendarReminders(db: PrismaClient, now = new Date()) {
  return db.$transaction(async tx => {
    await calendarLock(tx);
    const due = await tx.calendarReminder.findMany({ where: { processedAt: null, dueAt: { lte: now },
      event: { cancelledAt: null } }, orderBy: { dueAt: 'asc' }, take: 100, include: {
        event: { include: { invitations: { where: { status: 'ACCEPTED' } } } },
      } });
    let sent = 0;
    for (const job of due) {
      const recipients = await tx.user.findMany({ where: { status: 'ENABLED', id: { in: [job.event.ownerId,
        ...job.event.invitations.map(i => i.userId)] } }, select: { id: true } });
      for (const recipient of recipients) {
        await calendarNotice(tx, job.event, recipient.id,
          now.getTime() - job.dueAt.getTime() > 60000 ? '日程提醒（离线期间到期，现已补发）' : '日程即将开始',
          `reminder:${job.id}`);
        sent++;
      }
      await tx.calendarReminder.update({ where: { id: job.id }, data: { processedAt: now } });
    }
    return { jobs: due.length, sent };
  }, { timeout: 30000 });
}

function visitEvent(visit: Omit<AppointmentView,'status'> & {status:string}) {
  return { id: 'visit:' + visit.id, type: 'VISIT', appointmentId: visit.id, title: '客户到访 · ' + visit.appointmentNo,
    description: visit.remark || '', location: visit.channel === 'ONSITE' ? '现场到访' : '线上沟通',
    startAt: visit.scheduledAt, endAt: new Date(visit.scheduledAt.getTime() + 1),
    status: visit.status, important: false, visibility: 'BUSINESS', mine: false, version: 1,
    ownerId: visit.createdBy, invitations: [] as {userId:string;status:string}[], reminders: [] as {minutesBefore:number}[],
    cancelledAt: ['CANCELLED', 'RESCHEDULED', 'NOSHOW'].includes(visit.status) ? visit.updatedAt : null };
}
