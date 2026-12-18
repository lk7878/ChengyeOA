import { useEffect } from 'react';
import { notification } from 'antd';
import { useNavigate } from 'react-router';
import { notificationApi } from '@/api/organization';
import { useAuthStore } from '@/stores/authStore';
import { notificationTarget } from '@/pages/Notification/notification-target';
import type { Notification } from '@/types';

function isApprovalNotice(row: Notification) {
  return (row.type === 'APPROVAL' && ['WORKFLOW', 'APPROVAL_INSTANCE'].includes(row.relatedType ?? '')) ||
    (row.type === 'TASK' && row.relatedType === 'OFFICE_REQUEST');
}

function seenIds(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(value)) return value.filter(id => typeof id === 'string');
  } catch { /* Storage is optional. */ }
  return [];
}

/** Poll only the notice stream; never refresh the user's active form/table. */
export default function LiveNotifications() {
  const userId = useAuthStore(s => s.userInfo?.id);
  const authorization = useAuthStore(s => s.authorization);
  const [api, holder] = notification.useNotification();
  const navigate = useNavigate();
  useEffect(() => {
    if (!userId || authorization?.userId !== userId) return;
    let alive = true, running = false, firstPoll = true;
    const storageKey = 'oa-notice-seen:' + userId;
    const visible = new Set<string>();
    let seen = new Set(seenIds(storageKey));
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        const result = await notificationApi.list(
          { page: 1, pageSize: 100, isRead: 'false' }, { suppressGlobalError: true },
        );
        if (!alive) return;
        const rows = result.data.list;
        // A task may have been handled or withdrawn in another tab.
        const unread = new Set(rows.map(row => row.id));
        for (const id of visible) {
          if (!unread.has(id)) {
            api.destroy(id);
            visible.delete(id);
          }
        }
        for (const id of seenIds(storageKey)) seen.add(id);
        let shown = 0;
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          const approval = isApprovalNotice(row);
          const collection = row.type === 'REMINDER' && row.relatedType === 'CASE_COLLECTION';
          if (!approval && !collection && !['MENTION', 'CALENDAR'].includes(row.type)) continue;
          const route = notificationTarget(row, authorization);
          if ((approval || collection) && !route) continue;
          // Keep older unread items in the center without replaying the backlog every five seconds.
          if (shown >= 3 && (!approval || !firstPoll)) continue;
          seen.add(row.id);
          if (shown++ >= 3) continue;
          visible.add(row.id);
          api.info({
            key: row.id, title: row.title, description: row.content, duration: approval || collection ? 8 : 0,
            onClose: () => { visible.delete(row.id); },
            onClick: () => {
              if (!alive) return;
              if (route) navigate(route);
              api.destroy(row.id);
              visible.delete(row.id);
              void notificationApi.read(row.id).catch(() => undefined);
            },
          });
        }
        firstPoll = false;
        seen = new Set([...seen].slice(-1000));
        try { localStorage.setItem(storageKey, JSON.stringify([...seen])); } catch { /* In-memory fallback. */ }
      } catch { /* Durable notifications remain available in the notification center after retry. */ }
      finally { running = false; }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    window.addEventListener('focus', poll);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener('focus', poll);
      api.destroy();
    };
  }, [userId, authorization, api, navigate]);
  return holder;
}
