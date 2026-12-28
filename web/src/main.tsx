import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig } from 'motion/react';
import './index.css';
import App from './App';

const loadMotionFeatures = () => import('./motionFeatures').then((m) => m.default);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <LazyMotion features={loadMotionFeatures}>
        <App />
      </LazyMotion>
    </MotionConfig>
  </StrictMode>,
);
