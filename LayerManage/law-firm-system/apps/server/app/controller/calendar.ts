import { Controller } from 'egg';
import { CalendarService } from '../application/calendar/calendar-service';
import { servePreview } from '../application/files/preview';
export default class CalendarController extends Controller {
  private calendarService() { return new CalendarService(this.ctx.prisma, this.ctx.state.authorization); }
  private respond(data: unknown) { this.ctx.body = { code: 200, message: 'success', data }; }
  async index() { this.respond(await this.calendarService().events(this.ctx.query)); }
  async people() { this.respond(await this.calendarService().people(this.ctx.query.keyword)); }
  async upload() { this.respond(await this.calendarService().uploadAttachment(this.ctx.request.body, this.ctx.get('idempotency-key'))); }
  async file() {
    const service = this.calendarService(), file = await service.calendarAttachment(this.ctx.params.fileId);
    if (this.ctx.query.preview === '1') {
      await servePreview(this.ctx, file.name, file.bytes);
      // Office conversion is asynchronous: do not deliver it after a concurrent revocation.
      try { await service.assertAttachmentReadable(file.id); }
      catch (error) { this.ctx.body = null; throw error; }
    } else {
      this.ctx.set('Cache-Control', 'private, no-store');
      this.ctx.set('X-Content-Type-Options', 'nosniff');
      this.ctx.attachment(file.name);
      this.ctx.type = 'application/octet-stream';
      this.ctx.body = file.bytes;
    }
  }
  async show() { this.respond(await this.calendarService().eventDetail(this.ctx.params.id)); }
  async create() { this.respond(await this.calendarService().saveEvent(undefined, this.ctx.request.body, this.ctx.get('idempotency-key'))); }
  async update() { this.respond(await this.calendarService().saveEvent(this.ctx.params.id, this.ctx.request.body, this.ctx.get('idempotency-key'))); }
  async cancel() { this.respond(await this.calendarService().cancel(this.ctx.params.id, this.ctx.request.body, this.ctx.get('idempotency-key'))); }
  async respondInvitation() { this.respond(await this.calendarService().respond(this.ctx.params.id, this.ctx.request.body, this.ctx.get('idempotency-key'))); }
}
