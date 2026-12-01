import { chromium } from 'playwright';

// Screenshot the dashboard UI for visual verification: node src/snap-ui.js [url] [sid]
// (sid = your session cookie from devtools — the SSO gate would otherwise only show the login redirect)
const url = process.argv[2] || 'http://localhost:8788/';
const sid = process.argv[3];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
if (sid) await page.context().addCookies([{ name: 'sid', value: sid, url: new URL(url).origin, httpOnly: true }]);
await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
await page.waitForTimeout(2500);
await page.screenshot({ path: 'output/ui-dashboard.png', fullPage: false });
// expand newest run shots
await page.click('[data-toggle-run]').catch(() => {});
await page.waitForTimeout(1500);
await page.screenshot({ path: 'output/ui-dashboard-expanded.png', fullPage: false });
console.log('shots saved: output/ui-dashboard.png, output/ui-dashboard-expanded.png');
await browser.close();
