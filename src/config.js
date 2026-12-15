// Vite 的运行模式决定后端来源，线上模式不接受 URL 调试参数切回模拟后端。
const mode = import.meta.env?.MODE ?? 'development';
export const ONLINE_BACKEND = mode !== 'development';
export const CLOUDBASE_BACKEND = mode === 'cloudbase';
// 各后端独立配置，避免托管平台残留的 VITE_API_BASE_URL 把正式构建指回旧网关。
function apiUrl() {
  if (!ONLINE_BACKEND) return '';
  if (CLOUDBASE_BACKEND) return import.meta.env?.VITE_CLOUDBASE_API_BASE_URL;
  if (mode === 'online' && import.meta.env?.DEV) return location.origin + '/api/v1';
  return import.meta.env?.VITE_WORKER_API_BASE_URL;
}
export const API_BASE_URL = (apiUrl() || '').replace(/\/$/, '');
