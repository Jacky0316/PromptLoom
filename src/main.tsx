import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { M0LabPage } from './m0/M0LabPage';

const isM0Lab = new URLSearchParams(window.location.search).get('lab') === 'm0';

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isM0Lab ? <M0LabPage /> : <App />}</StrictMode>
);
