import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { getGuardianBackendUrl } from './lib/api';
import './styles.css';

const GuardianView = lazy(() => import('./components/GuardianView'));
const guardianRoute = window.location.pathname.replace(/\/$/, '') === '/guardian';
if (guardianRoute) document.querySelector('meta[name="robots"]')?.remove();
if (guardianRoute) {
  const robots = document.createElement('meta');
  robots.name = 'robots';
  robots.content = 'noindex, nofollow';
  document.head.appendChild(robots);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {guardianRoute ? <Suspense fallback={<p role="status">Loading private workspace…</p>}>
      <GuardianView apiBase={getGuardianBackendUrl()} />
    </Suspense> : <App />}
  </StrictMode>
);
