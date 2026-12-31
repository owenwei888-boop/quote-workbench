import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import { Spinner } from './components/ui';
import { useAuth } from './lib/auth';
import ApprovalQueue from './pages/ApprovalQueue';
import Customers from './pages/Customers';
import CustomerBoard from './pages/CustomerBoard';
import Dashboard from './pages/Dashboard';
import Datasheets from './pages/Datasheets';
import EnterpriseDrive from './pages/EnterpriseDrive';
import Inbox from './pages/Inbox';
import Login from './pages/Login';
import MyEmail from './pages/MyEmail';
import Products from './pages/Products';
import ProformaInvoices from './pages/ProformaInvoices';
import QuoteEditor from './pages/QuoteEditor';
import Quotes from './pages/Quotes';
import Rbac from './pages/Rbac';
import ShareLinks from './pages/ShareLinks';
import Settings from './pages/Settings';
import StagingDeck from './pages/StagingDeck';
import Suppliers from './pages/Suppliers';
import TeamAudit from './pages/TeamAudit';

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-slate-400">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        element={
          <RequireAuth>
            <Layout />
          </RequireAuth>
        }
      >
        <Route index element={<Dashboard />} />
        <Route path="quotes" element={<Quotes />} />
        <Route path="approvals" element={<ApprovalQueue />} />
        <Route path="quotes/pi" element={<ProformaInvoices />} />
        <Route path="quotes/staging" element={<StagingDeck />} />
        <Route path="quotes/:id" element={<QuoteEditor />} />
        <Route path="share-links" element={<ShareLinks />} />
        <Route path="suppliers" element={<Suppliers />} />
        <Route path="assets/drive" element={<EnterpriseDrive />} />
        <Route path="inbox" element={<Inbox />} />
        <Route path="me/email" element={<MyEmail />} />
        <Route path="team" element={<TeamAudit />} />
        <Route path="rbac" element={<Rbac />} />
        <Route path="products" element={<Products />} />
        <Route path="datasheets" element={<Datasheets />} />
        <Route path="customers/board" element={<CustomerBoard />} />
        <Route path="customers" element={<Customers />} />
        <Route path="settings" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
