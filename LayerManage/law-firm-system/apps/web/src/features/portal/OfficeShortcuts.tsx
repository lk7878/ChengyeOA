import {
  AuditOutlined, BellOutlined, CalendarOutlined, CloudOutlined, ContactsOutlined,
  DownloadOutlined, FolderOpenOutlined, PayCircleOutlined, SafetyOutlined,
} from '@ant-design/icons';
import { Link } from 'react-router';
import { visibleEntries } from '@/features/navigation/catalog';
import { useAuthStore } from '@/stores/authStore';

export default function OfficeShortcuts({
  downloads, lawyers,
}: {
  downloads: () => void;
  lawyers: () => void;
}) {
  const authorization = useAuthStore((state) => state.authorization);
  const allowed = new Set(visibleEntries(authorization).map((entry) => entry.path));
  const actions = [
    { label: '案件查询', icon: FolderOpenOutlined, path: '/cases' },
    { label: '待我审批', icon: AuditOutlined, path: '/approvals', query: '?role=TODO' },
    { label: '协同日历', icon: CalendarOutlined, path: '/calendar' },
    { label: '费用报销', icon: PayCircleOutlined, path: '/office-operations', query: '?kind=REIMBURSEMENT' },
    { label: '文件下载', icon: DownloadOutlined, open: downloads },
    { label: '律师名录', icon: ContactsOutlined, open: lawyers },
    { label: '我的文件', icon: CloudOutlined, path: '/workspaces', query: '?scope=mine' },
    { label: '通知中心', icon: BellOutlined, path: '/notifications' },
    { label: '账号安全', icon: SafetyOutlined, path: '/security/account' },
  ].filter(({ path }) => !path || allowed.has(path)).slice(0, 6);

  return (
    <section className="portal-panel office-shortcuts">
      <header>
        <h2>快捷入口</h2>
        {authorization?.isSystemSuperAdmin && <Link to="/admin/portal">管理首页</Link>}
      </header>
      <nav aria-label="快捷办公">
        {actions.map(({ label, icon: Icon, path, query, open }) => {
          const content = <><span aria-hidden="true"><Icon /></span>{label}</>;
          return path
            ? <Link key={label} to={path + (query || '')}>{content}</Link>
            : <button key={label} type="button" onClick={open}>{content}</button>;
        })}
      </nav>
    </section>
  );
}
