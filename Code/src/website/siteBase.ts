// The public address of our own pages (policy, houses, profiles): PUBLIC_SITE_URL in production; locally the
// webhook port the server actually listens on (set at start-up), so a link opens on this computer.
import { config } from '../config.js';

let localBase = '';
export function setLocalLinkBase(url: string): void { localBase = url.replace(/\/+$/, ''); }
export const siteBase = () => config.siteUrl || localBase;
