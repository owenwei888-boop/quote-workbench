import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { ArrowRight, Check, FileText, LockKeyhole } from 'lucide-react';
import { Button, Field, Input, Spinner } from '../components/ui';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';

const DEMO_ACCOUNTS = [
  {
    role: '管理员',
    email: 'admin@demo.local',
    password: 'admin123',
    hint: '可见底价、加点与利润，可编辑全部资料',
  },
  {
  role: '销售（只读报价）',
    email: 'sales@demo.local',
    password: 'sales123',
    hint: '只读视图：底价、加点、利润由服务端脱敏',
  },
];

export default function Login() {
  const { user, demoEnabled, loading, login } = useAuth();
  const navigate = useNavigate();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-slate-400">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }
  if (user) return <Navigate to="/" replace />;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!identifier.trim() || !password) {
      setError('请输入用户名或邮箱和密码');
      return;
    }
    setSubmitting(true);
    try {
      await login(identifier.trim(), password);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const fillDemo = (account: (typeof DEMO_ACCOUNTS)[number]) => {
    setIdentifier(account.email);
    setPassword(account.password);
    setError(null);
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden px-4 py-10">
      <div className="pointer-events-none absolute -left-24 top-8 h-80 w-80 rounded-full bg-blue-300/45 blur-3xl" />
      <div className="pointer-events-none absolute -right-20 bottom-0 h-96 w-96 rounded-full bg-violet-300/40 blur-3xl" />
      <div className="relative grid w-full max-w-4xl overflow-hidden rounded-[28px] border border-white/70 bg-white/55 shadow-2xl shadow-blue-900/10 backdrop-blur-2xl md:grid-cols-[1.05fr_1fr]">
        {/* 左侧品牌区 */}
        <div className="relative hidden overflow-hidden bg-gradient-to-br from-blue-500 via-blue-500/90 to-indigo-500 p-9 text-white md:flex md:flex-col">
          <div className="pointer-events-none absolute -right-16 -top-20 h-64 w-64 rounded-full bg-white/20 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-24 -left-10 h-56 w-56 rounded-full bg-cyan-300/20 blur-3xl" />

          <div className="relative flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 ring-1 ring-inset ring-white/30">
              <FileText size={20} />
            </div>
            <div className="leading-tight">
              <div className="text-[15px] font-semibold tracking-wide">报价工作台</div>
              <div className="mt-0.5 text-[10px] font-medium tracking-[0.18em] text-blue-100">EXPORT WORKBENCH</div>
            </div>
          </div>

          <div className="relative mt-12">
            <div className="inline-flex rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium tracking-wide text-blue-50 ring-1 ring-inset ring-white/25">外贸报价 · 自用版</div>
            <h1 className="mt-3 text-2xl font-semibold leading-snug tracking-tight">
              把报价算准，
              <br />
              把出单做快。
            </h1>
            <p className="mt-3 text-sm leading-6 text-blue-50/90">
              底价、汇率、加点、装柜估算与中英报价单在同一条链路上，所有金额由同一个可测试的计价引擎算出来。
            </p>
          </div>

          <ul className="relative mt-8 space-y-3 text-sm text-blue-50">
  {['阶梯底价自动取档，发单不改历史价', '成本加成率与毛利率分开看', '装柜 L1：体积 / 限重双约束', '部门 / 细粒度角色 / 可配置报价审批'].map(
              (item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-white/20 text-white">
                    <Check size={11} />
                  </span>
                  {item}
                </li>
              ),
            )}
          </ul>

          <div className="relative mt-auto pt-10 text-[11px] leading-5 text-blue-100/80">
          自建核心 + 飞书协作层 · 数据保存在自己的 SQLite · v0.25.1
          </div>
        </div>

        {/* 右侧登录表单 */}
        <div className="bg-white/60 p-7 backdrop-blur-xl sm:p-9">
          <div className="mb-6 flex items-center gap-2.5 md:hidden">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white">
              <FileText size={18} />
            </div>
            <div className="text-[15px] font-semibold text-slate-900">报价工作台</div>
          </div>

          <div className="flex items-center gap-2 text-xs font-medium tracking-wider text-blue-600">
            <LockKeyhole size={13} />
            登录
          </div>
          <h2 className="mt-2 text-xl font-semibold tracking-tight text-slate-900">欢迎回来</h2>
          <p className="mt-1.5 text-sm text-slate-500">用用户名或登录邮箱登录报价工作台。</p>

          <form className="mt-6 space-y-4" onSubmit={handleSubmit}>
            <Field label="用户名 / 登录邮箱" required>
              <Input
                type="text"
                autoComplete="username"
                placeholder="请输入用户名或邮箱"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
              />
            </Field>
            <Field label="密码" required>
              <Input
                type="password"
                autoComplete="current-password"
                placeholder="请输入密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>

            {error ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700">
                {error}
              </div>
            ) : null}

            <Button type="submit" className="h-10 w-full" disabled={submitting}>
              {submitting ? <Spinner /> : <ArrowRight size={16} />}
              {submitting ? '登录中…' : '登录'}
            </Button>
          </form>

          {demoEnabled ? (
            <div className="mt-7 rounded-xl border border-white/80 bg-white/70 p-3.5 shadow-sm">
              <div className="mb-2 text-[11px] font-medium tracking-wider text-slate-400">演示账号（点击填入）</div>
              <div className="space-y-1.5">
                {DEMO_ACCOUNTS.map((account) => (
                  <button
                    key={account.email}
                    type="button"
                    onClick={() => fillDemo(account)}
                    className="flex w-full items-start justify-between gap-3 rounded-lg bg-white/90 px-3 py-2 text-left ring-1 ring-slate-200/80 transition hover:ring-blue-300"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs font-medium text-slate-800">
                        {account.role}
                        <span className="ml-2 font-normal text-slate-400">{account.email}</span>
                      </span>
                      <span className="mt-0.5 block text-[11px] text-slate-400">{account.hint}</span>
                    </span>
                    <span className="mt-0.5 shrink-0 font-mono text-[11px] text-slate-500">{account.password}</span>
                  </button>
                ))}
              </div>
              <p className="mt-2.5 text-[11px] leading-4 text-slate-400">
                以上是默认演示数据，正式使用前请改密码；账号与角色由管理员在「账号与团队 / 部门与角色」维护。
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
