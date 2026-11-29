import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import AppLayout from '@/components/layout/AppLayout';
import { useAuth } from '@/contexts/AuthContext';
import { rememberAuthReturn } from '@/lib/auth-return';
import AuthCallback from '@/pages/AuthCallback';
import Home from '@/pages/Home';
import DevAgents from '@/pages/DevAgents';
import Landing from '@/pages/Landing';
import { PaymentsPage } from '@/features/payments/routes';
import { WhatsAppPage } from '@/features/whatsapp/routes';
import { AssistantToolsPage, WebMcpProvider } from '@/features/webmcp';
import { mcpConnectionsRoute, mcpConsentRoute } from '@/features/mcp/routes';
import { TenantSiteGate, websiteEditorRoute, websitePublicRoute } from '@/features/website/routes';
import Login from '@/pages/Login';
import { BusinessProvider, useBusiness } from '@/features/business';
import { OnboardingPage } from '@/features/onboarding';

function FullPageSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <span className="size-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
    </div>
  );
}

/** D10's ProtectedRoute, plus remembering where to come back to after sign-in. */
function RequireAuth({ children }: { children: ReactNode }) {
  const { user, isLoading } = useAuth();
  const location = useLocation();
  if (isLoading) return <FullPageSpinner />;
  if (!user) {
    rememberAuthReturn(`${location.pathname}${location.search}${location.hash}`);
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

/** App pages need a finished onboarding; until then (no business / no onboardedAt) go to /onboarding. */
function RequireOnboarded({ children }: { children: ReactNode }) {
  const { isLoading, needsOnboarding } = useBusiness();
  if (isLoading) return <FullPageSpinner />;
  if (needsOnboarding) return <Navigate to="/onboarding" replace />;
  return <>{children}</>;
}

/** Signed-in users have no business on the sign-in page. */
function PublicOnly({ children }: { children: ReactNode }) {
  const { user, isLoading } = useAuth();
  if (isLoading) return <FullPageSpinner />;
  return user ? <Navigate to="/home" replace /> : <>{children}</>;
}

export default function App() {
  const { user } = useAuth();
  return (
    <TenantSiteGate>
      <WebMcpProvider enabled={!!user}>
        <BusinessProvider>
          <Routes>
            <Route path="/" element={<Landing />} />
            {websitePublicRoute}
            <Route
              path="/login"
              element={
                <PublicOnly>
                  <Login />
                </PublicOnly>
              }
            />
            <Route path="/auth/callback" element={<AuthCallback />} />
            {import.meta.env.DEV && <Route path="/agents" element={<DevAgents />} />}
            {mcpConsentRoute}
            <Route
              path="/onboarding"
              element={
                <RequireAuth>
                  <OnboardingPage />
                </RequireAuth>
              }
            />
            <Route
              element={
                <RequireAuth>
                  <RequireOnboarded>
                    <AppLayout />
                  </RequireOnboarded>
                </RequireAuth>
              }
            >
              <Route path="/home" element={<Home />} />
              {websiteEditorRoute}
              <Route path="/payments" element={<PaymentsPage />} />
              <Route path="/whatsapp" element={<WhatsAppPage />} />
              <Route path="/assistant-tools" element={<AssistantToolsPage />} />
              {mcpConnectionsRoute}
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BusinessProvider>
      </WebMcpProvider>
    </TenantSiteGate>
  );
}
