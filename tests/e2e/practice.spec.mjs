import { test, expect } from './fixture.mjs';

for (const state of ['favorite', 'practiced']) {
  test(`${state} toggles preserve expanded cards and scroll position`, async ({ page, app }) => {
    await app.open();
    await page.locator('#q-1 > summary').click();
    await page.locator('#q-8 > summary').click();
    const card = page.locator('#q-8');
    const original = await card.elementHandle();
    const originalAudio = await card.locator('.audio-seek').elementHandle();
    const button = card.locator(`[data-${state}-id]`);
    await button.scrollIntoViewIfNeeded();
    // Wait for smooth scrolling/scroll-driven navigation to settle before measuring.
    await page.waitForTimeout(200);
    const before = await page.evaluate(() => scrollY);
    expect(before).toBeGreaterThan(100);
    for (const pressed of ['true', 'false']) {
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', pressed);
      await expect(card).toHaveAttribute('open', '');
      await expect(page.locator('#q-1')).toHaveAttribute('open', '');
      expect(await card.evaluate((node, first) => node === first, original)).toBe(true);
      expect(await card.locator('.audio-seek').evaluate((node, first) => node === first, originalAudio)).toBe(true);
      if (state === 'practiced') {
        await expect(page.locator('#practicedCount')).toHaveText(pressed === 'true' ? '1' : '0');
        await expect(button).toContainText(pressed === 'true' ? '練習済み' : '未練習');
      }
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(before);
    }
    await original.dispose();
    await originalAudio.dispose();
  });
}

test('idle timers do not mutate repeatedly and completion stays at zero', async ({ page, app }) => {
  await page.clock.install();
  await app.open();
  await page.locator('#q-1 > summary').click();
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    window.__qa.timerMutations = 0;
    window.__qa.timerObserver = new MutationObserver(records => {
      window.__qa.timerMutations += records.length;
    });
    document.querySelectorAll('[data-timer-display]').forEach(display => {
      window.__qa.timerObserver.observe(display, { childList: true, characterData: true, subtree: true });
    });
  });
  await page.clock.runFor(250);
  expect(await page.evaluate(() => window.__qa.timerMutations)).toBe(0);
  await page.locator('[data-timer-seconds="30"]').click();
  await page.locator('[data-timer-id="1"]').click();
  await expect(page.locator('[data-timer-display="1"]')).toHaveText('00:30');
  await page.clock.runFor(31000);
  await expect(page.locator('[data-timer-display="1"]')).toHaveText('00:00');
  await expect(page.locator('[data-timer-id="1"]')).toContainText('もう一度');
  await page.locator('#q-1 [data-favorite-id]').click();
  await page.clock.runFor(1000);
  await expect(page.locator('[data-timer-display="1"]')).toHaveText('00:00');
  await page.locator('#searchInput').fill('質問 2 ');
  await expect(page.locator('#q-1')).toHaveCount(0);
  await page.locator('#searchInput').fill('');
  await expect(page.locator('[data-timer-display="1"]')).toHaveText('00:00');
  await page.locator('#searchInput').press('Escape');
  await page.locator('#q-1 > summary').click();
  await page.locator('[data-timer-id="1"]').click();
  await expect(page.locator('[data-timer-display="1"]')).toHaveText('00:30');
});

test('sync success disappears after 2.5 seconds while errors remain retryable', async ({ page, app }) => {
  await page.clock.install();
  await app.open();
  const banner = page.locator('.sync-banner');
  const favorite = page.locator('#q-1 [data-favorite-id]');
  await expect(banner).toBeHidden();
  await favorite.click();
  await expect(banner).toHaveAttribute('data-state', 'synced');
  await expect(banner).toBeVisible();
  const y = await page.evaluate(() => scrollY);
  await page.clock.fastForward(2400);
  await expect(banner).toBeVisible();
  await page.clock.fastForward(150);
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => scrollY)).toBe(y);
  await page.locator('#q-1 > summary').click();
  await expect(banner).toBeHidden();
  app.allowWarning('Could not save interview state:');
  await page.evaluate(() => { window.__qa.saveError = true; });
  await favorite.click();
  await expect(banner).toHaveAttribute('data-state', 'error');
  await page.clock.fastForward(4000);
  await expect(banner).toBeVisible();
  await expect(banner.getByRole('button')).toBeVisible();
  await page.evaluate(() => { window.__qa.saveError = false; });
  await banner.getByRole('button').click();
  await expect(banner).toHaveAttribute('data-state', 'synced');
  await page.clock.fastForward(2600);
  await expect(banner).toBeHidden();
});

test('review selects at most ten due questions, weakest first, while remaining still includes new questions', async ({ page, app }) => {
  const now = new Date('2026-12-01T12:00:00Z');
  await page.clock.setFixedTime(now);
  const ago = days => new Date(now.getTime() - days * 86400000).toISOString();
  const rows = Array.from({ length: 17 }, (_, i) => ({
    id: 301 + i, sort_order: i + 1, question: '練習問題 ' + (i + 1), category: i === 16 ? '逆質問' : '基本質問'
  }));
  app.addSet({ id: 2, slug: 'review-order', company: '復習用', position: 'SE' }, rows);
  for (let id = 301; id < 311; id++) {
    app.setRemoteState({ question_id: id, practiced: true, mastery: 'okay', last_practiced_at: ago(3 + id - 301) });
  }
  app.setRemoteState({ question_id: 311, practiced: true, mastery: 'confident', last_practiced_at: ago(6) });
  app.setRemoteState({ question_id: 312, practiced: true, mastery: 'learning', last_practiced_at: ago(1) });
  app.setRemoteState({ question_id: 313, practiced: true, mastery: 'learning', last_practiced_at: ago(2) });
  app.setRemoteState({ question_id: 314, practiced: true, mastery: 'learning', last_practiced_at: null });
  app.setRemoteState({ question_id: 315, practiced: true, mastery: 'learning', last_practiced_at: ago(0.99) });
  app.setRemoteState({ question_id: 317, practiced: true, mastery: 'learning', last_practiced_at: ago(20) });
  await page.goto('/?set=2');
  await expect(page.locator('#q-301 .training-workbench')).toBeAttached();
  await page.locator('#randomSource').selectOption('review');
  await page.locator('#randomPracticeButton').click();
  const panel = page.locator('.practice-session:not(.practice-resume)');
  await expect(panel).toContainText('1 / 10問');
  for (const id of [313, 312, 310, 309, 308, 307, 306, 305, 304, 303]) {
    await expect(page.locator('.qa-card:visible')).toHaveAttribute('id', 'q-' + id);
    await panel.locator('[data-session-action="skip"]').click();
  }
  await panel.locator('[data-session-action="exit"]').click();
  await page.locator('#randomSource').selectOption('remaining');
  await page.locator('#randomPracticeButton').click();
  await expect(page.locator('.qa-card:visible')).toHaveAttribute('id', 'q-316');
});

test('new questions stay out of review and a manually practiced question becomes due after one day', async ({ page, app }) => {
  const now = new Date('2026-12-01T12:00:00Z');
  await page.clock.setFixedTime(now);
  await app.open();
  await page.locator('#randomSource').selectOption('review');
  await page.locator('#randomPracticeButton').click();
  await expect(page.locator('.practice-session:not(.practice-resume)')).toBeHidden();
  await page.locator('#q-2 [data-practiced-id]').click();
  await expect(page.locator('.sync-banner')).toHaveAttribute('data-state', 'synced');
  await page.reload();
  await expect(page.locator('#q-2 [data-practiced-id]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#randomSource').selectOption('review');
  await page.locator('#randomPracticeButton').click();
  await expect(page.locator('.practice-session:not(.practice-resume)')).toBeHidden();
  await page.clock.setFixedTime(new Date(now.getTime() + 86400000));
  await page.locator('#randomPracticeButton').click();
  await expect(page.locator('.qa-card:visible')).toHaveAttribute('id', 'q-2');
});
