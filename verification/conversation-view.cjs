const { chromium } = require('/opt/factory/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(await require('node:fs/promises').readFile('src/index.html', 'utf8'));
    const result = await page.evaluate(() => {
      const workspace = document.querySelector('#conversation-workspace');
      const layout = document.querySelector('.conversation-layout');
      const thread = document.querySelector('.thread');
      const content = document.querySelector('.thread-content');
      return { workspaceBottom: workspace.getBoundingClientRect().bottom, viewport: innerHeight,
        layoutHeight: layout.getBoundingClientRect().height, threadHeight: thread.getBoundingClientRect().height,
        scrollHeight: content.scrollHeight, clientHeight: content.clientHeight,
        tabs: [...document.querySelectorAll('[role="tab"]')].map(tab => tab.textContent.trim()) };
    });
    if (result.workspaceBottom > result.viewport || result.tabs.join(',') !== 'Active,Archived') throw new Error(JSON.stringify(result));
    console.log(JSON.stringify(result));
  } finally { await browser.close(); }
})();
