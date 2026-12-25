import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import { loadServerInfo } from './api/server-info';
import { queryClient } from './api/client';
import { ThemeProvider } from './theme';
import { railNavNow } from './layout/useLayoutMode';
// The app's font, served from our own origin (see --font-ui).
import '@fontsource-variable/montserrat';
import './styles/global.css';

// react-grab: hover an element and press ⌘C / Ctrl+C to copy its component
// context for a coding agent. Dev only; the dynamic import keeps it out of
// the production bundle.
if (import.meta.env.DEV) {
  void import('react-grab');
}

railNavNow();
// The server's git host first: the pages below name it in texts they build when they load.
await loadServerInfo();
const { router } = await import('./router');
const { installEggs } = await import('./eggs/eggs');
installEggs();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
