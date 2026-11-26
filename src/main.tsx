import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { M0LabPage } from './m0/M0LabPage';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <M0LabPage />
  </StrictMode>
);
