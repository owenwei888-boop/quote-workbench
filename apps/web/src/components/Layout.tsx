import { BookOpen, ClipboardCheck, ClipboardList, Factory, FileText, FolderOpen, Kanban, KeyRound, LayoutDashboard, Link2, LogOut, Mail, Menu, MessageSquare, Package, Settings, ShieldCheck, ShoppingCart, Users, X } from 'lucide-react';
import { useEffect, useState, type ComponentType, type FormEvent } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from './Toast';
import { Button, Field, Input, Modal, Spinner, cn } from './ui';

type IconType = ComponentType<{ className?: string; size?: number }>;

interface NavItem {
  to: string;
  label: string;
  icon: IconType;
  badge?: string;
  permissions?: string[];
}

const NAV_SECTIONS: { section: string; items: NavItem[] }[] = [
  {
    section: '总览',
    items: [{ to: '/', label: '数据概览', icon: LayoutDashboard }],
  },
  {
    section: '核心业务',
    items: [
      { to: '/quotes/staging', label: '配单暂存栏', icon: ShoppingCart, permissions: ['staging.use'] },
      { to: '/quotes', label: '报价管理', icon: FileText, badge: '核心', permissions: ['quotes.view'] },
      { to: '/approvals', label: '报价审批', icon: ClipboardCheck, permissions: ['quotes.approve'] },
      { to: '/quotes/pi', label: '形式发票 PI', icon: ClipboardList, permissions: ['quotes.view'] },
      { to: '/share-links', label: '安全短链', icon: Link2, permissions: ['share.manage'] },
      { to: '/products', label: '产品与底价', icon: Package, permissions: ['products.view'] },
      { to: '/datasheets', label: '规格书工作台', icon: BookOpen, permissions: ['products.view'] },
      { to: '/customers', label: '客户管理', icon: Users, permissions: ['customers.view'] },
      { to: '/inbox', label: '消息中心', icon: MessageSquare, permissions: ['customers.view'] },
      { to: '/customers/board', label: '客户跟进看板', icon: Kanban, permissions: ['customers.view'] },
    ],
  },
  {
    section: '供应链与资料',
    items: [
      { to: '/suppliers', label: '供货工厂与货代', icon: Factory, permissions: ['suppliers.view'] },
      { to: '/assets/drive', label: '企业云盘', icon: FolderOpen, permissions: ['drive.public', 'drive.private'] },
    ],
  },
  {
    section: '资料与设置',
    items: [
      { to: '/me/email', label: '个人邮箱', icon: Mail },
      { to: '/settings', label: '基础资料', icon: Settings, permissions: ['settings.manage'] },
      { to: '/team', label: '账号与团队', icon: ShieldCheck, permissions: ['users.manage', 'audit.view'] },
      { to: '/rbac', label: '部门与角色', icon: KeyRound, permissions: ['rbac.manage'] },
    ],
  },
];

const PAGE_TITLES: Record<string, string> = {
  '/': '数据概览',
  '/quotes': '报价管理',
  '/approvals': '报价审批',
  '/quotes/pi': '形式发票 PI',
  '/quotes/staging': '配单暂存栏',
  '/share-links': '安全短链',
  '/products': '产品与底价',
  '/datasheets': '规格书工作台',
  '/customers': '客户管理',
  '/inbox': '消息中心',
  '/me/email': '个人邮箱',
  '/customers/board': '客户跟进看板',
  '/settings': '基础资料',
  '/suppliers': '供货工厂与货代',
  '/assets/drive': '企业云盘',
  '/team': '账号与团队',
  '/rbac': '部门与角色',
};

export default function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout, can } = useAuth();
  const pathname = location.pathname;
  const toast = useToast();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileNavOpen]);

  let pageTitle = PAGE_TITLES[pathname] ?? '报价工作台';
  if (pathname === '/quotes/pi') pageTitle = '形式发票 PI';
  else if (pathname === '/quotes/staging') pageTitle = '配单暂存栏';
  else if (pathname.startsWith('/quotes/')) pageTitle = '报价编辑器';

  const isItemActive = (to: string): boolean => {
    if (to === '/') return pathname === '/';
    if (to === '/quotes') {
      if (pathname === '/quotes') return true;
      if (pathname.startsWith('/quotes/')) {
        const rest = pathname.slice('/quotes/'.length);
        return rest.length > 0 && /^[0-9]+$/.test(rest);
      }
      return false;
    }
    if (to === '/quotes/pi') return pathname === '/quotes/pi';
    if (to === '/customers') return pathname === '/customers';
    if (to === '/customers/board') return pathname === '/customers/board';
    return pathname === to || pathname.startsWith(to + '/');
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  const openPasswordModal = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordError(null);
    setPasswordOpen(true);
  };

  const closePasswordModal = () => {
    if (passwordSaving) return;
    setPasswordOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordError(null);
  };

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPasswordError(null);
    if (!currentPassword) {
      setPasswordError('请输入当前密码');
      return;
    }
    if (newPassword.length < 6) {
      setPasswordError('新密码至少 6 位');
      return;
    }
    if (newPassword.length > 100) {
      setPasswordError('新密码不能超过 100 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError('新密码不能与当前密码相同');
      return;
    }
    setPasswordSaving(true);
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      toast.success('密码修改成功，其他设备已自动下线');
      setPasswordOpen(false);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      setPasswordSaving(false);
    }
  };

  const roleLabel = user?.roleName || (user?.role === 'admin' ? '管理员' : '销售');
  const isAdminRole = can('rbac.manage');
  const visibleSections = NAV_SECTIONS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.permissions || item.permissions.some((key) => can(key))),
  })).filter((group) => group.items.length > 0);

  const sidebarContent = (
    <>
      <div className="flex items-center gap-2.5 px-5 pb-5 pt-5">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 via-blue-500 to-indigo-500 text-white shadow-md shadow-blue-600/25">
          <FileText size={19} />
        </div>
        <div className="leading-tight">
          <div className="text-[15px] font-bold tracking-tight text-slate-900">报价工作台</div>
          <div className="mt-0.5 text-[9px] font-medium tracking-[0.16em] text-slate-400">EXPORT WORKBENCH</div>
        </div>
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-2.5 py-2">
        {visibleSections.map((group) => (
          <div key={group.section}>
            <div className="px-3 pb-1.5 text-[10px] font-semibold tracking-wider text-slate-400">{group.section}</div>
            <div className="space-y-1">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = isItemActive(item.to);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    onClick={() => setMobileNavOpen(false)}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'group flex items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] transition-all',
                      active
                        ? 'bg-white font-semibold text-blue-600 shadow-sm shadow-slate-900/5 ring-1 ring-slate-200/70'
                        : 'text-slate-600 hover:bg-white/60 hover:text-slate-900',
                    )}
                  >
                    <Icon
                      size={17}
                      className={active ? 'text-blue-600' : 'text-slate-400 transition-colors group-hover:text-slate-600'}
                    />
                    <span className="flex-1">{item.label}</span>
                    {item.badge ? (
                      <span
                        className={cn(
                          'rounded-full px-1.5 py-0.5 text-[9px] font-semibold tracking-wide',
                          active ? 'bg-blue-600 text-white' : 'bg-blue-50 text-blue-600',
                        )}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="p-3">
        <div className="rounded-2xl border border-white/70 bg-white/75 px-3 py-2.5 shadow-sm backdrop-blur">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-slate-800 to-slate-900 text-xs font-semibold text-white">
              {user?.name?.slice(0, 1) ?? '用'}
            </div>
            <div className="min-w-0 flex-1 leading-tight">
              <div className="truncate text-[13px] font-medium text-slate-800">{user?.name ?? '未登录'}</div>
              <div className="truncate text-[10px] text-slate-400">{roleLabel}</div>
            </div>
            <button
              type="button"
              onClick={() => void handleLogout()}
              title="退出登录"
              aria-label="退出登录"
              className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white hover:text-slate-700"
            >
              <LogOut size={15} />
            </button>
          </div>
          <button
            type="button"
            onClick={openPasswordModal}
            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white/80 py-1.5 text-[11px] font-medium text-slate-600 transition hover:border-blue-200 hover:text-blue-700"
          >
            <KeyRound size={12} />
            修改密码
          </button>
        </div>
      </div>
    </>
  );

  return (
    <div className="flex h-screen overflow-hidden">
      {/* 桌面侧边栏：>= lg 固定 240px；小屏默认折叠为抽屉 */}
      <aside className="relative z-10 hidden w-60 shrink-0 flex-col border-r border-white/60 bg-white/55 backdrop-blur-2xl lg:flex">
        {sidebarContent}
      </aside>

      {mobileNavOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden" role="presentation">
          <div className="absolute inset-0 bg-slate-950/40 backdrop-blur-[2px]" onClick={() => setMobileNavOpen(false)} aria-hidden="true" />
          <aside className="relative z-10 flex h-full w-60 max-w-[82vw] flex-col border-r border-white/60 bg-white/95 shadow-2xl backdrop-blur-2xl" aria-label="移动端导航">
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="关闭菜单"
              className="absolute right-3 top-5 z-10 rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
            >
              <X size={18} />
            </button>
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      {/* 主区域 */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/50 bg-white/35 px-3 backdrop-blur-xl sm:px-6">
          <div className="flex min-w-0 items-center gap-1.5 text-[13px] text-slate-500">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="打开菜单"
              aria-expanded={mobileNavOpen}
              className="mr-1 shrink-0 rounded-lg p-1.5 text-slate-500 transition hover:bg-white hover:text-slate-800 lg:hidden"
            >
              <Menu size={19} />
            </button>
            <span className="shrink-0 text-blue-600">工作台</span>
            <span className="hidden shrink-0 text-slate-300 sm:inline">/</span>
            <span className="truncate font-medium text-slate-800">{pageTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-xs sm:gap-3">
            <span
              className={cn(
                'max-w-[120px] truncate whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium ring-1 ring-inset',
                isAdminRole
                  ? 'bg-blue-50/80 text-blue-700 ring-blue-600/15'
                  : 'bg-amber-50/80 text-amber-700 ring-amber-600/20',
              )}
            >
              {roleLabel}
            </span>
            <span className="hidden text-slate-300 sm:inline">|</span>
            <span className="hidden text-[11px] text-slate-500 sm:inline">本地自用版 v0.25.1</span>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[1320px] px-3 py-5 sm:px-6 sm:py-7 lg:px-8">
            <Outlet />
          </div>
        </main>
      </div>

      <Modal
        open={passwordOpen}
        onClose={closePasswordModal}
        title="修改密码"
        subtitle="更新当前登录账号的密码；修改成功后其他设备会自动下线，当前设备保持登录。"
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={passwordSaving} onClick={closePasswordModal}>取消</Button>
            <Button type="submit" form="change-password-form" disabled={passwordSaving}>{passwordSaving ? <Spinner /> : <KeyRound size={15} />}{passwordSaving ? '提交中…' : '确认修改'}</Button>
          </>
        }
      >
        <form id="change-password-form" className="space-y-4" onSubmit={handleChangePassword}>
          <Field label="当前密码" required>
            <Input type="password" autoComplete="current-password" autoFocus required maxLength={200} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} placeholder="请输入当前密码" />
          </Field>
          <Field label="新密码" required hint="至少 6 位，最多 100 位，且不能与当前密码相同">
            <Input type="password" autoComplete="new-password" required minLength={6} maxLength={100} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="请输入新密码" />
          </Field>
          <Field label="确认新密码" required>
            <Input type="password" autoComplete="new-password" required minLength={6} maxLength={100} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="请再次输入新密码" />
          </Field>
          {passwordError ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700">
              {passwordError}
            </div>
          ) : null}
        </form>
      </Modal>
    </div>
  );
}
