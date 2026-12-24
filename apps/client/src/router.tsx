import { createBrowserRouter, type RouteObject } from 'react-router';
import { AppShell } from './components/AppShell';
import { RequireAuth } from './components/RequireAuth';
import {
  CheckEmailPage,
  LogInPage,
  ResetNewPage,
  ResetRequestPage,
  ResetSentPage,
  SignUpEmailPage,
  SignUpPage,
  VerifyEmailPage,
} from './pages/auth/AuthPages';
import { SignupReviewPage } from './pages/auth/Approval';
import { PrivacyPage, TermsPage } from './pages/legal/LegalPages';
import { ConnectExpiredPage, ConnectPage } from './pages/connect/ConnectPage';
import { HomePage } from './pages/landing/HomePage';
import { HomeRedirect } from './pages/HomeRedirect';
import { OnboardingPage } from './pages/Onboarding';
import { OnboardingLayout } from './pages/OnboardingLayout';
import { RunsListPage } from './pages/RunsList';
import { RunPage } from './pages/run/RunPage';
import { TaskScreen } from './pages/run/TaskScreen';
import { QuestionPage } from './pages/question/QuestionPage';
import { NotificationsPage } from './pages/Notifications';
import { EmailsPage } from './pages/Emails';
import { UsagePage } from './pages/Usage';
import { SettingsPage } from './pages/settings/Settings';
import { RepoSettingsPage } from './pages/settings/RepoSettings';
import { NotFoundPage } from './pages/NotFound';
import { ErrorPage } from './pages/ErrorPage';

const routes: RouteObject[] = [
  // Landing page for everyone, logged in or not.
  { path: '/', element: <HomePage /> },
  // The app's home: onboarding until it is done, then the runs. Login and the landing page's
  // logged-in links come here.
  {
    path: '/home',
    element: (
      <RequireAuth>
        <HomeRedirect />
      </RequireAuth>
    ),
  },
  // Auth (no app bar)
  { path: '/signup', element: <SignUpPage /> },
  { path: '/signup/email', element: <SignUpEmailPage /> },
  { path: '/login', element: <LogInPage /> },
  { path: '/check-email', element: <CheckEmailPage /> },
  { path: '/verify', element: <VerifyEmailPage /> },
  { path: '/reset', element: <ResetRequestPage /> },
  { path: '/reset/sent', element: <ResetSentPage /> },
  { path: '/reset/new', element: <ResetNewPage /> },
  // The owner approves or rejects a sign-up from their email (no login).
  { path: '/signup-review', element: <SignupReviewPage /> },
  // Legal pages, for everyone.
  { path: '/terms', element: <TermsPage /> },
  { path: '/privacy', element: <PrivacyPage /> },
  // Allow an MCP app to connect (OAuth consent); logged in, but no app bar.
  { path: '/connect/expired', element: <ConnectExpiredPage /> },
  {
    path: '/connect/:uid',
    element: (
      <RequireAuth allowSuspended>
        <ConnectPage />
      </RequireAuth>
    ),
  },
  // Onboarding: full screen and dark, outside the app shell.
  {
    path: '/onboarding',
    element: (
      <RequireAuth>
        <OnboardingLayout>
          <OnboardingPage />
        </OnboardingLayout>
      </RequireAuth>
    ),
  },
  // Email template previews (not a product screen): local development only.
  ...(import.meta.env.DEV
    ? [{ path: '/dev/emails', element: <EmailsPage /> }]
    : []),
  {
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    children: [
      {
        // A page that crashes leaves the app bar in place.
        errorElement: <ErrorPage />,
        children: [
          { path: '/runs', element: <RunsListPage /> },
          { path: '/runs/:runId', element: <RunPage /> },
          { path: '/runs/:runId/tasks/:seq', element: <TaskScreen /> },
          { path: '/runs/:runId/questions/:questionId', element: <QuestionPage /> },
          { path: '/notifications', element: <NotificationsPage /> },
          { path: '/usage', element: <UsagePage /> },
          { path: '/settings', element: <SettingsPage /> },
          { path: '/settings/repos/:owner/:repo', element: <RepoSettingsPage /> },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];

export const router = createBrowserRouter([
  { errorElement: <ErrorPage />, children: routes },
]);
