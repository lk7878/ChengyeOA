import { Subscription } from 'egg';
import { applyDueAppointments } from '../application/master-data/hr-appointment-service';
export default class HrAppointments extends Subscription {
  static get schedule(){return {interval:'1m',type:'worker',disable:process.env.EGG_SERVER_ENV==='unittest'};}
  async subscribe(){await applyDueAppointments(this.ctx.prisma);}
}
