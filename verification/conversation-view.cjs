const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('/opt/factory/playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 600 }, { width: 320, height: 480 }]) {
      const page = await browser.newPage({ viewport });
      await page.setContent(fs.readFileSync('src/index.html', 'utf8'));
      const result = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const content = document.querySelector('.thread-content');
        return {
          viewport: { width: innerWidth, height: innerHeight },
          workspace: rect('#conversation-workspace').toJSON(), thread: rect('.thread').toJSON(),
          composer: rect('.thread-composer').toJSON(), textarea: rect('#conversation-input').toJSON(),
          content: { scrollHeight: content.scrollHeight, clientHeight: content.clientHeight,
            overflowY: getComputedStyle(content).overflowY },
          page: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
          tabs: [...document.querySelectorAll('[role="tab"]')].map(tab => tab.textContent.trim())
        };
      });
      assert.equal(result.tabs.join(','), 'Active,Archived');
      assert.ok(result.workspace.bottom <= viewport.height, JSON.stringify(result));
      assert.ok(result.composer.bottom <= result.thread.bottom, JSON.stringify(result));
      assert.ok(result.textarea.bottom <= result.composer.bottom, JSON.stringify(result));
      assert.ok(result.page.width <= viewport.width && result.page.height <= viewport.height, JSON.stringify(result));
      assert.equal(result.content.overflowY, 'auto');
      if (viewport.width <= 500) assert.equal(result.content.scrollHeight > result.content.clientHeight, true);
      console.log(JSON.stringify(result));
      await page.close();
    }
  } finally { await browser.close(); }
})();
