// 外部工具跳转带来的 Box 码和 UID：#import=<Box码>&uid=<UID>&from=<来源>
// 放在 # 后面，浏览器不会把它们发给服务器；读完由调用方从地址栏去掉。

import { resolveUid } from './uid.js';

/** @returns {{ code: string, uid: string, from: string } | null} 不是导入链接时返回 null；UID 不合规时置空。 */
export function readLinkImport(hash) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const code = params.get('import')?.trim();
  if (!code) return null;
  const uid = params.get('uid')?.trim() || '';
  return { code, uid: resolveUid(uid).state === 'ok' ? uid : '', from: params.get('from')?.trim() || '' };
}
