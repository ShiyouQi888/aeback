import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initUi } from './store/ui';
import './styles.css';

// 首帧之前就应用主题与语言，避免闪一下默认样式
initUi();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
