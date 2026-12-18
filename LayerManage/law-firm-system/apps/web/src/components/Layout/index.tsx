import ContextSidebar from './ContextSidebar';
import ChangePasswordDialog from '@/features/auth/components/ChangePasswordDialog';
import HighRiskOperationDialog from '@/features/auth/components/HighRiskOperationDialog';
import BusinessNavigation from '@/features/navigation/BusinessNavigation';
import { useMenuLabels } from '@/features/navigation/menu-labels';
import { menuChangeKey, useMenuStore } from '@/features/navigation/menu-store';
import { inPreviewFrame } from '@/features/authorization/preview-frame';
import PermissionPreview from '@/pages/SecurityRole/PermissionPreview';
import Modal from '@/components/DraggableModal';
import LiveNotifications from '@/features/notifications/LiveNotifications';
import ThemeToggle from '@/features/appearance/ThemeToggle';
import AppearanceSettings from '@/features/appearance/AppearanceSettings';
import { businessSources } from '@/features/crm/business-sources';
import { useEffect, useState, type ReactNode } from 'react';
import { Alert, Avatar, Breadcrumb, Button, Dropdown, Empty, Input, Result, Spin } from 'antd';
import Drawer from '@/components/DraggableDrawer';
import {
  AppstoreOutlined,
  BellOutlined,
  CloudOutlined,
  DashboardOutlined,
  HomeOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  SearchOutlined,
  SettingOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Link, useLocation } from 'react-router';
import { PRODUCT_NAME, PRODUCT_TITLE } from '@/product';
import { useAuthStore } from '@/stores/authStore';
import {
  areas,
  canOpen,
  entries,
  findEntry,
  legacyRedirects,
  visibleEntries,
} from '@/features/navigation/catalog';
import { UnifiedShellContext } from '@/features/navigation/shell-context';
import { useNavigationAuthorization } from '@/features/navigation/use-navigation-authorization';
import { isAuthorizationSummaryExpired } from '@/features/authorization/api';
import WorksheetCaseCreateGate from '@/features/navigation/WorksheetCaseCreateGate';
import './sidebar.css';
import './portal-header.css';

const icons = {
  home: <HomeOutlined />,
  drive: <CloudOutlined />,
  apps: <AppstoreOutlined />,
  analytics: <DashboardOutlined />,
  admin: <SettingOutlined />,
};

export default function MainLayout({ children }: { children: ReactNode }) {
  const { pathname, search: locationSearch } = useLocation();
  const portal = pathname === '/';
  const businessEditor =
    Object.values(businessSources).some((source) => source.path === pathname) &&
    !!new URLSearchParams(locationSearch).get('base');
  const [expanded, setExpanded] = useState(false);
  const [contextHidden, setContextHidden] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [search, setSearch] = useState('');
  const { userInfo, authorization, authorizationStatus, ensureAuthorization, logout } = useAuthStore();
  useNavigationAuthorization(pathname === '/workspaces');
  const loadMenu=useMenuStore(state=>state.load);
  const { labelFor, pathFor } = useMenuLabels();
  useEffect(()=>{
    if(authorizationStatus!=='ready')return;
    const reload=()=>{void loadMenu().catch(()=>undefined);};
    const storage=(event:StorageEvent)=>{if(event.key===menuChangeKey)reload();};
    const visible=()=>{if(!document.hidden)reload();};
    reload();window.addEventListener('storage',storage);window.addEventListener('focus',reload);
    document.addEventListener('visibilitychange',visible);
    const timer=window.setInterval(visible,15000);
    return()=>{clearInterval(timer);window.removeEventListener('storage',storage);window.removeEventListener('focus',reload);document.removeEventListener('visibilitychange',visible);};
  },[authorizationStatus,loadMenu]);
  const current = findEntry(legacyRedirects[pathname] || pathname);
  const area = areas.find((item) => item.id === current?.area) || areas[0];
  const available = visibleEntries(authorization, area.id).filter((item) => item.path !== area.path);
  const groups = [...new Set(available.map((item) => item.group))];
  const directoryKey = `chengye:directory-width:${authorization?.userId ?? userInfo?.id ?? 'guest'}:${area.id}`;
  const context = current && current.area !== 'drive' && !current.global && !businessEditor;
  const closeNavigation = () => setDrawer(false);
  const globalNav = (
    <nav aria-label="全局导航" className="unified-global-nav">
      {areas.map((item) => (
        <Link
          key={item.id}
          to={item.path}
          aria-label={labelFor(item.path,item.title)}
          aria-current={item.id === current?.area && !current.global ? 'page' : undefined}
          onClick={closeNavigation}
        >
          <span aria-hidden="true">{icons[item.id]}</span>
          <span>{labelFor(item.path,item.title)}</span>
        </Link>
      ))}
    </nav>
  );
  const contextNav = (
    <nav aria-label="当前区域目录" className="unified-context-nav">
      <Link className="unified-context-home" to={area.path} onClick={closeNavigation}>
        {area.title}
      </Link>
      {area.id==='home' && <Link to="/" aria-current={pathname==='/'?'page':undefined} onClick={closeNavigation}>首页</Link>}
      {area.id==='home'||area.id==='apps'||area.id==='analytics'||area.id==='admin'?<BusinessNavigation area={area.id} paths={available.map(e=>e.path)} current={current?.parent||current?.path} onNavigate={closeNavigation}/>:groups.map((group) => (
        <section key={group}>
          <h2>{group}</h2>
          {available
            .filter((item) => item.group === group)
            .map((item) => (
              <Link
                key={item.path}
                to={item.path}
                aria-current={(current?.parent || current?.path) === item.path ? 'page' : undefined}
                onClick={closeNavigation}
              >
                {labelFor(item.path,item.title)}
              </Link>
            ))}
        </section>
      ))}
      {!available.length && <p className="unified-muted">暂无可用入口</p>}
    </nav>
  );
  const toolAllowed = (path: string) => canOpen(entries.find((item) => item.path === path)!, authorization);
  const loading = authorizationStatus === 'idle' || authorizationStatus === 'loading';
  const valid = authorizationStatus === 'ready' && !isAuthorizationSummaryExpired(authorization);
  const body = loading ? (
    <div className="unified-state" aria-label="正在加载授权">
      <Spin />
    </div>
  ) : !valid ? (
    <div className="unified-state">
      <Alert
        type="error"
        title="无法确认当前权限"
        description="请重试后继续，当前受保护内容已隐藏。"
        action={
          <Button onClick={() => void ensureAuthorization(true).catch(() => undefined)}>重试授权</Button>
        }
      />
    </div>
  ) : !current ? (
    <Result status="404" title="页面不存在" extra={<Link to="/">返回承业中心</Link>} />
  ) : pathname === '/cases/new' && new URLSearchParams(locationSearch).get('table') ? (
    <WorksheetCaseCreateGate key={userInfo?.id + ':' + locationSearch} tableId={new URLSearchParams(locationSearch).get('table')!}>
      {children}
    </WorksheetCaseCreateGate>
  ) : !canOpen(current, authorization) ? (
    <Result
      status="403"
      title="无权访问此页面"
      subTitle="请联系管理员核对岗位与访问权限。"
      extra={<Link to="/">返回承业中心</Link>}
    />
  ) : (
    children
  );
  const searchItems = entries.filter(
    (item) =>
      !item.hidden && canOpen(item, authorization) && pathFor(item.path,item.group+' / '+item.title).includes(search.trim()),
  );
  return (
    <UnifiedShellContext.Provider value={true}>
      {!inPreviewFrame && <LiveNotifications />}
      <ChangePasswordDialog open={passwordOpen} onClose={() => setPasswordOpen(false)} />
      <HighRiskOperationDialog />
      {appearanceOpen && <AppearanceSettings key={userInfo?.id} onClose={() => setAppearanceOpen(false)} />}
      <div className={'unified-shell' + (portal ? ' unified-portal-shell' : '') + (expanded ? ' unified-expanded' : '')}>
        <a className="unified-skip" href="#unified-main">
          跳到主要内容
        </a>
        <header className="unified-header">
          <div className="unified-header-left">
            <Button
              className="unified-mobile-toggle"
              aria-label="打开全局导航"
              icon={<MenuUnfoldOutlined />}
              onClick={() => setDrawer(true)}
            />
            <Link className="unified-brand" title={PRODUCT_TITLE} to="/">
              {portal ? (
                <span className="office-wordmark">
                  <svg viewBox="0 0 54 46" width="46" height="40" aria-hidden="true" fill="currentColor">
                    <path d="M3 44 7 15 43 2l-2 8-27 9-2 17zM5 44l10-8 24-8 3-16 9-5-5 26z" />
                    <path d="m19 20 17-1-1 6-17 1z" />
                  </svg>
                  <span>重庆承业律师事务所<small>CHENGYE LAW FIRM</small></span>
                </span>
              ) : (
                <>
                  <span className="unified-brand-mark">承</span>
                  <span className="unified-brand-name">{PRODUCT_NAME}</span>
                </>
              )}
            </Link>
            {!portal && <Breadcrumb
              items={[
                { title: <Link to={area.path}>{area.title}</Link> },
                ...(current && current.path !== area.path ? [{ title: labelFor(current.path,current.title) }] : []),
              ]}
            />}
          </div>
          {portal && globalNav}
          <div className="unified-header-actions">
            {portal ? <span className="unified-theme-toggle"><ThemeToggle /></span> : <ThemeToggle />}
            {!inPreviewFrame && authorization?.isSystemSuperAdmin && <PermissionPreview name={userInfo?.name || userInfo?.username || '管理员'} />}
            <Button
              aria-label="查找功能入口"
              icon={<SearchOutlined />}
              onClick={() => {
                setSearch('');
                setSearchOpen(true);
              }}
            />
            {toolAllowed('/smart-case') && <Link className="unified-tool" aria-label="智慧办案" to="/smart-case" target="_blank" rel="noopener noreferrer">智慧办案</Link>}
            <Link aria-label="通知中心" title="通知中心" className="unified-notification" to="/notifications">
              <BellOutlined aria-hidden="true" />
            </Link>
            <Dropdown
              menu={{
                items: [
                  { key: 'appearance', label: '外观设置', onClick: () => setAppearanceOpen(true) },
                  { key: 'password', label: '修改密码', onClick: () => setPasswordOpen(true) },
                  { key: 'account', label: <Link to="/security/account">账号安全</Link> },
                  { key: 'logout', label: '退出登录', onClick: () => { void logout().catch(() => { /* The request interceptor displays the failure; keep the session available for retry. */ }); } },
                ],
              }}
              trigger={['click']}
            >
              <Button className="unified-account" aria-label="账号菜单">
                <Avatar size="small" icon={<UserOutlined />} />
                <span>{userInfo?.name || userInfo?.username || '账号'}</span>
              </Button>
            </Dropdown>
          </div>
        </header>
        <div className="unified-body">
          {!portal && <aside className="unified-global-rail">
            {globalNav}
            <Button
              aria-label={expanded ? '收起全局导航' : '展开全局导航'}
              icon={expanded ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
              onClick={() => setExpanded((value) => !value)}
            />
          </aside>}
          {!portal && context && !contextHidden && <ContextSidebar key={directoryKey} storageKey={directoryKey}>{contextNav}</ContextSidebar>}
          <div className="unified-content">
            {!portal && context && (
              <div className="unified-context-toggle">
                <Button
                  size="small"
                  type="text"
                  aria-label={contextHidden ? '展开区域目录' : '收起区域目录'}
                  icon={contextHidden ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                  onClick={() => setContextHidden((value) => !value)}
                >
                  {area.title}
                </Button>
              </div>
            )}
            <main
              id="unified-main"
              tabIndex={-1}
              className={
                (current?.area === 'drive' || businessEditor) && valid
                  ? 'unified-main unified-workspace'
                  : 'unified-main unified-page'
              }
            >
              {body}
            </main>
          </div>
        </div>
        <Drawer
          title="导航"
          placement="left"
          open={drawer}
          onClose={closeNavigation}
          className="unified-navigation-drawer"
          size={300}
        >
          {globalNav}
          {portal && toolAllowed('/smart-case') && (
            <Link className="unified-tool" to="/smart-case" target="_blank" rel="noopener noreferrer" onClick={closeNavigation}>智慧办案</Link>
          )}
          {context && contextNav}
        </Drawer>
        <Modal
          title="查找功能入口"
          open={searchOpen}
          onCancel={() => setSearchOpen(false)}
          footer={null}
          destroyOnHidden
        >
          <Input
            aria-label="搜索功能入口"
            placeholder="搜索已授权的应用或页面"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="unified-search-results">
            {searchItems.map((item) => (
              <Link key={item.path} to={item.path} onClick={() => setSearchOpen(false)}>
                {labelFor(item.path,item.title)}
                <small>
                  {item.global ? '全局工具' : areas.find((value) => value.id === item.area)?.title} ·{' '}
                  {pathFor(item.path,item.group)}
                </small>
              </Link>
            ))}
            {!searchItems.length && <Empty description="没有匹配的可用入口" />}
          </div>
        </Modal>
      </div>
    </UnifiedShellContext.Provider>
  );
}
