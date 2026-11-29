import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

const M0LabPage = lazy(() =>
  import('./m0/M0LabPage').then((m) => ({ default: m.M0LabPage }))
);

const isM0Lab =
  import.meta.env.DEV && new URLSearchParams(window.location.search).get('lab') === 'm0';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      {isM0Lab ? (
        <Suspense fallback={null}>
          <M0LabPage />
        </Suspense>
      ) : (
        <App />
      )}
    </ErrorBoundary>
  </StrictMode>
);

