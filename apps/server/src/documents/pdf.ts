import fs from 'node:fs';
import { chromium, type Browser } from 'playwright-core';

let browserPromise: Promise<Browser> | null = null;

function candidatePaths(): string[] {
  const list: string[] = [];
  if (process.env.QW_CHROME_PATH) list.push(process.env.QW_CHROME_PATH);
  if (process.platform === 'win32') {
    list.push(
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    );
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    list.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  return list;
}

async function launchBrowser(): Promise<Browser> {
  const args = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
  for (const executablePath of candidatePaths()) {
    if (executablePath && fs.existsSync(executablePath)) {
      return chromium.launch({ headless: true, args, executablePath });
    }
  }
  for (const channel of ['chrome', 'msedge'] as const) {
    try {
      return await chromium.launch({ headless: true, args, channel });
    } catch {
      // 尝试下一个渠道
    }
  }
  return chromium.launch({ headless: true, args });
}

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = launchBrowser().catch((error: unknown) => {
      browserPromise = null;
      throw error;
    });
  }
  const browser = await browserPromise;
  if (!browser.isConnected()) {
    browserPromise = launchBrowser();
    return browserPromise;
  }
  return browser;
}

/** 用本机 Chrome / Edge 把完整 HTML 渲染成 A4 PDF（中文字体稳，预览与 PDF 同源）。 */
export async function htmlToPdf(html: string): Promise<Buffer> {
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 960, height: 1200 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.emulateMedia({ media: 'print' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0', bottom: '0', left: '0', right: '0' },
    });
    return Buffer.from(pdf);
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

export async function closePdfBrowser(): Promise<void> {
  if (!browserPromise) return;
  const pending = browserPromise;
  browserPromise = null;
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    // 忽略关闭错误
  }
}
