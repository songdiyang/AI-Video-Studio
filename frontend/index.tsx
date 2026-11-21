import React from 'react';
import ReactDOM from 'react-dom/client';
import { HeroUIProvider } from "@heroui/react";
import './index.css';
import App from './App';
import { ToastProvider } from './contexts/ToastContext';
import { ConfirmProvider } from './contexts/ConfirmContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { LanguageProvider } from './contexts/LanguageContext';
import { installOfflineRouter } from './services/localApiRouter';
import { installDevBridge } from './services/devBridge';
import { initializeBrowserViewport } from './utils/runtimeMode';

// 本地实现唯一路径：应用启动即安装 /api 本地路由拦截器（须在业务请求发起前）
installOfflineRouter();
// 桌面端：接管 Rust 开发者 API 桥转发进来的请求（与 UI 走同一套本地路由）
void installDevBridge();
initializeBrowserViewport();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <ThemeProvider>
      <LanguageProvider>
        <HeroUIProvider>
          <ToastProvider>
            <ConfirmProvider>
              <App />
            </ConfirmProvider>
          </ToastProvider>
        </HeroUIProvider>
      </LanguageProvider>
    </ThemeProvider>
  </React.StrictMode>
);
