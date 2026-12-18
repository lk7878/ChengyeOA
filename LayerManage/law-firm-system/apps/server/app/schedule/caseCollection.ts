import { Subscription } from 'egg';
import { deliverCollectionReminders } from '../application/case/collection-reminder';

export default class CaseCollectionSchedule extends Subscription {
  static get schedule() {
    return { interval: '15m', type: 'worker', immediate: true, disable: process.env.EGG_SERVER_ENV === 'unittest' };
  }

  async subscribe() {
    await deliverCollectionReminders(this.ctx.prisma);
  }
}
