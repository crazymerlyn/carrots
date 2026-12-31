import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const py = process.env.PYTHON || (fs.existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carrots-e2e-'));
const dbFile = path.join(tmpDir, 'db.sqlite3');
const env = {
    ...process.env,
    DEBUG: 'True',
    DATABASE_URL: `sqlite:///${dbFile}`,
};

execFileSync(py, ['manage.py', 'migrate', '--noinput'], { env, stdio: 'inherit' });

const server = spawn(py, ['manage.py', 'runserver', '127.0.0.1:8765', '--noreload'], {
    env,
    stdio: 'pipe',
});

async function waitForServer(url, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url);
            if (res.ok) return;
        } catch {
            // keep polling until ready
        }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('Django runserver did not become ready in time');
}

let browser;
try {
    await waitForServer('http://127.0.0.1:8765/');
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    const errors = [];
    page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
    page.on('console', msg => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    // 1. Invite URL landing
    await page.goto('http://127.0.0.1:8765/?room=AB34XY', { waitUntil: 'networkidle' });
    await page.waitForSelector('#invite-banner', { state: 'visible' });
    const inviteText = await page.textContent('#invite-banner-text');
    assert.ok(inviteText.includes('AB34XY'), `Expected invite banner text, got: ${inviteText}`);
    const joinBtnText = await page.textContent('#join-room-btn');
    assert.ok(joinBtnText.includes('Join Table AB34XY'));

    // Switch to full lobby and start Solo vs AI
    await page.click('text=Switch to full lobby');
    await page.fill('#player-name', 'Playwright');
    await page.click('button:has-text("Play Solo vs AI")');
    await page.waitForSelector('#game-screen.active', { timeout: 10000 });

    const cardCount = await page.locator('#my-carrots .card').count();
    assert.equal(cardCount, 4, 'Should deal 4 carrots');

    // 2. Toggle Coach, 4-Color, Sound
    await page.click('#coach-toggle-btn');
    await page.waitForSelector('#coach-hint', { state: 'visible' });

    await page.click('#deck-color-btn');
    assert.ok(await page.evaluate(() => document.body.classList.contains('four-color-deck')));

    await page.click('#sound-toggle-btn');
    assert.ok((await page.textContent('#sound-toggle-btn')).includes('Muted'));

    // 3. Stats & Rules modals
    await page.click('#stats-btn');
    await page.waitForSelector('#stats-modal', { state: 'visible' });
    await page.click('#stats-modal button:has-text("Close")');
    await page.waitForSelector('#stats-modal', { state: 'hidden' });

    await page.click('button:has-text("? Rules")');
    await page.waitForSelector('#rules-modal', { state: 'visible' });
    await page.click('#rules-modal button:has-text("Close")');

    // 4. Emote reaction
    await page.click('.emote-btn:has-text("🥕")');

    // 5. Play one turn: Draw -> Discard -> (optional Skip Power) -> End Turn
    await page.click('#deck-pile');
    await page.waitForSelector('#drawn-tray .card', { state: 'visible' });
    await page.click('button:has-text("Discard Drawn Card")');

    const skipBtn = page.locator('button:has-text("Skip Power")');
    const endBtn = page.locator('button:has-text("End Turn")');
    await skipBtn.or(endBtn).waitFor({ state: 'visible', timeout: 5000 });
    if (await skipBtn.isVisible()) {
        await skipBtn.click();
        await endBtn.waitFor({ state: 'visible', timeout: 5000 });
    }
    await endBtn.click();
    await endBtn.waitFor({ state: 'hidden', timeout: 5000 });

    // Clean leave back to lobby
    await page.click('#leave-room-btn');
    await page.waitForSelector('#lobby-screen.active');

    assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('\n')}`);
    console.log('Playwright E2E smoke test: OK');
} finally {
    await browser?.close();
    server.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
}
