let playerId = null;
let playerToken = null;
let roomCode = null;
let isHost = false;
let lastKnownIsHost = false;
let sessionEpoch = 0;
let pollSeq = 0;
let gameState = null;
let currentEtag = null;
let pollTimer = null;
let aiStepTimer = null;
let aiScheduledKey = null;
let aiStepInFlight = false;
let actionInFlight = false;
let turnTimerInterval = null;
let timedOutTurnKey = null;
let serverClockOffsetMs = 0;
let snapMode = false;
let snapGraceKey = null;
let snapGraceUntilMs = 0;
let swapSelections = [];
let localTempPeek = null;
let lastSeenLogId = 0;
let lastSeenMemoryLogId = 0;
let lastSoundLogId = 0;
let lastAnimatedLogId = 0;
let lastReactionId = 0;
let reactiveAiTimer = null;
let reactiveAttemptedKey = null;
let snapChainCount = 0;
let snapChainDiscardCount = 0;
let playerSeenSlots = {};
let lastBoardRenderKey = '';
let lastTurnPlayerId = null;
let lastShownGameOverRoundKey = null;
let lastGameOverScores = null;
let activeLobbyTab = 'solo';
let soloNumBots = 2;
let soloDifficulty = 'medium';
let soloCarrots = 4;
let soloTarget = 0;
let mobileFeedExpanded = false;
let activeModalId = null;
let previousFocusEl = null;
let pendingConfirmFn = null;
let lastNotifiedTimeoutLogId = 0;
let lastToggleSnapMs = 0;

const API_BASE = '/api';
const STORAGE_PREFIX = 'carrots_';
const STATS_STORAGE_KEY = STORAGE_PREFIX + 'stats_v1';
const SEEN_SLOTS_STORAGE_KEY = STORAGE_PREFIX + 'seen_slots_v1';
const BOT_SPEEDS = {
    chill: { normal: 1250, match: 2200, flight: 420, label: 'Chill', next: 'normal' },
    normal: { normal: 750, match: 1500, flight: 320, label: 'Normal', next: 'fast' },
    fast: { normal: 320, match: 850, flight: 180, label: 'Fast', next: 'chill' },
};

let soundMuted = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'soundMuted') === 'true');
let fourColorDeck = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'fourColorDeck') === 'true');
let coachEnabled = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'coachEnabled') === 'true');
let botSpeed = (typeof localStorage !== 'undefined' && BOT_SPEEDS[localStorage.getItem(STORAGE_PREFIX + 'botSpeed')])
    ? localStorage.getItem(STORAGE_PREFIX + 'botSpeed')
    : 'normal';

function isReducedMotion() {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function isCoarsePointer() {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

function isRedKing(card) {
    return Boolean(card && card.value === 'K' && (card.suit === 'hearts' || card.suit === 'diamonds'));
}

function isCourtCard(card) {
    return Boolean(card && (card.value === 'J' || card.value === 'Q' || card.value === 'K'));
}

function isMultiplayerTable() {
    if (!gameState?.players) return false;
    return gameState.players.filter(p => !p.is_ai).length > 1;
}

function hasMultipleHumansOrRemoteHost() {
    if (!gameState?.players) return false;
    return gameState.players.filter(p => !p.is_ai && !p.is_spectator).length > 1;
}

// ---------------------------------------------------------------------------
// Career Stats (schema-validated, XSS-safe, reload-idempotent)
// ---------------------------------------------------------------------------
function defaultCareerStats() {
    return {
        roundsPlayed: 0,
        roundsWon: 0,
        currentStreak: 0,
        bestStreak: 0,
        totalScoreSum: 0,
        bestScore: null,
        snapHits: 0,
        snapMisses: 0,
        redKings: 0,
        cookedCalls: 0,
        recordedRoundKeys: [],
    };
}

function sanitizeNonNegInt(val, fallback = 0) {
    if (typeof val === 'boolean') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.trunc(n));
}

function sanitizeNullableInt(val) {
    if (typeof val === 'boolean' || val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n)) return null;
    return Math.trunc(n);
}

function loadCareerStats() {
    if (typeof localStorage === 'undefined') return defaultCareerStats();
    try {
        const raw = localStorage.getItem(STATS_STORAGE_KEY);
        if (!raw) return defaultCareerStats();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return defaultCareerStats();
        }
        const rawKeys = Array.isArray(parsed.recordedRoundKeys) ? parsed.recordedRoundKeys : [];
        const recordedRoundKeys = rawKeys
            .filter(k => typeof k === 'string')
            .slice(-80);
        return {
            roundsPlayed: sanitizeNonNegInt(parsed.roundsPlayed),
            roundsWon: sanitizeNonNegInt(parsed.roundsWon),
            currentStreak: sanitizeNonNegInt(parsed.currentStreak),
            bestStreak: sanitizeNonNegInt(parsed.bestStreak),
            totalScoreSum: sanitizeNullableInt(parsed.totalScoreSum) ?? 0,
            bestScore: sanitizeNullableInt(parsed.bestScore),
            snapHits: sanitizeNonNegInt(parsed.snapHits),
            snapMisses: sanitizeNonNegInt(parsed.snapMisses),
            redKings: sanitizeNonNegInt(parsed.redKings),
            cookedCalls: sanitizeNonNegInt(parsed.cookedCalls),
            recordedRoundKeys,
        };
    } catch {
        return defaultCareerStats();
    }
}

function saveCareerStats(stats) {
    if (typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(stats));
    } catch {
        // Storage quota / privacy mode best-effort
    }
}

function renderStatsModal() {
    const grid = document.getElementById('stats-grid');
    if (!grid) return;
    const s = loadCareerStats();
    const winRate = s.roundsPlayed > 0 ? `${Math.round((s.roundsWon / s.roundsPlayed) * 100)}%` : '—';
    const avgScore = s.roundsPlayed > 0 ? `${(s.totalScoreSum / s.roundsPlayed).toFixed(1)} pts` : '—';
    const snapTotal = s.snapHits + s.snapMisses;
    const snapAcc = snapTotal > 0 ? `${Math.round((s.snapHits / snapTotal) * 100)}% (${s.snapHits}/${snapTotal})` : '—';
    const best = s.bestScore !== null ? `${s.bestScore} pts` : '—';
    const cards = [
        [String(s.roundsPlayed), 'Rounds Played'],
        [`${s.roundsWon} (${winRate})`, 'Rounds Won'],
        [best, 'Best Round Score'],
        [avgScore, 'Avg Round Score'],
        [snapAcc, 'Snap Accuracy'],
        [`${s.currentStreak} (Best ${s.bestStreak})`, 'Win Streak'],
        [String(s.redKings), 'Red Kings Landed (K♥/K♦)'],
        [String(s.cookedCalls), 'Cooked Calls'],
    ];
    grid.innerHTML = cards.map(([val, label]) => `
        <div class="stat-card">
            <div class="stat-value">${escapeHtml(val)}</div>
            <div class="stat-label">${escapeHtml(label)}</div>
        </div>
    `).join('');
}

function openStatsModal() {
    renderStatsModal();
    openModal('stats-modal');
}

function closeStatsModal() {
    closeModal('stats-modal');
}

function promptResetCareerStats() {
    showConfirmModal(
        'Reset Career Stats?',
        'This will clear all saved rounds, streaks, snap accuracy, and Red King records on this device.',
        'Reset Stats',
        () => {
            const fresh = defaultCareerStats();
            if (gameState?.state === 'finished' && lastShownGameOverRoundKey) {
                fresh.recordedRoundKeys = [lastShownGameOverRoundKey];
            }
            saveCareerStats(fresh);
            renderStatsModal();
            showToast('Career stats reset.', 'info');
        }
    );
}

// Persist playerSeenSlots in sessionStorage per (roomCode, playerId, round_number)
function seenSlotsSessionKey() {
    if (!roomCode || !playerId || !gameState) return null;
    return `${roomCode}:${playerId}:${gameState.round_number || 1}`;
}

function saveSeenSlots() {
    if (typeof sessionStorage === 'undefined') return;
    const key = seenSlotsSessionKey();
    if (!key) return;
    try {
        sessionStorage.setItem(SEEN_SLOTS_STORAGE_KEY, JSON.stringify({
            key,
            slots: playerSeenSlots,
            lastSeenMemoryLogId,
        }));
    } catch {
        // best-effort
    }
}

function loadSeenSlots() {
    if (typeof sessionStorage === 'undefined') return false;
    const key = seenSlotsSessionKey();
    if (!key) return false;
    try {
        const raw = sessionStorage.getItem(SEEN_SLOTS_STORAGE_KEY);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.key !== key || typeof parsed.slots !== 'object') return false;
        playerSeenSlots = parsed.slots || {};
        if (Number.isFinite(parsed.lastSeenMemoryLogId)) {
            lastSeenMemoryLogId = parsed.lastSeenMemoryLogId;
        }
        return true;
    } catch {
        return false;
    }
}

function clearSavedSeenSlots() {
    if (typeof sessionStorage === 'undefined') return;
    try {
        sessionStorage.removeItem(SEEN_SLOTS_STORAGE_KEY);
    } catch {
        // ignore
    }
}

// ---------------------------------------------------------------------------
// Accessible Modal & Confirm Dialog Helpers (focus trap + restore + inert)
// ---------------------------------------------------------------------------
function getFocusableElements(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => {
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden';
    });
}

function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    if (activeModalId && activeModalId !== modalId) {
        const prev = document.getElementById(activeModalId);
        if (prev) prev.style.display = 'none';
    } else if (!activeModalId) {
        previousFocusEl = document.activeElement;
        const actions = document.getElementById('top-bar-actions');
        if (actions?.classList.contains('open') && previousFocusEl && actions.contains(previousFocusEl)) {
            previousFocusEl = document.getElementById('mobile-menu-btn') || previousFocusEl;
        }
    }
    closeMobileMenu();
    activeModalId = modalId;
    modal.style.display = 'flex';
    const appEl = document.getElementById('app');
    if (appEl) appEl.inert = true;
    const heading = modal.querySelector('h3[tabindex="-1"]');
    if (heading && typeof heading.focus === 'function') {
        heading.focus();
    } else {
        const focusables = getFocusableElements(modal);
        focusables[0]?.focus?.();
    }
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal || modal.style.display === 'none') return;
    modal.style.display = 'none';
    if (activeModalId === modalId) {
        activeModalId = null;
        const appEl = document.getElementById('app');
        if (appEl) appEl.inert = false;
        const toRestore = previousFocusEl;
        previousFocusEl = null;
        if (toRestore && document.contains(toRestore) && typeof toRestore.focus === 'function') {
            toRestore.focus();
        }
    }
}

function isAnyModalOpen() {
    return Boolean(activeModalId)
        || document.getElementById('rules-modal')?.style.display === 'flex'
        || document.getElementById('stats-modal')?.style.display === 'flex'
        || document.getElementById('invite-modal')?.style.display === 'flex'
        || document.getElementById('confirm-modal')?.style.display === 'flex';
}

function showConfirmModal(title, message, confirmLabel, onConfirm) {
    const titleEl = document.getElementById('confirm-modal-title');
    const msgEl = document.getElementById('confirm-modal-msg');
    const okBtn = document.getElementById('confirm-modal-ok-btn');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (okBtn) okBtn.textContent = confirmLabel || 'Confirm';
    pendingConfirmFn = onConfirm;
    openModal('confirm-modal');
}

function closeConfirmModal() {
    pendingConfirmFn = null;
    closeModal('confirm-modal');
}

function runConfirmedAction() {
    const fn = pendingConfirmFn;
    pendingConfirmFn = null;
    closeModal('confirm-modal');
    if (typeof fn === 'function') fn();
}

function openRulesModal() {
    openModal('rules-modal');
}

function closeRulesModal() {
    closeModal('rules-modal');
}

function openInviteModal() {
    if (!roomCode) return;
    const codeEl = document.getElementById('invite-modal-code');
    if (codeEl) codeEl.textContent = roomCode;
    const qrImg = document.getElementById('invite-modal-qr-img');
    if (qrImg && qrImg.dataset.code !== roomCode) {
        qrImg.classList.remove('loaded');
        qrImg.onload = () => qrImg.classList.add('loaded');
        qrImg.dataset.code = roomCode;
        qrImg.src = `${API_BASE}/room-qr/${encodeURIComponent(roomCode)}.svg`;
    }
    const shareBtn = document.getElementById('invite-modal-share-btn');
    if (shareBtn) {
        shareBtn.style.display = (typeof navigator !== 'undefined' && typeof navigator.share === 'function') ? 'inline-flex' : 'none';
    }
    openModal('invite-modal');
}

function closeInviteModal() {
    closeModal('invite-modal');
}

function toggleMobileMenu() {
    const actions = document.getElementById('top-bar-actions');
    const btn = document.getElementById('mobile-menu-btn');
    if (!actions || !btn) return;
    const isOpen = actions.classList.toggle('open');
    btn.setAttribute('aria-expanded', String(isOpen));
}

function closeMobileMenu() {
    const actions = document.getElementById('top-bar-actions');
    const btn = document.getElementById('mobile-menu-btn');
    if (actions) actions.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
}

function cardPointValue(card) {
    if (!card) return 0;
    if (card.value === 'K') {
        return (card.suit === 'hearts' || card.suit === 'diamonds') ? -1 : 10;
    }
    if (card.value === 'J' || card.value === 'Q') return 10;
    if (card.value === 'A') return 1;
    return parseInt(card.value, 10) || 0;
}

const SoundFX = {
    ctx: null,
    _ensureCtx() {
        if (soundMuted || typeof window === 'undefined') return null;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        try {
            if (!this.ctx) {
                this.ctx = new AudioCtx();
            }
            if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
                this.ctx.resume().catch(() => {});
            }
            return this.ctx;
        } catch {
            return null;
        }
    },
    _tone(freq, duration = 0.09, type = 'triangle', gainVal = 0.07, delay = 0, freqEnd = null) {
        const ctx = this._ensureCtx();
        if (!ctx) return;
        try {
            const now = ctx.currentTime + delay;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = type;
            osc.frequency.setValueAtTime(freq, now);
            if (freqEnd) {
                osc.frequency.exponentialRampToValueAtTime(freqEnd, now + duration);
            }
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now);
            osc.stop(now + duration + 0.02);
        } catch {
            // Audio playback is best-effort only
        }
    },
    flip() {
        this._tone(440, 0.06, 'triangle', 0.05, 0, 560);
    },
    snapHit(chain = 1) {
        const boost = Math.pow(1.12, Math.min(chain - 1, 5));
        this._tone(587 * boost, 0.08, 'sine', 0.08, 0);
        this._tone(880 * boost, 0.14, 'sine', 0.09, 0.055);
    },
    snapMiss() {
        this._tone(210, 0.18, 'sawtooth', 0.06, 0, 145);
    },
    power(kind = '7') {
        if (kind === '8') {
            this._tone(494, 0.08, 'sine', 0.07, 0);
            this._tone(740, 0.12, 'triangle', 0.07, 0.07);
        } else if (kind === '9') {
            this._tone(587, 0.07, 'triangle', 0.07, 0);
            this._tone(440, 0.07, 'triangle', 0.07, 0.06);
            this._tone(659, 0.12, 'triangle', 0.07, 0.12);
        } else {
            this._tone(523, 0.08, 'triangle', 0.07, 0);
            this._tone(659, 0.11, 'triangle', 0.07, 0.07);
        }
    },
    redKing() {
        this._tone(523, 0.08, 'sine', 0.08, 0);
        this._tone(659, 0.08, 'sine', 0.08, 0.06);
        this._tone(784, 0.08, 'sine', 0.08, 0.12);
        this._tone(1046, 0.18, 'sine', 0.09, 0.18);
    },
    cooked() {
        this._tone(392, 0.09, 'triangle', 0.08, 0);
        this._tone(523, 0.09, 'triangle', 0.08, 0.08);
        this._tone(659, 0.18, 'triangle', 0.09, 0.16);
    },
    yourTurn() {
        this._tone(660, 0.09, 'sine', 0.05, 0, 784);
    },
    win() {
        this._tone(523, 0.1, 'triangle', 0.08, 0);
        this._tone(659, 0.1, 'triangle', 0.08, 0.09);
        this._tone(784, 0.12, 'triangle', 0.08, 0.18);
        this._tone(1046, 0.24, 'triangle', 0.09, 0.28);
    },
};

function syncPreferenceButtons() {
    if (typeof document === 'undefined') return;
    document.body?.classList?.toggle('four-color-deck', fourColorDeck);

    const soundBtn = document.getElementById('sound-toggle-btn');
    if (soundBtn) {
        soundBtn.innerHTML = soundMuted
            ? '<span aria-hidden="true">🔇</span> Muted'
            : '<span aria-hidden="true">🔊</span> Sound';
        soundBtn.classList.toggle('toggle-on', !soundMuted);
        soundBtn.setAttribute('aria-pressed', String(!soundMuted));
    }

    const deckBtn = document.getElementById('deck-color-btn');
    if (deckBtn) {
        deckBtn.textContent = fourColorDeck ? 'Suits: 4-Color' : 'Suits: 2-Color';
        deckBtn.classList.toggle('toggle-on', fourColorDeck);
        deckBtn.setAttribute('aria-pressed', String(fourColorDeck));
    }

    const coachBtn = document.getElementById('coach-toggle-btn');
    if (coachBtn) {
        const multiBlocked = isMultiplayerTable();
        coachBtn.innerHTML = coachEnabled
            ? '<span aria-hidden="true">💡</span> Coach: On'
            : '<span aria-hidden="true">💡</span> Coach';
        coachBtn.classList.toggle('toggle-on', coachEnabled && !multiBlocked);
        coachBtn.setAttribute('aria-pressed', String(coachEnabled));
        coachBtn.title = multiBlocked ? 'Coach memory hints are Solo-only' : 'Toggle Coach Hints';
    }

    const speedBtn = document.getElementById('bot-speed-btn');
    if (speedBtn) {
        const onLobbySolo = document.getElementById('lobby-screen')?.classList.contains('active') && activeLobbyTab === 'solo';
        const hasAi = Boolean(gameState?.players?.some(p => p.is_ai));
        speedBtn.style.display = (hasAi || onLobbySolo) ? 'inline-flex' : 'none';
        speedBtn.textContent = `AI: ${BOT_SPEEDS[botSpeed].label}`;
    }

    const shareWaitingBtn = document.getElementById('share-invite-btn');
    if (shareWaitingBtn) {
        shareWaitingBtn.style.display = (typeof navigator !== 'undefined' && typeof navigator.share === 'function') ? 'inline-flex' : 'none';
    }
}

function toggleSound() {
    soundMuted = !soundMuted;
    localStorage.setItem(STORAGE_PREFIX + 'soundMuted', soundMuted);
    syncPreferenceButtons();
    if (!soundMuted) SoundFX.flip();
}

function toggleFourColorDeck() {
    fourColorDeck = !fourColorDeck;
    localStorage.setItem(STORAGE_PREFIX + 'fourColorDeck', fourColorDeck);
    syncPreferenceButtons();
    lastBoardRenderKey = '';
    if (gameState) updateUI();
}

function toggleCoachMode() {
    coachEnabled = !coachEnabled;
    localStorage.setItem(STORAGE_PREFIX + 'coachEnabled', coachEnabled);
    syncPreferenceButtons();
    if (coachEnabled && isMultiplayerTable()) {
        showToast('Coach hints are disabled in multiplayer games to keep memory fair.', 'info');
    }
    if (gameState && gameState.state === 'playing') {
        const myPlayer = gameState.players.find(p => p.id === playerId);
        const isMyTurn = !myPlayer?.is_spectator && gameState.current_player_id === playerId;
        updateCoachHint(myPlayer, isMyTurn, gameState.turn_phase);
    }
}

function cycleBotSpeed() {
    botSpeed = BOT_SPEEDS[botSpeed]?.next || 'normal';
    localStorage.setItem(STORAGE_PREFIX + 'botSpeed', botSpeed);
    syncPreferenceButtons();
    if (aiStepTimer) {
        stopAiTimer();
        maybeScheduleAiStep();
    }
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.remove();
    }, 3600);
}

function clearToasts() {
    const container = document.getElementById('toast-container');
    if (container) container.innerHTML = '';
}

function saveSession() {
    localStorage.setItem(STORAGE_PREFIX + 'playerId', playerId);
    localStorage.setItem(STORAGE_PREFIX + 'playerToken', playerToken || '');
    localStorage.setItem(STORAGE_PREFIX + 'roomCode', roomCode);
    localStorage.setItem(STORAGE_PREFIX + 'isHost', isHost);
}

function loadSession() {
    const savedPlayerId = localStorage.getItem(STORAGE_PREFIX + 'playerId');
    const savedToken = localStorage.getItem(STORAGE_PREFIX + 'playerToken');
    const savedRoomCode = localStorage.getItem(STORAGE_PREFIX + 'roomCode');
    const savedIsHost = localStorage.getItem(STORAGE_PREFIX + 'isHost');

    if (savedPlayerId && savedRoomCode) {
        return {
            playerId: parseInt(savedPlayerId, 10),
            playerToken: savedToken || '',
            roomCode: savedRoomCode,
            isHost: savedIsHost === 'true',
        };
    }
    return null;
}

function clearSession() {
    localStorage.removeItem(STORAGE_PREFIX + 'playerId');
    localStorage.removeItem(STORAGE_PREFIX + 'playerToken');
    localStorage.removeItem(STORAGE_PREFIX + 'roomCode');
    localStorage.removeItem(STORAGE_PREFIX + 'isHost');
}

async function apiCall(endpoint, method = 'GET', data = null) {
    const headers = { 'Content-Type': 'application/json' };
    if (playerToken) {
        headers['X-Player-Token'] = playerToken;
    }

    const options = { method, headers };
    if (data) {
        options.body = JSON.stringify(data);
    }

    const response = await fetch(`${API_BASE}${endpoint}`, options);
    const rawText = await response.text();
    let result = {};
    try {
        result = rawText ? JSON.parse(rawText) : {};
    } catch {
        const err = new Error(
            response.ok
                ? 'Unexpected response from server.'
                : `Server error (${response.status}). Please try again.`
        );
        err.status = response.status;
        throw err;
    }

    if (!response.ok) {
        const err = new Error(result.error || `Request failed (${response.status})`);
        err.status = response.status;
        throw err;
    }

    return result;
}

async function withActionLock(fn) {
    if (actionInFlight) return false;
    actionInFlight = true;
    try {
        await fn();
        return true;
    } finally {
        actionInFlight = false;
    }
}

function showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');
    closeMobileMenu();
    clearToasts();

    const leaveBtn = document.getElementById('leave-room-btn');
    if (leaveBtn) {
        leaveBtn.style.display = screenId === 'lobby-screen' ? 'none' : 'inline-flex';
    }
    syncPreferenceButtons();

    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        try {
            window.scrollTo({ top: 0, behavior: 'instant' });
        } catch {
            window.scrollTo(0, 0);
        }
    }
}

function stopPolling() {
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}

function stopAiTimer() {
    if (aiStepTimer) {
        clearTimeout(aiStepTimer);
        aiStepTimer = null;
    }
    aiScheduledKey = null;
}

function stopReactiveAiTimer() {
    if (reactiveAiTimer) {
        clearTimeout(reactiveAiTimer);
        reactiveAiTimer = null;
    }
}

function stopTurnTimer() {
    if (turnTimerInterval) {
        clearInterval(turnTimerInterval);
        turnTimerInterval = null;
    }
}

function clearTempPeek(shouldRender = false) {
    if (localTempPeek?.timerId) {
        clearTimeout(localTempPeek.timerId);
    }
    const hadPeek = localTempPeek !== null;
    localTempPeek = null;
    if (shouldRender && hadPeek) {
        lastBoardRenderKey = '';
        updateUI();
    }
}

function setTempPeek(targetPlayerId, carrotIndex, card, label = 'PEEK', isMiss = false, durationMs = 6500) {
    clearTempPeek(false);
    const timerId = setTimeout(() => {
        if (localTempPeek && localTempPeek.playerId === targetPlayerId && localTempPeek.carrotIndex === carrotIndex) {
            localTempPeek = null;
            lastBoardRenderKey = '';
            updateUI();
        }
    }, durationMs);
    localTempPeek = {
        playerId: targetPlayerId,
        carrotIndex,
        card,
        label,
        isMiss,
        timerId,
    };
    lastBoardRenderKey = '';
}

function maybeScheduleAiStep() {
    if (!gameState || gameState.state !== 'playing') {
        stopAiTimer();
        stopReactiveAiTimer();
        return;
    }

    const myPlayer = gameState.players.find(p => p.id === playerId);
    // Spectators NEVER drive AI steps (prevents multi-client stampedes).
    if (!myPlayer || myPlayer.is_spectator) {
        stopAiTimer();
        stopReactiveAiTimer();
        return;
    }

    // Capped non-renewable grace pause when snapMode is toggled on a given discard.
    const currentDiscardKey = `${roomCode}:${gameState.discard_count || 0}`;
    if (snapMode && gameState.match_open) {
        if (snapGraceKey !== currentDiscardKey) {
            snapGraceKey = currentDiscardKey;
            snapGraceUntilMs = Date.now() + 2500;
        }
        if (Date.now() < snapGraceUntilMs) {
            stopAiTimer();
            stopReactiveAiTimer();
            const remaining = Math.max(100, snapGraceUntilMs - Date.now());
            aiStepTimer = setTimeout(() => {
                aiStepTimer = null;
                maybeScheduleAiStep();
            }, remaining + 20);
            aiScheduledKey = `grace:${currentDiscardKey}`;
            return;
        }
    }

    const current = gameState.players.find(p => p.id === gameState.current_player_id);
    const speedCfg = BOT_SPEEDS[botSpeed] || BOT_SPEEDS.normal;
    // Host drives AI steps at normal speed; non-host active clients act only as fallback.
    const hostFallbackDelay = isHost ? 0 : 2500;

    if (!current || !current.is_ai) {
        stopAiTimer();
        const hasActiveAi = gameState.players.some(p => p.is_ai && !p.is_spectator);
        const rKey = `reactive:${roomCode}:${gameState.round_number || 1}:${gameState.discard_count || 0}`;
        if (gameState.match_open && hasActiveAi && !aiStepInFlight && reactiveAttemptedKey !== rKey) {
            if (!reactiveAiTimer) {
                reactiveAiTimer = setTimeout(() => {
                    reactiveAiTimer = null;
                    triggerReactiveAiSnap(rKey);
                }, speedCfg.match + 500 + hostFallbackDelay);
            }
        } else if (!gameState.match_open) {
            reactiveAttemptedKey = null;
            stopReactiveAiTimer();
        }
        return;
    }

    stopReactiveAiTimer();
    if (!gameState.match_open) {
        reactiveAttemptedKey = null;
    }
    if (aiStepInFlight) {
        return;
    }

    const desiredKey = `${current.id}:${gameState.turn_phase}:${gameState.state_version || 0}`;
    if (aiStepTimer && aiScheduledKey === desiredKey) {
        return;
    }
    if (aiStepTimer && aiScheduledKey !== desiredKey) {
        stopAiTimer();
    }

    // Apply match_open delay only once per fresh discard (on draw phase, or end_turn if snap pending)
    const shouldWaitForMatch = gameState.match_open && gameState.turn_phase === 'draw';
    const delay = (shouldWaitForMatch ? speedCfg.match : speedCfg.normal) + hostFallbackDelay;
    const expectedId = current.id;
    const expectedPhase = gameState.turn_phase;
    aiScheduledKey = desiredKey;
    aiStepTimer = setTimeout(() => {
        aiStepTimer = null;
        aiScheduledKey = null;
        triggerAiStep(expectedId, expectedPhase);
    }, delay);
}

async function triggerReactiveAiSnap(attemptKey) {
    if (aiStepInFlight || !roomCode || !playerId) return;
    if (reactiveAttemptedKey === attemptKey) return;
    reactiveAttemptedKey = attemptKey;
    aiStepInFlight = true;
    try {
        const res = await apiCall('/ai-step/', 'POST', {
            player_id: playerId,
            mode: 'reactive_snap',
        });
        if (res.acted) {
            await refreshGameState(true);
        }
    } catch (error) {
        console.error('Reactive AI snap error:', error);
    } finally {
        aiStepInFlight = false;
        maybeScheduleAiStep();
    }
}

async function triggerAiStep(expectedPlayerId, expectedPhase) {
    if (aiStepInFlight || !roomCode || !playerId) return;
    aiStepInFlight = true;
    aiScheduledKey = null;
    try {
        await apiCall('/ai-step/', 'POST', {
            player_id: playerId,
            expected_player_id: expectedPlayerId,
            expected_phase: expectedPhase,
        });
        await refreshGameState(true);
    } catch (error) {
        console.error('AI step error:', error);
    } finally {
        aiStepInFlight = false;
        maybeScheduleAiStep();
    }
}

function getPollInterval() {
    if (!gameState) return 1500;
    if (gameState.state === 'waiting') return 1500;
    if (gameState.state === 'finished') return 3000;
    if (gameState.match_open) return 650;
    return 1400;
}

function schedulePoll(delayMs = null) {
    stopPolling();
    if (!roomCode) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const ep = sessionEpoch;
    const effectiveDelay = delayMs !== null ? delayMs : getPollInterval();
    pollTimer = setTimeout(async () => {
        if (ep !== sessionEpoch || !roomCode) return;
        await refreshGameState(false);
        if (ep === sessionEpoch && roomCode) {
            schedulePoll(getPollInterval());
        }
    }, effectiveDelay);
}

function captureBoardRects() {
    const rects = { slots: {}, opponents: {}, deck: null, discard: null, drawn: null };
    if (typeof document.querySelectorAll !== 'function') return rects;
    const deckEl = document.getElementById('deck-pile');
    const discardEl = document.getElementById('discard-pile');
    // Measure the CARD inside #drawn-tray, never the full tray container!
    const drawnCardEl = document.querySelector('#drawn-tray .card');
    if (deckEl?.getBoundingClientRect) rects.deck = deckEl.getBoundingClientRect();
    if (discardEl?.getBoundingClientRect) rects.discard = discardEl.getBoundingClientRect();
    if (drawnCardEl?.getBoundingClientRect) {
        const tray = document.getElementById('drawn-tray');
        if (tray && tray.style.display !== 'none') {
            const r = drawnCardEl.getBoundingClientRect();
            const ow = drawnCardEl.offsetWidth || r.width;
            const oh = drawnCardEl.offsetHeight || r.height;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            rects.drawn = { left: cx - ow / 2, top: cy - oh / 2, width: ow, height: oh, right: cx + ow / 2, bottom: cy + oh / 2 };
        }
    }
    document.querySelectorAll('.card[data-player-id][data-carrot-index]').forEach(el => {
        if (el.getBoundingClientRect) {
            rects.slots[`${el.dataset.playerId}:${el.dataset.carrotIndex}`] = el.getBoundingClientRect();
        }
    });
    document.querySelectorAll('.opponent[data-player-id]').forEach(el => {
        if (el.getBoundingClientRect) {
            const firstCard = el.querySelector('.card');
            rects.opponents[el.dataset.playerId] = firstCard?.getBoundingClientRect
                ? firstCard.getBoundingClientRect()
                : el.getBoundingClientRect();
        }
    });
    return rects;
}

function playSoundsForNewLogs(prevTurnId) {
    const entries = gameState?.action_log || [];
    const newEntries = entries.filter(e => e.id > lastSoundLogId);
    if (newEntries.length) {
        lastSoundLogId = entries[entries.length - 1].id;
        for (const entry of newEntries.slice(-2)) {
            if (entry.type === 'match_hit') {
                const disc = gameState?.discard_count || 0;
                if (snapChainDiscardCount === disc) {
                    snapChainCount += 1;
                } else {
                    snapChainCount = 1;
                    snapChainDiscardCount = disc;
                }
                SoundFX.snapHit(snapChainCount);
            } else if (entry.type === 'match_miss') {
                snapChainCount = 0;
                SoundFX.snapMiss();
            } else if (entry.type === 'cooked') {
                SoundFX.cooked();
            } else if (entry.type === 'power_7' || entry.type === 'power_8' || entry.type === 'power_9') {
                SoundFX.power(entry.type.slice(-1));
            } else if (entry.type === 'timeout' && entry.actor_id === playerId && entry.id > lastNotifiedTimeoutLogId) {
                lastNotifiedTimeoutLogId = entry.id;
                showToast('⏱️ Your turn timed out and was auto-played.', 'info');
            } else if (['draw', 'draw_discard', 'discard', 'replace'].includes(entry.type)) {
                if (entry.type !== 'match_hit') snapChainCount = 0;
                SoundFX.flip();
            }
        }
    }
    if (gameState?.state === 'playing' && prevTurnId !== gameState.current_player_id && gameState.current_player_id === playerId) {
        SoundFX.yourTurn();
    }
}

function syncSeenSlotsFromState(state, myPlayer) {
    const entries = state?.action_log || [];
    let changed = false;
    for (const entry of entries) {
        if (entry.id <= lastSeenMemoryLogId) continue;
        if ((entry.type === 'power_9' || entry.type === 'match_hit' || entry.type === 'match_miss') && entry.highlights) {
            for (const h of entry.highlights) {
                if (h.player_id === playerId && playerSeenSlots[h.carrot_index]) {
                    delete playerSeenSlots[h.carrot_index];
                    changed = true;
                }
            }
        }
        lastSeenMemoryLogId = entry.id;
        changed = true;
    }
    if (myPlayer) {
        myPlayer.carrots.forEach((c, idx) => {
            if (c.empty) {
                if (playerSeenSlots[idx]) {
                    delete playerSeenSlots[idx];
                    changed = true;
                }
            } else if (c.peeking && c.card) {
                playerSeenSlots[idx] = c.card;
                changed = true;
            }
        });
    }
    if (changed) saveSeenSlots();
}

function showNewReactions() {
    const list = gameState?.reactions || [];
    const fresh = list.filter(r => r.id > lastReactionId);
    if (!fresh.length) return;
    lastReactionId = list[list.length - 1].id;

    fresh.forEach((r) => {
        let anchor = null;
        if (r.player_id === playerId) {
            anchor = document.getElementById('my-area');
        } else if (typeof document.querySelector === 'function') {
            anchor = document.querySelector(`.opponent[data-player-id="${r.player_id}"]`);
        }
        if (!anchor && typeof document.querySelector === 'function') {
            anchor = document.querySelector('.center-area');
        }
        const rect = anchor?.getBoundingClientRect?.();
        if (!rect || !rect.width || typeof document.createElement !== 'function' || !document.body) return;

        const existing = document.querySelectorAll(`.reaction-bubble[data-player-id="${r.player_id}"]`).length;
        const jitter = ((existing % 3) - 1) * 28;
        const bubble = document.createElement('div');
        bubble.className = 'reaction-bubble';
        bubble.dataset.playerId = String(r.player_id);
        bubble.textContent = `${r.emoji} ${r.name}`;
        bubble.style.left = `${Math.max(60, Math.min(window.innerWidth - 60, rect.left + rect.width / 2 + jitter))}px`;
        bubble.style.top = `${Math.max(54, rect.top + 8 + existing * 18)}px`;
        document.body.appendChild(bubble);
        setTimeout(() => bubble.remove(), 2200);
    });
}

async function refreshGameState(force = false, { suppressReplay = false } = {}) {
    if (!roomCode) return;
    const reqEpoch = sessionEpoch;
    const reqSeq = ++pollSeq;
    const reqRoom = roomCode;
    try {
        const query = playerId ? `?player_id=${playerId}` : '';
        const headers = {};
        if (playerToken) {
            headers['X-Player-Token'] = playerToken;
        }
        if (currentEtag && !force) {
            headers['If-None-Match'] = currentEtag;
        }

        const response = await fetch(`${API_BASE}/game-state/${reqRoom}/${query}`, { method: 'GET', headers });
        if (reqEpoch !== sessionEpoch || reqSeq !== pollSeq || !roomCode || roomCode !== reqRoom) return;
        if (response.status === 304) {
            maybeScheduleAiStep();
            return;
        }

        if (response.status === 404 || response.status === 403) {
            let reason = 'Room closed or you were removed from the table.';
            try {
                const body = await response.json();
                if (body?.error) {
                    if (body.error.includes('AI')) reason = 'Your seat was handed to an AI bot by the host.';
                    else reason = body.error;
                }
            } catch {
                // fallback message
            }
            if (reqEpoch !== sessionEpoch || reqSeq !== pollSeq || !roomCode || roomCode !== reqRoom) return;
            backToLobby(true);
            showToast(reason, 'info');
            return;
        }

        const text = await response.text();
        if (reqEpoch !== sessionEpoch || reqSeq !== pollSeq || !roomCode || roomCode !== reqRoom) return;
        let state = {};
        try {
            state = text ? JSON.parse(text) : {};
        } catch {
            return;
        }
        if (!response.ok) {
            throw new Error(state.error || 'API error');
        }

        if (
            state.room_code === reqRoom
            && gameState
            && gameState.room_code === reqRoom
            && typeof state.state_version === 'number'
            && typeof gameState.state_version === 'number'
            && state.state_version < gameState.state_version
        ) {
            return;
        }

        const newEtag = response.headers?.get?.('ETag') || response.headers?.get?.('etag');
        if (newEtag) {
            currentEtag = newEtag;
        }

        if (state.server_time) {
            const parsed = Date.parse(state.server_time);
            if (!Number.isNaN(parsed)) {
                serverClockOffsetMs = parsed - Date.now();
            }
        }

        const prevState = gameState?.state;
        const prevRound = gameState?.round_number;
        const prevPower = gameState?.pending_power;
        const prevTurnId = gameState?.current_player_id;

        const preRects = captureBoardRects();
        gameState = state;

        if (state.turn_phase !== 'power' || prevPower !== state.pending_power) {
            swapSelections = [];
        }
        if (!state.match_open) {
            snapMode = false;
            snapGraceKey = null;
            snapGraceUntilMs = 0;
            reactiveAttemptedKey = null;
        }
        if ((prevRound && state.round_number !== prevRound) || (prevState === 'finished' && state.state === 'playing')) {
            lastAnimatedLogId = 0;
            lastSeenLogId = 0;
            lastSeenMemoryLogId = 0;
            lastSoundLogId = 0;
            lastReactionId = 0;
            lastNotifiedTimeoutLogId = 0;
            playerSeenSlots = {};
            clearSavedSeenSlots();
            reactiveAttemptedKey = null;
            lastBoardRenderKey = '';
            timedOutTurnKey = null;
            lastShownGameOverRoundKey = null;
            clearTempPeek(false);
        }

        const myPlayer = state.players.find(p => p.id === playerId);
        if (myPlayer) {
            const newIsHost = Boolean(myPlayer.is_host);
            if (prevState && !lastKnownIsHost && newIsHost) {
                showToast('👑 You are now the table host!', 'info');
            }
            isHost = newIsHost;
            lastKnownIsHost = newIsHost;
        }
        if (suppressReplay) {
            const entries = state.action_log || [];
            const latestLogId = entries.length ? entries[entries.length - 1].id : 0;
            lastAnimatedLogId = latestLogId;
            lastSeenLogId = latestLogId;
            lastSoundLogId = latestLogId;
            lastSeenMemoryLogId = latestLogId;
            const reacts = state.reactions || [];
            lastReactionId = reacts.length ? reacts[reacts.length - 1].id : 0;
        }
        syncSeenSlotsFromState(state, myPlayer);

        syncPreferenceButtons();

        if (state.state === 'waiting' && prevState && prevState !== 'waiting') {
            showWaitingScreen();
            return;
        }
        if (state.state === 'playing' && (prevState === 'finished' || prevState === 'waiting' || (prevRound && state.round_number !== prevRound))) {
            showScreen('game-screen');
        }

        updateUI();
        playSoundsForNewLogs(prevTurnId);
        showNewReactions();
        runNewLogAnimations(preRects);

        if (state.state === 'finished' && prevState !== 'finished') {
            stopTurnTimer();
            await showGameOver();
        }
    } catch (error) {
        console.error('Poll error:', error);
    }
}

function enterInviteMode(code) {
    const cleanCode = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (!cleanCode) return;
    switchLobbyTab('multi');
    const codeInput = document.getElementById('room-code-input');
    if (codeInput) {
        codeInput.value = cleanCode;
        codeInput.style.display = 'none';
    }

    const banner = document.getElementById('invite-banner');
    const bannerText = document.getElementById('invite-banner-text');
    const tabs = document.getElementById('lobby-mode-tabs');
    const createBtn = document.getElementById('create-room-btn');
    const divider = document.getElementById('multi-divider');
    const joinBtn = document.getElementById('join-room-btn');

    if (banner) banner.style.display = 'flex';
    if (bannerText) bannerText.textContent = `You're invited to Table ${cleanCode}!`;
    if (tabs) tabs.style.display = 'none';
    if (createBtn) createBtn.style.display = 'none';
    if (divider) divider.style.display = 'none';
    if (joinBtn) {
        joinBtn.textContent = `Join Table ${cleanCode}`;
        joinBtn.classList.add('full-width');
    }

    const nameInput = document.getElementById('player-name');
    if (nameInput && !isCoarsePointer() && typeof nameInput.focus === 'function') {
        nameInput.focus();
    }
}

function exitInviteMode() {
    const banner = document.getElementById('invite-banner');
    const tabs = document.getElementById('lobby-mode-tabs');
    const createBtn = document.getElementById('create-room-btn');
    const divider = document.getElementById('multi-divider');
    const joinBtn = document.getElementById('join-room-btn');
    const codeInput = document.getElementById('room-code-input');

    if (banner) banner.style.display = 'none';
    if (tabs) tabs.style.display = 'grid';
    if (createBtn) createBtn.style.display = 'inline-flex';
    if (divider) divider.style.display = 'flex';
    if (codeInput) {
        codeInput.value = '';
        codeInput.style.display = '';
    }
    if (joinBtn) {
        joinBtn.textContent = 'Join';
        joinBtn.classList.remove('full-width');
    }
    if (typeof window !== 'undefined' && window.location?.search && window.history?.replaceState) {
        window.history.replaceState({}, '', window.location.pathname || '/');
    }
    document.getElementById('invite-existing-note')?.remove?.();
    switchLobbyTab('solo');
}

async function tryReconnect() {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room');
    const cleanUrlRoom = urlRoom ? urlRoom.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : '';
    const session = loadSession();
    if (cleanUrlRoom) {
        enterInviteMode(cleanUrlRoom);
        if (session && session.roomCode !== cleanUrlRoom) {
            const note = document.createElement('p');
            note.className = 'invite-existing-note';
            note.id = 'invite-existing-note';
            note.textContent = `Note: You are still seated in Table ${session.roomCode} if you return to /.`;
            document.getElementById('invite-banner')?.after?.(note);
        }
    }

    if (!session) return false;
    if (cleanUrlRoom && cleanUrlRoom !== session.roomCode) {
        return false;
    }

    playerId = session.playerId;
    playerToken = session.playerToken;
    roomCode = session.roomCode;
    isHost = session.isHost;
    lastKnownIsHost = isHost;

    try {
        currentEtag = null;
        const response = await fetch(`${API_BASE}/game-state/${roomCode}/?player_id=${playerId}`, {
            method: 'GET',
            headers: playerToken ? { 'X-Player-Token': playerToken } : {},
        });
        if (!response.ok) {
            throw new Error('Reconnect failed');
        }
        const etag = response.headers?.get?.('ETag') || response.headers?.get?.('etag');
        if (etag) currentEtag = etag;
        const state = await response.json();
        const me = state.players.find(p => p.id === playerId);
        if (!me) {
            throw new Error('Player no longer in room');
        }
        isHost = Boolean(me.is_host);
        lastKnownIsHost = isHost;
        gameState = state;
        const entries = state.action_log || [];
        lastAnimatedLogId = entries.length ? entries[entries.length - 1].id : 0;
        lastSeenLogId = lastAnimatedLogId;
        lastSoundLogId = lastAnimatedLogId;
        const reacts = state.reactions || [];
        lastReactionId = reacts.length ? reacts[reacts.length - 1].id : 0;
        playerSeenSlots = {};
        if (!loadSeenSlots()) {
            lastSeenMemoryLogId = lastAnimatedLogId;
        }
        syncSeenSlotsFromState(state, me);
        saveSession();
        syncPreferenceButtons();

        if (state.state === 'waiting') {
            showWaitingScreen();
        } else if (state.state === 'playing') {
            showScreen('game-screen');
            updateUI();
        } else if (state.state === 'finished') {
            await showGameOver();
        }
        schedulePoll();
        return true;
    } catch {
        clearSession();
        playerId = null;
        playerToken = null;
        roomCode = null;
        isHost = false;
        lastKnownIsHost = false;
        return false;
    }
}

function showWaitingScreen() {
    document.getElementById('room-code-display').textContent = roomCode;
    const qrImg = document.getElementById('room-qr-img');
    if (qrImg && roomCode && qrImg.dataset.code !== roomCode) {
        qrImg.classList.remove('loaded');
        qrImg.onload = () => qrImg.classList.add('loaded');
        qrImg.dataset.code = roomCode;
        qrImg.src = `${API_BASE}/room-qr/${encodeURIComponent(roomCode)}.svg`;
    }
    showScreen('waiting-screen');
    updateUI();
}

function switchLobbyTab(tab) {
    activeLobbyTab = tab;
    const soloTab = document.getElementById('tab-solo');
    const multiTab = document.getElementById('tab-multi');
    soloTab?.classList.toggle('active', tab === 'solo');
    soloTab?.setAttribute('aria-selected', String(tab === 'solo'));
    multiTab?.classList.toggle('active', tab === 'multi');
    multiTab?.setAttribute('aria-selected', String(tab === 'multi'));
    document.getElementById('panel-solo')?.classList.toggle('active', tab === 'solo');
    document.getElementById('panel-multi')?.classList.toggle('active', tab === 'multi');
    syncPreferenceButtons();
}

function updateSegGroup(selector, matchFn) {
    document.querySelectorAll(selector).forEach(btn => {
        const active = matchFn(btn);
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}

function selectSoloBots(count) {
    soloNumBots = count;
    updateSegGroup('#solo-bots-group .seg-btn', btn => Number(btn.dataset.bots) === count);
}

function selectSoloDifficulty(diff) {
    soloDifficulty = diff;
    updateSegGroup('#solo-diff-group .seg-btn', btn => btn.dataset.diff === diff);
}

function selectSoloCarrots(count) {
    soloCarrots = count;
    updateSegGroup('#solo-carrots-group .seg-btn', btn => Number(btn.dataset.carrots) === count);
    const label = document.getElementById('quick-rules-carrots');
    if (label) label.textContent = `${count} face-down carrots`;
}

function selectSoloTarget(target) {
    soloTarget = target;
    updateSegGroup('#solo-target-group .seg-btn', btn => Number(btn.dataset.target) === target);
}

function resetLocalRoundTracking() {
    currentEtag = null;
    lastSeenLogId = 0;
    lastSeenMemoryLogId = 0;
    lastSoundLogId = 0;
    lastAnimatedLogId = 0;
    lastReactionId = 0;
    lastNotifiedTimeoutLogId = 0;
    snapChainCount = 0;
    snapChainDiscardCount = 0;
    reactiveAttemptedKey = null;
    snapGraceKey = null;
    snapGraceUntilMs = 0;
    playerSeenSlots = {};
    clearSavedSeenSlots();
    lastBoardRenderKey = '';
    lastShownGameOverRoundKey = null;
    timedOutTurnKey = null;
    snapMode = false;
    swapSelections = [];
    clearTempPeek(false);
}

async function createSoloGame() {
    const nameInput = document.getElementById('player-name');
    const name = (nameInput?.value.trim() || 'You').slice(0, 20);
    if (nameInput && !nameInput.value.trim()) {
        nameInput.value = name;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    await withActionLock(async () => {
        try {
            const result = await apiCall('/create-solo-game/', 'POST', {
                name,
                num_bots: soloNumBots,
                difficulty: soloDifficulty,
                starting_carrots: soloCarrots,
                target_score: soloTarget,
            });
            sessionEpoch += 1;
            playerId = result.player_id;
            playerToken = result.player_token;
            roomCode = result.room_code;
            isHost = true;
            lastKnownIsHost = true;
            resetLocalRoundTracking();
            saveSession();
            await refreshGameState(true);
            showScreen('game-screen');
            schedulePoll();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function addBot() {
    const select = document.getElementById('bot-difficulty-select');
    const difficulty = select ? select.value : 'medium';
    await withActionLock(async () => {
        try {
            await apiCall('/add-bot/', 'POST', { player_id: playerId, difficulty });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function removeBot(botPlayerId) {
    await withActionLock(async () => {
        try {
            await apiCall('/remove-bot/', 'POST', {
                player_id: playerId,
                bot_player_id: botPlayerId,
            });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function kickPlayer(targetPlayerId) {
    await withActionLock(async () => {
        try {
            await apiCall('/kick-player/', 'POST', {
                player_id: playerId,
                target_player_id: targetPlayerId,
            });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

function takeoverBot(targetPlayerId) {
    const targetName = gameState?.players?.find(p => p.id === targetPlayerId)?.name || 'this player';
    showConfirmModal(
        'Hand Seat to AI Bot?',
        `Replace ${targetName} with an AI bot for the rest of the round? They won't be able to retake their seat mid-round.`,
        'Hand to Bot',
        async () => {
            await withActionLock(async () => {
                try {
                    const res = await apiCall('/takeover-bot/', 'POST', {
                        player_id: playerId,
                        target_player_id: targetPlayerId,
                    });
                    showToast(`🤖 ${res.name} took over seat`, 'info');
                    await refreshGameState(true);
                } catch (error) {
                    showToast(error.message, 'error');
                }
            });
        }
    );
}

let settingsSaveTimer = null;

function updateRoomSettings() {
    if (!isHost || !playerId) return;
    if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
    settingsSaveTimer = setTimeout(async () => {
        settingsSaveTimer = null;
        if (!isHost || !playerId) return;
        const starting_carrots = Number(document.getElementById('setting-carrots')?.value || 4);
        const target_score = Number(document.getElementById('setting-target')?.value || 0);
        const turn_timer_seconds = Number(document.getElementById('setting-timer')?.value || 0);
        try {
            await apiCall('/update-room-settings/', 'POST', {
                player_id: playerId,
                starting_carrots,
                target_score,
                turn_timer_seconds,
            });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    }, 120);
}

async function performLeaveRoom() {
    sessionEpoch += 1;
    stopPolling();
    stopAiTimer();
    stopReactiveAiTimer();
    stopTurnTimer();
    const leavingRoom = roomCode;
    const leavingPlayer = playerId;
    if (leavingRoom && leavingPlayer) {
        try {
            await apiCall('/leave-room/', 'POST', { player_id: leavingPlayer });
        } catch {
            // Room may already be closed
        }
    }
    backToLobby(true);
}

function leaveRoom() {
    // Only confirm when leaving an active multiplayer game (>1 human player); Solo leaves immediately!
    if (gameState?.state === 'playing' && hasMultipleHumansOrRemoteHost()) {
        showConfirmModal(
            'Leave Active Game?',
            'Your seat will be handed to an AI bot so the rest of the table can keep playing.',
            'Leave Table',
            performLeaveRoom
        );
        return;
    }
    performLeaveRoom();
}

async function createRoom() {
    const name = document.getElementById('player-name').value.trim();
    if (!name) {
        showToast('Please enter your name', 'error');
        return;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    await withActionLock(async () => {
        try {
            const result = await apiCall('/create-room/', 'POST', { name });
            sessionEpoch += 1;
            playerId = result.player_id;
            playerToken = result.player_token;
            roomCode = result.room_code;
            isHost = true;
            lastKnownIsHost = true;
            resetLocalRoundTracking();
            saveSession();
            await refreshGameState(true);
            showWaitingScreen();
            schedulePoll();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function joinRoom() {
    const name = document.getElementById('player-name').value.trim();
    const code = document.getElementById('room-code-input').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

    if (!name || !code) {
        showToast('Enter both your name and a room code', 'error');
        return;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    await withActionLock(async () => {
        try {
            const result = await apiCall('/join-room/', 'POST', { name, room_code: code });
            sessionEpoch += 1;
            playerId = result.player_id;
            playerToken = result.player_token;
            roomCode = result.room_code;
            isHost = false;
            lastKnownIsHost = false;
            resetLocalRoundTracking();
            saveSession();
            await refreshGameState(true, { suppressReplay: Boolean(result.is_spectator) });
            if (result.is_spectator) {
                if (gameState?.state === 'finished') {
                    await showGameOver();
                } else {
                    showScreen('game-screen');
                }
                showToast('👀 Joined as spectator — you will be dealt in next round!', 'info');
            } else {
                showWaitingScreen();
            }
            schedulePoll();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function startGame() {
    await withActionLock(async () => {
        try {
            await apiCall('/start-game/', 'POST', { player_id: playerId });
            sessionEpoch += 1;
            resetLocalRoundTracking();
            await refreshGameState(true);
            showScreen('game-screen');
            schedulePoll();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function playAgain() {
    await withActionLock(async () => {
        try {
            await apiCall('/play-again/', 'POST', { player_id: playerId });
            sessionEpoch += 1;
            resetLocalRoundTracking();
            await refreshGameState(true);
            showScreen('game-screen');
            schedulePoll();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function returnToWaitingRoom() {
    await withActionLock(async () => {
        try {
            await apiCall('/return-to-waiting/', 'POST', { player_id: playerId });
            sessionEpoch += 1;
            resetLocalRoundTracking();
            await refreshGameState(true);
            showWaitingScreen();
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

function copyRoomCode() {
    if (!roomCode) return;
    navigator.clipboard?.writeText(roomCode)
        .then(() => showToast(`Copied room code: ${roomCode}`, 'success'))
        .catch(() => showToast(`Room code: ${roomCode}`, 'info'));
}

function copyInviteLink() {
    if (!roomCode) return;
    const url = `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    navigator.clipboard?.writeText(url)
        .then(() => showToast('Invite link copied!', 'success'))
        .catch(() => showToast(url, 'info'));
}

async function shareInviteLink() {
    if (!roomCode) return;
    const url = `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    if (navigator.share) {
        try {
            await navigator.share({
                title: `Join Carrots Table ${roomCode}`,
                text: `Play Carrots with me! Room code: ${roomCode}`,
                url,
            });
            return;
        } catch {
            // User canceled share or share failed — fallback silently
        }
    }
    copyInviteLink();
}

function syncGameOverHostControls(isMatchOver = false) {
    const playAgainBtn = document.getElementById('play-again-btn');
    const returnWaitingBtn = document.getElementById('return-waiting-btn');
    const waitMsg = document.getElementById('play-again-wait-msg');
    const isSingleRound = (gameState?.target_score || 0) === 0;
    if (playAgainBtn && waitMsg) {
        playAgainBtn.style.display = isHost ? 'inline-flex' : 'none';
        if (isMatchOver) {
            playAgainBtn.textContent = 'Start New Match';
        } else if (isSingleRound) {
            playAgainBtn.textContent = 'Play Again';
        } else {
            playAgainBtn.textContent = 'Play Next Round';
        }
        waitMsg.style.display = isHost ? 'none' : 'block';
    }
    if (returnWaitingBtn) {
        returnWaitingBtn.style.display = isHost ? 'inline-flex' : 'none';
    }
}

function updateUI() {
    if (!gameState) return;

    if (gameState.state === 'waiting') {
        updateWaitingRoom();
    } else if (gameState.state === 'playing') {
        if (!document.getElementById('game-screen').classList.contains('active')) {
            showScreen('game-screen');
        }
        updateGameBoard();
    } else if (gameState.state === 'finished') {
        // Keep Game Over host controls synced immediately if host leaves mid-Game-Over!
        syncGameOverHostControls(Boolean(lastGameOverScores?.match_over));
    }
}

function updateWaitingRoom() {
    const playersList = document.getElementById('players-list');
    const countBadge = document.getElementById('player-count-badge');
    const startBtn = document.getElementById('start-btn');
    const waitingMsg = document.getElementById('waiting-msg');
    const botControls = document.getElementById('bot-controls');
    const addBotBtn = document.getElementById('add-bot-btn');
    const settingsPanel = document.getElementById('room-settings-panel');
    const settingsSummary = document.getElementById('room-settings-summary');

    if (countBadge) {
        countBadge.textContent = `${gameState.players.length} / 8`;
    }
    if (startBtn) {
        startBtn.style.display = isHost ? 'inline-flex' : 'none';
        startBtn.disabled = gameState.players.length < 2;
        startBtn.textContent = gameState.players.length < 2
            ? 'Need at least 2 players...'
            : 'Start Game';
    }
    if (waitingMsg) {
        waitingMsg.style.display = isHost ? 'none' : 'block';
    }
    if (botControls) {
        botControls.style.display = isHost ? 'flex' : 'none';
    }
    if (addBotBtn) {
        addBotBtn.disabled = gameState.players.length >= 8;
    }

    const carrotsVal = String(gameState.starting_carrots || 4);
    const targetVal = String(gameState.target_score || 0);
    const timerVal = String(gameState.turn_timer_seconds || 0);

    if (settingsPanel) {
        settingsPanel.style.display = isHost ? 'grid' : 'none';
        if (isHost) {
            const cEl = document.getElementById('setting-carrots');
            const tEl = document.getElementById('setting-target');
            const tmEl = document.getElementById('setting-timer');
            if (cEl) cEl.value = carrotsVal;
            if (tEl) tEl.value = targetVal;
            if (tmEl) tmEl.value = timerVal;
        }
    }
    if (settingsSummary) {
        settingsSummary.style.display = isHost ? 'none' : 'block';
        const matchLabel = targetVal === '0' ? 'Single Round' : `To ${targetVal} pts`;
        const timerLabel = timerVal === '0' ? 'No timer' : `${timerVal}s turns`;
        settingsSummary.textContent = `Rules: ${carrotsVal} Carrots · ${matchLabel} · ${timerLabel}`;
    }

    playersList.innerHTML = gameState.players.map(p => `
        <div class="player-item">
            <div class="player-item-left">
                <div class="position seat-color-${p.position % 8}">${p.position + 1}</div>
                <span>${p.is_ai ? '<span aria-hidden="true">🤖</span> ' : ''}${escapeHtml(p.name)}${p.id === playerId ? ' (you)' : ''}</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
                ${p.is_host ? '<span class="host-tag">HOST</span>' : ''}
                ${p.is_ai ? `<span class="bot-tag">${escapeHtml(p.ai_difficulty || 'medium')}</span>` : ''}
                ${isHost && p.id !== playerId
                    ? (p.is_ai
                        ? `<button type="button" class="remove-bot-btn" onclick="removeBot(${p.id})" title="Remove bot ${escapeHtml(p.name)}" aria-label="Remove bot ${escapeHtml(p.name)}">✕</button>`
                        : `<button type="button" class="remove-bot-btn" onclick="kickPlayer(${p.id})" title="Kick ${escapeHtml(p.name)}" aria-label="Kick ${escapeHtml(p.name)}">✕</button>`)
                    : ''}
            </div>
        </div>
    `).join('');
}

function getSuitSymbol(suit) {
    const symbols = { hearts: '♥', diamonds: '♦', clubs: '♣', spades: '♠' };
    return symbols[suit] || '';
}

function cardSpokenName(card) {
    if (!card) return 'unknown card';
    const names = { A: 'Ace', J: 'Jack', Q: 'Queen', K: 'King' };
    const r = names[card.value] || card.value;
    const pts = isRedKing(card) ? ' (Red King, minus 1 point)' : '';
    return `${r} of ${card.suit}${pts}`;
}

function cardVisualClasses(card) {
    const cls = [escapeHtml(card.suit)];
    if (isCourtCard(card)) cls.push('court-card');
    if (isRedKing(card)) cls.push('red-king');
    return cls.join(' ');
}

function renderCardInner(card) {
    const sym = getSuitSymbol(card.suit);
    const val = escapeHtml(card.value);
    const rkBadge = isRedKing(card) ? '<span class="red-king-chip" aria-hidden="true">★-1</span>' : '';
    return `
        <span class="card-corner top-left" aria-hidden="true"><span>${val}</span><span>${sym}</span></span>
        <span class="card-center-suit" aria-hidden="true">${sym}</span>
        <span class="card-corner bottom-right" aria-hidden="true"><span>${val}</span><span>${sym}</span></span>
        ${rkBadge}
    `;
}

function getRecentHighlights() {
    const log = gameState?.action_log || [];
    const latest = log.length ? log[log.length - 1] : null;
    if (!latest || !latest.highlights) return new Set();
    return new Set(latest.highlights.map(h => `${h.player_id}:${h.carrot_index}`));
}

function computeBoardRenderKey() {
    const tempKey = localTempPeek
        ? `${localTempPeek.playerId}:${localTempPeek.carrotIndex}:${localTempPeek.card?.value || ''}`
        : '';
    const swapKey = swapSelections.map(s => `${s.playerId}:${s.carrotIndex}`).join(',');
    const logLastId = gameState.action_log?.length
        ? gameState.action_log[gameState.action_log.length - 1].id
        : 0;
    return JSON.stringify({
        round: gameState.round_number,
        turn: gameState.current_player_id,
        phase: gameState.turn_phase,
        source: gameState.drawn_source,
        power: gameState.pending_power,
        match: gameState.match_open,
        cooked: gameState.cooked_by_id,
        finalTurn: gameState.is_final_turn,
        discard: gameState.discard_pile,
        recentDiscards: gameState.recent_discards,
        deck: gameState.deck_count,
        players: gameState.players,
        snapMode,
        swapKey,
        tempKey,
        logLastId,
        fourColorDeck,
    });
}

function captureFocusIdentity() {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    if (el.dataset?.playerId && el.dataset?.carrotIndex !== undefined) {
        return { kind: 'card', playerId: el.dataset.playerId, carrotIndex: el.dataset.carrotIndex };
    }
    if (el.id) {
        return { kind: 'id', id: el.id };
    }
    return null;
}

function restoreFocusIdentity(ident) {
    if (!ident || isAnyModalOpen()) return;
    if (ident.kind === 'card') {
        const el = document.querySelector(`.card[data-player-id="${ident.playerId}"][data-carrot-index="${ident.carrotIndex}"]`);
        if (el && el.getAttribute('tabindex') !== null) el.focus();
    } else if (ident.kind === 'id') {
        const el = document.getElementById(ident.id);
        if (el && el.offsetParent !== null) el.focus();
    }
}

function updateTurnTimerDisplay() {
    const pill = document.getElementById('turn-timer-pill');
    const valEl = document.getElementById('turn-timer-val');
    if (!pill || !valEl) return;

    if (!gameState || gameState.state !== 'playing' || !gameState.turn_timer_seconds || !gameState.turn_started_at) {
        pill.style.display = 'none';
        pill.classList.remove('urgent');
        return;
    }

    const startedMs = Date.parse(gameState.turn_started_at);
    if (Number.isNaN(startedMs)) {
        pill.style.display = 'none';
        return;
    }

    const nowMs = Date.now() + serverClockOffsetMs;
    const remainingMs = startedMs + (gameState.turn_timer_seconds * 1000) - nowMs;
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    pill.style.display = 'inline-flex';
    valEl.textContent = `${remainingSec}s`;
    pill.classList.toggle('urgent', remainingSec <= 5);

    const turnKey = `${gameState.round_number}:${gameState.current_player_id}:${gameState.turn_started_at}`;
    if (remainingMs <= 0 && (isHost || remainingMs <= -2000) && timedOutTurnKey !== turnKey) {
        timedOutTurnKey = turnKey;
        const reqEpoch = sessionEpoch;
        const scheduleRetry = () => {
            setTimeout(() => {
                if (reqEpoch === sessionEpoch && timedOutTurnKey === turnKey) {
                    timedOutTurnKey = null;
                }
            }, 1000);
        };
        apiCall('/timeout-turn/', 'POST', { player_id: playerId })
            .then((res) => {
                if (res && res.timed_out === false && res.reason === 'not_expired') {
                    scheduleRetry();
                    return;
                }
                return refreshGameState(true);
            })
            .catch(() => {
                scheduleRetry();
            });
    }
}

function startTurnTimer() {
    stopTurnTimer();
    updateTurnTimerDisplay();
    if (gameState?.state === 'playing' && (gameState.turn_timer_seconds || 0) > 0 && gameState.turn_started_at) {
        turnTimerInterval = setInterval(updateTurnTimerDisplay, 250);
    }
}

function getAiStatusText(phase, pendingPower) {
    if (phase === 'draw') return 'drawing...';
    if (phase === 'action') return 'deciding...';
    if (phase === 'power') return `Power ${pendingPower || ''}...`;
    if (phase === 'end_turn') return 'finishing...';
    return 'thinking...';
}

function updateGameBoard() {
    const myPlayer = gameState.players.find(p => p.id === playerId);
    const isSpectator = Boolean(myPlayer?.is_spectator);
    const currentPlayer = gameState.players.find(p => p.id === gameState.current_player_id);
    const isMyTurn = !isSpectator && gameState.current_player_id === playerId;
    const phase = gameState.turn_phase;
    const highlights = getRecentHighlights();

    document.getElementById('game-room-code').textContent = roomCode;
    document.getElementById('round-number').textContent = gameState.round_number || 1;
    document.getElementById('deck-count').textContent = gameState.deck_count;
    document.getElementById('deck-pile-count').textContent = gameState.deck_count;

    const hostPill = document.getElementById('game-host-pill');
    if (hostPill) {
        hostPill.style.display = (isHost && isMultiplayerTable()) ? 'inline-flex' : 'none';
    }

    const targetPill = document.getElementById('match-target-pill');
    const targetValEl = document.getElementById('match-target-val');
    if (targetPill && targetValEl) {
        if ((gameState.target_score || 0) > 0) {
            targetPill.style.display = 'inline-flex';
            targetValEl.textContent = `${gameState.target_score} pts`;
        } else {
            targetPill.style.display = 'none';
        }
    }

    const turnIndicator = document.getElementById('turn-indicator');
    const turnChanged = lastTurnPlayerId !== gameState.current_player_id;
    lastTurnPlayerId = gameState.current_player_id;

    if (isMyTurn) {
        turnIndicator.textContent = gameState.is_final_turn ? 'Your Final Turn!' : 'Your Turn!';
        turnIndicator.className = `turn-indicator my-turn${turnChanged ? ' turn-pop' : ''}`;
    } else {
        turnIndicator.textContent = `${currentPlayer ? currentPlayer.name : 'Someone'}'s Turn`;
        turnIndicator.className = `turn-indicator${turnChanged ? ' turn-pop' : ''}`;
    }

    const cookedBanner = document.getElementById('cooked-banner');
    if (gameState.cooked_by_id) {
        const chef = gameState.players.find(p => p.id === gameState.cooked_by_id);
        const chefName = chef ? chef.name : 'Someone';
        const scopeLabel = (gameState.target_score || 0) > 0 ? 'ROUND' : 'GAME';
        if (gameState.is_final_turn) {
            const takeVerb = (chef?.id === playerId && chefName === 'You') ? 'You take' : `${chefName} takes`;
            cookedBanner.textContent = `🔥 FINAL TURN OF THE ${scopeLabel}! ${takeVerb} the last turn!`;
            cookedBanner.className = 'cooked-banner final-turn';
        } else {
            cookedBanner.textContent = `🔥 ${chefName} claimed COOKED! Everyone (including ${chefName}) gets one final turn!`;
            cookedBanner.className = 'cooked-banner';
        }
        cookedBanner.style.display = 'block';
    } else {
        cookedBanner.style.display = 'none';
    }

    const spectatorBanner = document.getElementById('spectator-banner');
    const myArea = document.getElementById('my-area');
    if (spectatorBanner) {
        if (isSpectator) {
            const nextRound = (gameState.round_number || 1) + 1;
            spectatorBanner.textContent = `👀 Spectating Round ${gameState.round_number || 1} — you'll be dealt into Round ${nextRound} automatically!`;
            spectatorBanner.style.display = 'block';
        } else {
            spectatorBanner.style.display = 'none';
        }
    }
    if (myArea) {
        myArea.style.display = isSpectator ? 'none' : 'block';
    }

    updatePhaseBanner(isMyTurn, phase, currentPlayer, myPlayer, isSpectator);
    startTurnTimer();

    const prevPhaseKey = `${gameState.current_player_id}:${gameState.turn_phase}:${gameState.pending_power || ''}:${swapSelections.length}`;
    const renderKey = computeBoardRenderKey();
    if (renderKey !== lastBoardRenderKey) {
        const savedFocus = captureFocusIdentity();
        lastBoardRenderKey = renderKey;

        const deckPile = document.getElementById('deck-pile');
        const canDrawDeck = isMyTurn && phase === 'draw';
        const thinClass = gameState.deck_count < 12 ? 'deck-thin' : '';
        deckPile.className = `card card-back deck-card ${thinClass} ${canDrawDeck ? 'draw-ready interactive' : ''}`;
        if (canDrawDeck) {
            deckPile.setAttribute('role', 'button');
            deckPile.setAttribute('tabindex', '0');
            deckPile.setAttribute('aria-label', `Draw from deck (${gameState.deck_count} cards left)`);
        } else {
            deckPile.removeAttribute('role');
            deckPile.removeAttribute('tabindex');
            deckPile.setAttribute('aria-label', `Deck (${gameState.deck_count} cards left)`);
        }

        const discardPile = document.getElementById('discard-pile');
        if (gameState.discard_pile) {
            const card = gameState.discard_pile;
            const canDrawDiscard = isMyTurn && phase === 'draw' && (myPlayer?.active_carrot_count || 0) > 0;
            discardPile.className = `card face-up ${cardVisualClasses(card)} discard-card ${canDrawDiscard ? 'draw-ready interactive' : ''}`;
            discardPile.innerHTML = renderCardInner(card);
            if (canDrawDiscard) {
                discardPile.setAttribute('role', 'button');
                discardPile.setAttribute('tabindex', '0');
                discardPile.setAttribute('aria-label', `Take ${cardSpokenName(card)} from discard pile`);
            } else {
                discardPile.removeAttribute('role');
                discardPile.removeAttribute('tabindex');
                discardPile.setAttribute('aria-label', `Discard pile: ${cardSpokenName(card)}`);
            }
        } else {
            discardPile.className = 'card discard-card empty-slot';
            discardPile.innerHTML = '<span>Empty</span>';
            discardPile.removeAttribute('role');
            discardPile.removeAttribute('tabindex');
            discardPile.setAttribute('aria-label', 'Discard pile empty');
        }

        updateOpponents(myPlayer, isMyTurn, phase, highlights);
        if (!isSpectator) {
            updateMyCarrots(myPlayer, isMyTurn, phase, highlights);
            updateDrawnTray(myPlayer, isMyTurn, phase);
        }
        updateCoachHint(myPlayer, isMyTurn, phase);
        updateRecentDiscards();
        updateActionButtons(myPlayer, isMyTurn, phase, isSpectator);
        updateActionLog();

        // Auto-focus first opponent card for keyboard targeting on Power 8 / Power 9 step 2
        if (!isAnyModalOpen() && isMyTurn && phase === 'power' && !snapMode) {
            if (gameState.pending_power === '8' && savedFocus?.kind !== 'card') {
                const firstOpp = document.querySelector('#opponents-area .card.interactive');
                firstOpp?.focus?.();
            } else if (gameState.pending_power === '9' && swapSelections.length === 1 && swapSelections[0].playerId === playerId) {
                const firstOpp = document.querySelector('#opponents-area .card.interactive');
                if (firstOpp) firstOpp.focus();
                else restoreFocusIdentity(savedFocus);
            } else {
                restoreFocusIdentity(savedFocus);
            }
        } else {
            restoreFocusIdentity(savedFocus);
        }
    }

    void prevPhaseKey;
    maybeScheduleAiStep();
}

function updateRecentDiscards() {
    const strip = document.getElementById('recent-discards');
    if (!strip) return;
    const recent = (gameState?.recent_discards || []).slice(0, -1);
    if (!recent.length) {
        strip.style.display = 'none';
        strip.innerHTML = '';
        return;
    }
    strip.style.display = 'flex';
    strip.innerHTML = `<span>Earlier:</span>${recent.map(c =>
        `<span class="recent-discard-chip ${escapeHtml(c.suit)}">${escapeHtml(c.value)}${getSuitSymbol(c.suit)}</span>`
    ).join('')}`;
}

function updateCoachHint(myPlayer, isMyTurn, phase) {
    const box = document.getElementById('coach-hint');
    if (!box) return;
    if (!coachEnabled || !gameState || gameState.state !== 'playing' || !myPlayer || myPlayer.is_spectator) {
        box.style.display = 'none';
        box.textContent = '';
        return;
    }

    if (isMultiplayerTable()) {
        box.style.display = 'block';
        box.textContent = '💡 Coach Hints are paused in multiplayer games so everyone plays on equal memory.';
        return;
    }

    const touch = isCoarsePointer();
    const verb = touch ? 'Tap' : 'Click';
    const key = (k) => touch ? '' : ` (${k})`;

    const activeIndices = [];
    myPlayer.carrots.forEach((c, idx) => {
        if (!c.empty) activeIndices.push(idx);
    });
    const knownEntries = activeIndices
        .filter(idx => Boolean(playerSeenSlots[idx]))
        .map(idx => ({ idx, card: playerSeenSlots[idx], pts: cardPointValue(playerSeenSlots[idx]) }));
    const unknownIndices = activeIndices.filter(idx => !playerSeenSlots[idx]);
    const ptWord = (n) => `${n} ${Math.abs(n) === 1 ? 'pt' : 'pts'}`;

    const hasServerPeeks = myPlayer.carrots.some(c => c.peeking);
    const top = gameState.discard_pile;
    let hint = '💡 Coach: Watch every discard so you can snap matching ranks for 0 pts!';

    if (snapMode && top) {
        hint = `💡 Coach: ${verb} a carrot matching ${top.value} to remove it (0 pts). Wrong guess adds up to 2 penalty carrots.`;
    } else if (gameState.match_open && top) {
        // Never suggest snapping a Red King (-1 pt -> 0 pt hurts your score!)
        const matchSlot = knownEntries.find(k => k.card.value === top.value && k.pts > 0);
        if (matchSlot) {
            hint = `💡 Coach: You saw a ${top.value} in #${matchSlot.idx + 1} (${ptWord(matchSlot.pts)}) — ${verb} Snap Match${key('S')} to shed it!`;
            box.style.display = 'block';
            box.textContent = hint;
            return;
        }
    }

    if (!snapMode && hasServerPeeks && isMyTurn && phase === 'draw') {
        hint = `💡 Coach: Memorize your peeked bottom 2 cards — they flip face-down as soon as you draw!`;
    } else if (!snapMode && isMyTurn) {
        if (phase === 'draw') {
            const topPts = top ? cardPointValue(top) : 99;
            const highestKnown = [...knownEntries].sort((a, b) => b.pts - a.pts)[0];
            const worthPickup = top && topPts <= 3 && (unknownIndices.length > 0 || (highestKnown && highestKnown.pts > topPts));
            if (worthPickup) {
                hint = `💡 Coach: Top discard ${top.value}${getSuitSymbol(top.suit)} is only ${ptWord(topPts)} — strong pickup${key('F')}!`;
            } else {
                hint = `💡 Coach: Draw from the Deck${key('D')} to hunt low cards or a 7/8/9 power.`;
            }
        } else if (phase === 'action' && myPlayer.hand?.length) {
            const held = myPlayer.hand[0];
            const pts = cardPointValue(held);
            const fromDiscard = gameState.drawn_source === 'discard';
            const highestKnown = [...knownEntries].sort((a, b) => b.pts - a.pts)[0];
            if (isRedKing(held)) {
                hint = `💡 Coach: ★ Red King (${held.value}${getSuitSymbol(held.suit)}) is worth -1 pt! Replace a high or unknown carrot.`;
            } else if (fromDiscard) {
                if (highestKnown && highestKnown.pts > pts) {
                    hint = `💡 Coach: You took ${held.value} (${ptWord(pts)}) from Discard — replace #${highestKnown.idx + 1} (${ptWord(highestKnown.pts)}).`;
                } else if (unknownIndices.length) {
                    hint = `💡 Coach: You took ${held.value} (${ptWord(pts)}) from Discard — replace an unknown slot like #${unknownIndices[0] + 1}.`;
                } else {
                    hint = `💡 Coach: You must replace one of your carrots with ${held.value} (${ptWord(pts)}).`;
                }
            } else if (['7', '8', '9'].includes(held.value)) {
                hint = `💡 Coach: Discard ${held.value}${key('X')} to trigger Power ${held.value}!`;
            } else if (highestKnown && highestKnown.pts > pts) {
                hint = `💡 Coach: Replace high slot #${highestKnown.idx + 1} (${ptWord(highestKnown.pts)}) with ${held.value} (${ptWord(pts)}).`;
            } else if (pts <= 4 && unknownIndices.length) {
                hint = `💡 Coach: ${held.value} (${ptWord(pts)}) is solid — replace an unknown slot like #${unknownIndices[0] + 1}.`;
            } else {
                hint = `💡 Coach: ${held.value} (${ptWord(pts)}) is steep — discard it${key('X')}.`;
            }
        } else if (phase === 'power') {
            if (gameState.pending_power === '7') {
                hint = unknownIndices.length
                    ? `💡 Coach: Power 7 — peek an unknown carrot such as #${unknownIndices[0] + 1}.`
                    : '💡 Coach: Power 7 — verify any carrot or Skip Power.';
            } else if (gameState.pending_power === '8') {
                hint = '💡 Coach: Power 8 — peek a carrot on the opponent with the fewest cards.';
            } else if (gameState.pending_power === '9') {
                hint = '💡 Coach: Power 9 — blind-swap a high card of yours with an opponent’s low slot.';
            }
        } else if (phase === 'end_turn') {
            const knownSum = knownEntries.reduce((acc, k) => acc + k.pts, 0);
            if (unknownIndices.length === 0 && knownSum <= 6) {
                hint = `💡 Coach: Your total is only ${ptWord(knownSum)} — great time to call Cooked${key('C')}!`;
            } else {
                hint = `💡 Coach: Finish with End Turn${key('E')} and keep trimming high/unknown cards next turn.`;
            }
        }
    }

    box.style.display = 'block';
    box.textContent = hint;
}

async function sendReaction(emoji) {
    if (!roomCode || !playerId) return;
    try {
        await apiCall('/react/', 'POST', { player_id: playerId, emoji });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function launchConfetti() {
    if (typeof document === 'undefined' || !document.body || isReducedMotion()) return;
    const layer = document.getElementById('confetti-layer');
    if (!layer) return;
    layer.innerHTML = '';
    const colors = ['#f5b942', '#ff8a3d', '#66bb6a', '#42a5f5', '#ab47bc', '#ffee58'];
    for (let i = 0; i < 42; i++) {
        const piece = document.createElement('span');
        piece.className = 'confetti-piece';
        piece.style.left = `${Math.random() * 100}%`;
        piece.style.background = colors[i % colors.length];
        piece.style.setProperty('--fall-dur', `${1.6 + Math.random() * 1.1}s`);
        piece.style.setProperty('--drift-x', `${Math.round((Math.random() - 0.5) * 140)}px`);
        piece.style.animationDelay = `${Math.random() * 0.35}s`;
        piece.addEventListener('animationend', () => piece.remove());
        layer.appendChild(piece);
    }
}

function updatePhaseBanner(isMyTurn, phase, currentPlayer, myPlayer, isSpectator = false) {
    const banner = document.getElementById('phase-banner');
    const verb = isCoarsePointer() ? 'Tap' : 'Click';
    if (isSpectator) {
        banner.className = 'phase-banner';
        banner.textContent = `Watching ${currentPlayer?.name || 'player'}'s turn...`;
        return;
    }
    if (snapMode) {
        banner.className = 'phase-banner snap-active';
        banner.textContent = `⚡ Snap Match — ${verb} one of YOUR carrots matching ${gameState.discard_pile?.value || 'discard'} (or Cancel Snap).`;
        return;
    }

    if (isMyTurn) {
        if (phase === 'power') {
            banner.className = 'phase-banner power-active';
            const power = gameState.pending_power;
            if (power === '7') {
                banner.textContent = (myPlayer?.active_carrot_count || 0) === 0
                    ? `Power 7: No carrots left to peek — ${verb} Skip Power.`
                    : `👁️ Power 7 — ${verb} one of YOUR carrots to privately peek at it.`;
            } else if (power === '8') {
                const hasOpp = gameState.players.some(p => p.id !== playerId && p.active_carrot_count > 0);
                banner.textContent = hasOpp
                    ? `👁️ Power 8 — ${verb} any OPPONENT'S carrot above to privately inspect it.`
                    : `Power 8: No opponent carrots left — ${verb} Skip Power.`;
            } else if (power === '9') {
                const total = gameState.players.reduce((sum, p) => sum + (p.active_carrot_count || 0), 0);
                if (total < 2) {
                    banner.textContent = `Power 9: Fewer than 2 carrots on the table — ${verb} Skip Power.`;
                } else if (swapSelections.length === 1) {
                    const s = swapSelections[0];
                    banner.textContent = `🔄 Power 9 — Picked ${s.playerName} #${s.carrotIndex + 1}. ${verb} a second carrot to swap!`;
                } else {
                    banner.textContent = `🔄 Power 9 — ${verb} any two carrots on the table to blind-swap them!`;
                }
            }
            return;
        }

        banner.className = 'phase-banner my-action';
        if (phase === 'draw') {
            const hasServerPeeks = myPlayer?.carrots?.some(c => c.peeking);
            banner.textContent = hasServerPeeks
                ? 'Step 1: Memorize your bottom 2 peeked cards, then draw from Deck or Discard (they flip when you draw).'
                : 'Step 1: Draw from the Deck or take the top Discard card.';
        } else if (phase === 'action') {
            banner.textContent = gameState.drawn_source === 'discard'
                ? `Step 2: Took from Discard — ${verb} one of your carrots to replace it.`
                : `Step 2: ${verb} one of your carrots to replace it, or discard your drawn card.`;
        } else if (phase === 'end_turn') {
            banner.textContent = `End of turn: ${verb} End Turn, or call "Carrots are Cooked!" for a final turn.`;
        }
    } else {
        banner.className = 'phase-banner';
        if (gameState.match_open && gameState.discard_pile) {
            banner.textContent = `Waiting for ${currentPlayer?.name || 'player'} — Snap Match is open on ${gameState.discard_pile.value}!`;
        } else {
            banner.textContent = `Waiting for ${currentPlayer?.name || 'player'}...`;
        }
    }
}

function updateOpponents(myPlayer, isMyTurn, phase, highlights) {
    const opponentsArea = document.getElementById('opponents-area');
    const opponents = gameState.players.filter(p => p.id !== playerId && !p.is_spectator);
    const spectators = gameState.players.filter(p => p.is_spectator);
    opponentsArea.classList.toggle('compact-opponents', opponents.length >= 5);

    const canTargetOpp = !snapMode && isMyTurn && phase === 'power' && (gameState.pending_power === '8' || gameState.pending_power === '9');
    const oppPillLabel = gameState.pending_power === '8' ? 'PEEK?' : 'SWAP?';

    const oppHtml = opponents.map(p => {
        const isTheirTurn = gameState.current_player_id === p.id;
        const gridClass = p.carrots.length > 4 ? 'carrots-grid wide' : 'carrots-grid';
        const winsBadge = p.wins > 0 ? `<span class="badge"><span aria-hidden="true">🏆</span> ${p.wins}</span>` : '';
        const cookedIcon = p.has_claimed_cooked ? ' <span aria-hidden="true">🔥</span>' : '';
        const safeName = escapeHtml(p.name);
        const takeoverBtn = (isHost && !p.is_ai && !myPlayer?.is_spectator)
            ? `<button type="button" class="takeover-btn" onclick="takeoverBot(${p.id})" title="Hand ${safeName}'s seat to AI bot" aria-label="Hand ${safeName}'s seat to AI bot">🤖</button>`
            : '';

        return `
            <div class="opponent ${isTheirTurn ? 'active-turn' : ''}" data-player-id="${p.id}">
                <div class="opponent-header">
                    <span class="opponent-name"><span class="seat-dot seat-color-${p.position % 8}" aria-hidden="true"></span>${p.is_ai ? '<span aria-hidden="true">🤖</span> ' : ''}${safeName}${cookedIcon}</span>
                    <div style="display:flex;align-items:center;gap:4px;">
                        ${winsBadge}
                        ${takeoverBtn}
                    </div>
                </div>
                <div class="${gridClass}">
                    ${p.carrots.map((c, i) => {
                        const hl = highlights.has(`${p.id}:${i}`) ? 'recent-highlight' : '';
                        if (c.empty) {
                            return `<div class="card empty-slot ${hl}" data-player-id="${p.id}" data-carrot-index="${i}" aria-label="${safeName} carrot #${i + 1}, cleared">—</div>`;
                        }

                        const isTempPeek = localTempPeek && localTempPeek.playerId === p.id && localTempPeek.carrotIndex === i && localTempPeek.card;
                        const isSwapPicked = swapSelections.some(s => s.playerId === p.id && s.carrotIndex === i);
                        const classes = [];
                        if (hl) classes.push(hl);
                        if (canTargetOpp) classes.push('selectable-power interactive');
                        if (isSwapPicked) classes.push('swap-selected');
                        const targetPill = (canTargetOpp && !isSwapPicked && !isTempPeek)
                            ? `<span class="target-pill power-pill" aria-hidden="true">${oppPillLabel}</span>`
                            : '';

                        const shownCard = isTempPeek ? localTempPeek.card : c.card;
                        const stateDesc = shownCard
                            ? `${isTempPeek ? 'peeking ' : ''}${cardSpokenName(shownCard)}`
                            : (isSwapPicked ? 'selected for swap' : 'face down');
                        const a11y = canTargetOpp
                            ? `role="button" tabindex="0" aria-label="${safeName} carrot #${i + 1}, ${stateDesc}, ${oppPillLabel}"`
                            : `aria-label="${safeName} carrot #${i + 1}, ${stateDesc}"`;

                        if (isTempPeek) {
                            return `
                                <div class="card face-up ${cardVisualClasses(localTempPeek.card)} card-flip-in ${classes.join(' ')}"
                                     data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                     onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                    <span class="peek-badge" aria-hidden="true">${escapeHtml(localTempPeek.label)}</span>
                                    ${renderCardInner(localTempPeek.card)}
                                    <span class="slot-badge" aria-hidden="true">#${i + 1}</span>
                                </div>
                            `;
                        }

                        if (c.card) {
                            return `
                                <div class="card face-up ${cardVisualClasses(c.card)} ${classes.join(' ')}"
                                     data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                     onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                    ${targetPill}
                                    ${renderCardInner(c.card)}
                                </div>
                            `;
                        }

                        return `
                            <div class="card card-back ${classes.join(' ')}"
                                 data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                 onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                ${targetPill}
                                ${isSwapPicked ? '<span class="swap-badge" aria-hidden="true">SWAP 1</span>' : ''}
                                <span class="slot-badge" aria-hidden="true">#${i + 1}</span>
                            </div>
                        `;
                    }).join('')}
                </div>
                <div class="opponent-meta">
                    <span>Cards: ${p.active_carrot_count}</span>
                    <span>${p.hand_count > 0 ? 'Holding' : (isTheirTurn ? (p.is_ai ? getAiStatusText(phase, gameState.pending_power) : 'Thinking...') : '')}</span>
                </div>
            </div>
        `;
    }).join('');

    const specHtml = spectators.length
        ? `<div class="opponent" style="min-width:130px;display:flex;flex-direction:column;justify-content:center;gap:5px;">
                <div class="opponent-name"><span aria-hidden="true">👀</span> Spectators</div>
                ${spectators.map(s => `
                    <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.78rem;color:var(--text-muted);gap:6px;">
                        <span>${escapeHtml(s.name)}${s.id === playerId ? ' (you)' : ''}</span>
                        ${isHost && s.id !== playerId ? `<button type="button" class="remove-bot-btn" onclick="kickPlayer(${s.id})" title="Remove spectator ${escapeHtml(s.name)}" aria-label="Remove spectator ${escapeHtml(s.name)}">✕</button>` : ''}
                    </div>
                `).join('')}
           </div>`
        : '';

    opponentsArea.innerHTML = oppHtml + specHtml;
}

function updateMyCarrots(myPlayer, isMyTurn, phase, highlights) {
    if (!myPlayer) return;

    const grid = document.getElementById('my-carrots');
    const count = myPlayer.carrots.length;
    if (count > 8) {
        grid.className = 'carrots-grid cols-5';
    } else if (count > 6) {
        grid.className = 'carrots-grid cols-4';
    } else if (count > 4) {
        grid.className = 'carrots-grid cols-3';
    } else {
        grid.className = 'carrots-grid';
    }

    const canReplace = !snapMode && isMyTurn && phase === 'action' && (myPlayer.hand?.length || 0) > 0;
    const canPowerOwn = !snapMode && isMyTurn && phase === 'power' && (gameState.pending_power === '7' || gameState.pending_power === '9');
    const canMatch = snapMode && gameState.match_open;
    const isInteractive = canReplace || canPowerOwn || canMatch;

    const hasServerPeeks = myPlayer.carrots.some(c => c.peeking);
    const hasTempPeek = localTempPeek !== null;
    const ackBtn = document.getElementById('ack-peek-btn');
    if (ackBtn) {
        if (hasServerPeeks) {
            ackBtn.innerHTML = 'Hide Bottom 2 <kbd class="kbd-hint">H</kbd>';
            ackBtn.style.display = 'inline-flex';
        } else if (hasTempPeek) {
            ackBtn.innerHTML = 'Hide Peek <kbd class="kbd-hint">H</kbd>';
            ackBtn.style.display = 'inline-flex';
        } else {
            ackBtn.style.display = 'none';
        }
    }

    const scoreHint = document.getElementById('my-score-hint');
    if (scoreHint) {
        scoreHint.textContent = `(${myPlayer.active_carrot_count} left${myPlayer.wins > 0 ? ` · 🏆 ${myPlayer.wins}` : ''})`;
    }

    const myPillHtml = canMatch
        ? '<span class="target-pill snap-pill" aria-hidden="true">SNAP</span>'
        : (canReplace
            ? '<span class="target-pill replace-pill" aria-hidden="true">REPLACE</span>'
            : (canPowerOwn
                ? `<span class="target-pill power-pill" aria-hidden="true">${gameState.pending_power === '7' ? 'PEEK?' : 'SWAP?'}</span>`
                : ''));

    grid.innerHTML = myPlayer.carrots.map((c, i) => {
        const hl = highlights.has(`${myPlayer.id}:${i}`) ? 'recent-highlight' : '';
        if (c.empty) {
            return `<div class="card empty-slot ${hl}" data-player-id="${myPlayer.id}" data-carrot-index="${i}" aria-label="Your carrot #${i + 1}, cleared">Cleared<span class="slot-badge muted" aria-hidden="true">#${i + 1}</span></div>`;
        }

        const isTempPeek = localTempPeek && localTempPeek.playerId === myPlayer.id && localTempPeek.carrotIndex === i && localTempPeek.card;
        const isSwapPicked = swapSelections.some(s => s.playerId === myPlayer.id && s.carrotIndex === i);
        const classes = [];
        if (hl) classes.push(hl);
        if (canMatch) classes.push('selectable-match interactive');
        else if (canPowerOwn) classes.push('selectable-power interactive');
        else if (canReplace) classes.push('selectable-replace interactive');
        if (isSwapPicked) classes.push('swap-selected');

        const displayCard = isTempPeek ? localTempPeek.card : c.card;
        const stateAction = canMatch ? ', tap to snap' : (canReplace ? ', tap to replace' : (canPowerOwn ? (gameState.pending_power === '7' ? ', tap to peek' : ', tap to swap') : ''));
        const cardDesc = displayCard
            ? `peeking ${cardSpokenName(displayCard)}`
            : (isSwapPicked ? 'selected for swap' : 'face down');
        const a11y = isInteractive
            ? `role="button" tabindex="0" aria-label="Your carrot #${i + 1}, ${cardDesc}${stateAction}"`
            : `aria-label="Your carrot #${i + 1}, ${cardDesc}"`;

        const pillHere = (!isSwapPicked && !isTempPeek && !c.peeking) ? myPillHtml : '';

        if (displayCard) {
            const animClass = isTempPeek ? (localTempPeek.isMiss ? 'card-flip-in card-shake' : 'card-flip-in') : '';
            const badgeHtml = isTempPeek
                ? `<span class="peek-badge ${localTempPeek.isMiss ? 'miss-badge' : ''}" aria-hidden="true">${escapeHtml(localTempPeek.label)}</span>`
                : (c.peeking ? '<span class="peek-badge" aria-hidden="true">PEEK</span>' : '');
            return `
                <div class="card face-up ${cardVisualClasses(displayCard)} ${animClass} ${classes.join(' ')}"
                     data-player-id="${myPlayer.id}"
                     data-carrot-index="${i}" ${a11y}
                     onclick="handleMyCarrotClick(${i})">
                    ${badgeHtml}
                    ${pillHere}
                    ${isSwapPicked ? '<span class="swap-badge" aria-hidden="true">SWAP 1</span>' : ''}
                    ${renderCardInner(displayCard)}
                    <span class="slot-badge" aria-hidden="true">#${i + 1}</span>
                </div>
            `;
        }

        return `
            <div class="card card-back ${classes.join(' ')}"
                 data-player-id="${myPlayer.id}"
                 data-carrot-index="${i}" ${a11y}
                 onclick="handleMyCarrotClick(${i})">
                ${pillHere}
                ${isSwapPicked ? '<span class="swap-badge" aria-hidden="true">SWAP 1</span>' : ''}
                <span class="slot-badge" aria-hidden="true">#${i + 1}</span>
            </div>
        `;
    }).join('');
}

function updateDrawnTray(myPlayer, isMyTurn, phase) {
    const tray = document.getElementById('drawn-tray');
    const hand = myPlayer?.hand || [];

    if (!isMyTurn || phase !== 'action' || hand.length === 0) {
        tray.style.display = 'none';
        tray.innerHTML = '';
        return;
    }

    const card = hand[0];
    const fromDiscard = gameState.drawn_source === 'discard';
    const powerTagMap = { '7': '7 · Peek Own', '8': '8 · Peek Foe', '9': '9 · Blind Swap' };
    const specialTag = isRedKing(card)
        ? '<span class="drawn-tray-power-tag red-king-tag">★ Red King · -1 pt!</span>'
        : (!fromDiscard && powerTagMap[card.value]
            ? `<span class="drawn-tray-power-tag">${powerTagMap[card.value]}</span>`
            : '');
    const titlePrefix = `${fromDiscard ? 'Discard' : 'Deck'}: ${escapeHtml(card.value)}${getSuitSymbol(card.suit)}`;

    tray.style.display = 'flex';
    tray.innerHTML = `
        <div class="card face-up ${cardVisualClasses(card)} selected card-flip-in" aria-label="Drawn card: ${cardSpokenName(card)}">
            ${renderCardInner(card)}
        </div>
        <div class="drawn-tray-info">
            <div class="drawn-tray-title">${titlePrefix}</div>
            ${specialTag}
            <div class="drawn-tray-hint">
                ${fromDiscard
                    ? 'Pick one of your carrots below to replace.'
                    : 'Pick a carrot to swap, or discard this card.'}
            </div>
            ${!fromDiscard ? '<button type="button" onclick="discardCard()" class="btn secondary small">Discard Drawn Card <kbd class="kbd-hint">X</kbd></button>' : ''}
        </div>
    `;
}

function updateActionButtons(myPlayer, isMyTurn, phase, isSpectator = false) {
    const container = document.getElementById('action-buttons');
    if (isSpectator) {
        container.innerHTML = '';
        return;
    }
    const buttons = [];

    // NOTE: Single "Discard Drawn Card" button lives inside #drawn-tray (no duplicate!)
    if (isMyTurn && phase === 'power' && gameState.pending_power) {
        if (gameState.pending_power === '9' && swapSelections.length > 0) {
            buttons.push(`<button type="button" id="btn-clear-swap" onclick="resetSwapSelection()" class="btn secondary small">Clear Selection</button>`);
        }
        buttons.push(`<button type="button" id="btn-skip-power" onclick="skipPower()" class="btn ghost small">Skip Power ${escapeHtml(gameState.pending_power)} <kbd class="kbd-hint">X</kbd></button>`);
    }

    if (isMyTurn && phase === 'end_turn') {
        buttons.push(`<button type="button" id="btn-end-turn" onclick="endTurn()" class="btn primary">End Turn <kbd class="kbd-hint">E</kbd></button>`);
        if (!gameState.cooked_by_id) {
            buttons.push(`<button type="button" id="btn-claim-cooked" onclick="claimCooked()" class="btn warning"><span aria-hidden="true">🔥</span> Carrots are Cooked! <kbd class="kbd-hint">C</kbd></button>`);
        }
    }

    if (gameState.match_open && gameState.discard_pile && (myPlayer?.active_carrot_count || 0) > 0) {
        buttons.push(`
            <button type="button" id="btn-snap-match" aria-pressed="${snapMode}" onclick="toggleSnapMode()" class="btn snap-btn ${snapMode ? 'active-snap' : ''}">
                ${snapMode ? 'Cancel Snap' : `<span aria-hidden="true">⚡</span> Snap Match (${escapeHtml(gameState.discard_pile.value)}) <kbd class="kbd-hint">S</kbd>`}
            </button>
        `);
    }

    container.innerHTML = buttons.join('');
}

function toggleMobileFeed() {
    mobileFeedExpanded = !mobileFeedExpanded;
    const panel = document.getElementById('activity-panel');
    const btn = document.getElementById('feed-toggle-btn');
    if (panel) {
        panel.classList.toggle('collapsed-mobile', !mobileFeedExpanded);
    }
    if (btn) {
        btn.textContent = mobileFeedExpanded ? 'Hide' : 'Show';
        btn.setAttribute('aria-expanded', String(mobileFeedExpanded));
    }
}

function updateActionLog() {
    const list = document.getElementById('action-log');
    if (!list) return;
    const entries = gameState?.action_log || [];
    const reversed = [...entries].reverse();
    list.innerHTML = reversed.map(e => {
        const isNew = e.id > lastSeenLogId;
        return `<li class="${isNew ? 'feed-slide-in' : ''}">${escapeHtml(e.message)}</li>`;
    }).join('');

    const preview = document.getElementById('feed-latest-preview');
    if (preview) {
        preview.textContent = entries.length ? entries[entries.length - 1].message : 'Waiting for action...';
    }

    if (entries.length) {
        const latest = entries[entries.length - 1];
        if (latest.id > lastSeenLogId) {
            lastSeenLogId = latest.id;
        }
    }
}

// ---------------------------------------------------------------------------
// Fixed Card-Flight Animations (uniform scale, reduced-motion safe, speed-scaled)
// ---------------------------------------------------------------------------
function animateCardFlight(fromRect, toRect, innerHtml, extraClasses, durationMs = null) {
    if (isReducedMotion()) return;
    if (!fromRect || !toRect || !fromRect.width || !toRect.width) return;
    if (typeof document.createElement !== 'function' || !document.body) return;

    const effectiveDur = durationMs !== null ? durationMs : (BOT_SPEEDS[botSpeed]?.flight || 320);
    // Clamp card width to realistic card proportions so flyers never stretch into banners
    const flyW = Math.min(86, Math.max(40, fromRect.width));
    const flyH = Math.min(120, Math.max(56, fromRect.height));
    const startX = fromRect.left + (fromRect.width - flyW) / 2;
    const startY = fromRect.top + (fromRect.height - flyH) / 2;
    const endX = toRect.left + (toRect.width - flyW) / 2;
    const endY = toRect.top + (toRect.height - flyH) / 2;
    const uniformScale = Math.max(0.45, Math.min(1.25, Math.min(toRect.width / flyW, toRect.height / flyH)));

    const flyer = document.createElement('div');
    flyer.className = `card flying-card ${extraClasses}`;
    flyer.style.setProperty('--flight-dur', `${effectiveDur}ms`);
    flyer.style.left = `${startX}px`;
    flyer.style.top = `${startY}px`;
    flyer.style.width = `${flyW}px`;
    flyer.style.height = `${flyH}px`;
    flyer.style.transform = 'translate3d(0, 0, 0) scale(1)';
    flyer.innerHTML = innerHtml || '';
    document.body.appendChild(flyer);

    const dx = endX - startX;
    const dy = endY - startY;
    const startFlight = () => {
        flyer.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${uniformScale})`;
    };
    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => window.requestAnimationFrame(startFlight));
    } else {
        setTimeout(startFlight, 16);
    }

    setTimeout(() => flyer.remove(), effectiveDur + 60);
}

function pulseElement(el, className, durationMs = 360) {
    if (!el || !el.classList || isReducedMotion()) return;
    el.classList.remove(className);
    if (el.offsetWidth !== undefined) void el.offsetWidth;
    el.classList.add(className);
    setTimeout(() => el.classList.remove(className), durationMs);
}

function runNewLogAnimations(preRects) {
    const entries = gameState?.action_log || [];
    const newEntries = entries.filter(e => e.id > lastAnimatedLogId);
    if (!newEntries.length) return;
    lastAnimatedLogId = entries[entries.length - 1].id;
    if (isReducedMotion()) return;

    const postRects = captureBoardRects();
    const deckRect = preRects.deck || postRects.deck;
    const discardPre = preRects.discard || postRects.discard;
    const discardPost = postRects.discard || preRects.discard;
    const discardEl = document.getElementById('discard-pile');

    newEntries.forEach((entry, idx) => {
        setTimeout(() => {
            const hl = entry.highlights && entry.highlights[0];
            const actorCardRect = entry.actor_id === playerId
                ? (postRects.drawn || preRects.drawn)
                : (postRects.opponents[entry.actor_id] || preRects.opponents[entry.actor_id]);

            if (entry.type === 'start') {
                const cards = document.querySelectorAll('#my-carrots .card');
                const clearMs = 380 + cards.length * 60;
                cards.forEach((el, i) => {
                    el.style.setProperty('--deal-order', i);
                    pulseElement(el, 'card-deal-in', clearMs);
                });
                pulseElement(discardEl, 'card-land', 320);
            } else if (entry.type === 'draw') {
                const targetRect = entry.actor_id === playerId ? postRects.drawn : actorCardRect;
                animateCardFlight(deckRect, targetRect, '', 'card-back');
            } else if (entry.type === 'draw_discard' && entry.card) {
                const targetRect = entry.actor_id === playerId ? postRects.drawn : actorCardRect;
                animateCardFlight(discardPre, targetRect, renderCardInner(entry.card), `face-up ${cardVisualClasses(entry.card)}`);
            } else if (entry.type === 'discard' && entry.card) {
                const fromRect = entry.actor_id === playerId ? (preRects.drawn || deckRect) : actorCardRect;
                animateCardFlight(fromRect, discardPost, renderCardInner(entry.card), `face-up ${cardVisualClasses(entry.card)}`);
                pulseElement(discardEl, 'card-land', 300);
            } else if (entry.type === 'replace' && entry.card && hl) {
                const slotKey = `${hl.player_id}:${hl.carrot_index}`;
                const slotRect = preRects.slots[slotKey] || postRects.slots[slotKey];
                const trayFrom = entry.actor_id === playerId ? preRects.drawn : actorCardRect;
                if (trayFrom && slotRect) {
                    animateCardFlight(trayFrom, slotRect, '', 'card-back');
                }
                animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${cardVisualClasses(entry.card)}`);
                pulseElement(discardEl, 'card-land', 300);
            } else if (entry.type === 'power_9' && entry.highlights && entry.highlights.length >= 2) {
                const k1 = `${entry.highlights[0].player_id}:${entry.highlights[0].carrot_index}`;
                const k2 = `${entry.highlights[1].player_id}:${entry.highlights[1].carrot_index}`;
                const r1 = preRects.slots[k1] || postRects.slots[k1];
                const r2 = preRects.slots[k2] || postRects.slots[k2];
                animateCardFlight(r1, r2, '', 'card-back');
                animateCardFlight(r2, r1, '', 'card-back');
            } else if (entry.type === 'match_hit' && entry.card && hl) {
                const slotKey = `${hl.player_id}:${hl.carrot_index}`;
                const slotRect = preRects.slots[slotKey] || postRects.slots[slotKey];
                animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${cardVisualClasses(entry.card)}`);
                pulseElement(discardEl, 'card-land', 300);
            } else if (entry.type === 'match_miss' && hl) {
                const slotKey = `${hl.player_id}:${hl.carrot_index}`;
                const slotRect = preRects.slots[slotKey] || postRects.slots[slotKey];
                const slotEl = document.querySelector(`.card[data-player-id="${hl.player_id}"][data-carrot-index="${hl.carrot_index}"]`);
                const keptFaceDown = Boolean(entry.kept_face_down);
                const penCount = typeof entry.penalties_added === 'number' ? entry.penalties_added : (keptFaceDown ? 0 : 2);
                if (!keptFaceDown && entry.card && slotRect) {
                    animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${cardVisualClasses(entry.card)}`);
                    pulseElement(discardEl, 'card-land', 300);
                }
                pulseElement(slotEl, 'card-shake', 460);
                const toRect1 = postRects.slots[slotKey] || postRects.opponents[hl.player_id] || slotEl?.getBoundingClientRect?.();
                const allPostKeys = Object.keys(postRects.slots).filter(k => k.startsWith(`${hl.player_id}:`));
                const lastSlotKey = allPostKeys.sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1])).pop();
                const toRect2 = (lastSlotKey && lastSlotKey !== slotKey) ? postRects.slots[lastSlotKey] : toRect1;
                if (keptFaceDown) {
                    if (penCount >= 1 && (toRect2 || toRect1)) {
                        animateCardFlight(deckRect, toRect2 || toRect1, '', 'card-back');
                    }
                } else {
                    if (penCount >= 1 && toRect1) {
                        animateCardFlight(deckRect, toRect1, '', 'card-back');
                    }
                    if (penCount >= 2 && toRect2) {
                        animateCardFlight(deckRect, toRect2, '', 'card-back');
                    }
                }
            }
        }, idx * 180);
    });
}

// ---------------------------------------------------------------------------
// Gameplay Actions (guarded by actionInFlight)
// ---------------------------------------------------------------------------
async function acknowledgePeek() {
    const myPlayer = gameState?.players?.find(p => p.id === playerId);
    const hasServerPeeks = myPlayer?.carrots?.some(c => c.peeking);
    if (!hasServerPeeks) {
        clearTempPeek(true);
        return;
    }
    await withActionLock(async () => {
        try {
            clearTempPeek(false);
            await apiCall('/acknowledge-peek/', 'POST', { player_id: playerId });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function drawFromDeck() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    await withActionLock(async () => {
        clearTempPeek(false);
        try {
            const res = await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'deck' });
            if (res?.card && isRedKing(res.card)) {
                SoundFX.redKing();
                showToast('★ Red King (-1 pt)! Swap it in to lower your score.', 'success');
            }
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function drawFromDiscard() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    if (!gameState.discard_pile) return;
    await withActionLock(async () => {
        clearTempPeek(false);
        try {
            const res = await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'discard' });
            if (res?.card && isRedKing(res.card)) {
                SoundFX.redKing();
            }
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function discardCard() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'action') {
        return;
    }
    await withActionLock(async () => {
        try {
            await apiCall('/discard-card/', 'POST', { player_id: playerId, hand_card_index: 0 });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

function toggleSnapMode() {
    const now = Date.now();
    if (now - lastToggleSnapMs < 180) return;
    lastToggleSnapMs = now;
    if (!gameState?.match_open) return;
    const myPlayer = gameState.players.find(p => p.id === playerId);
    if (!myPlayer || myPlayer.is_spectator || (myPlayer.active_carrot_count || 0) <= 0) return;
    snapMode = !snapMode;
    lastBoardRenderKey = '';
    updateUI();
}

function handleBoardSwapClick(targetPlayerId, carrotIndex) {
    const targetPlayer = gameState?.players?.find(pl => pl.id === targetPlayerId);
    if (!targetPlayer || targetPlayer.carrots?.[carrotIndex]?.empty) return;

    const existingIdx = swapSelections.findIndex(
        s => s.playerId === targetPlayerId && s.carrotIndex === carrotIndex
    );
    if (existingIdx !== -1) {
        swapSelections.splice(existingIdx, 1);
        lastBoardRenderKey = '';
        updateUI();
        return;
    }

    swapSelections.push({
        playerId: targetPlayerId,
        playerName: targetPlayer.name || `Player ${targetPlayerId}`,
        carrotIndex,
    });

    if (swapSelections.length === 1) {
        lastBoardRenderKey = '';
        updateUI();
    } else if (swapSelections.length >= 2) {
        executePowerNine();
    }
}

async function handleMyCarrotClick(carrotIndex) {
    if (!gameState) return;
    const myPlayer = gameState.players.find(p => p.id === playerId);
    if (!myPlayer || myPlayer.carrots?.[carrotIndex]?.empty) return;

    if (snapMode && gameState.match_open) {
        await executeMatch(carrotIndex);
        return;
    }

    if (gameState.current_player_id !== playerId) return;

    if (gameState.turn_phase === 'action') {
        const placedCard = myPlayer?.hand?.[0] || null;
        await withActionLock(async () => {
            try {
                await apiCall('/replace-carrot/', 'POST', {
                    player_id: playerId,
                    hand_card_index: 0,
                    carrot_index: carrotIndex,
                });
                if (placedCard) {
                    playerSeenSlots[carrotIndex] = placedCard;
                    saveSeenSlots();
                }
                await refreshGameState(true);
            } catch (error) {
                showToast(error.message, 'error');
            }
        });
        return;
    }

    if (gameState.turn_phase === 'power') {
        if (gameState.pending_power === '7') {
            await usePowerSeven(carrotIndex);
        } else if (gameState.pending_power === '9') {
            handleBoardSwapClick(playerId, carrotIndex);
        }
    }
}

async function handleOpponentCarrotClick(targetPlayerId, carrotIndex) {
    if (!gameState || snapMode) return;
    const targetPlayer = gameState.players.find(p => p.id === targetPlayerId);
    if (!targetPlayer || targetPlayer.carrots?.[carrotIndex]?.empty) return;
    if (gameState.current_player_id !== playerId || gameState.turn_phase !== 'power') return;

    if (gameState.pending_power === '8') {
        await usePowerEight(targetPlayerId, carrotIndex);
    } else if (gameState.pending_power === '9') {
        handleBoardSwapClick(targetPlayerId, carrotIndex);
    }
}

async function executeMatch(carrotIndex) {
    await withActionLock(async () => {
        try {
            const result = await apiCall('/try-match/', 'POST', {
                player_id: playerId,
                carrot_index: carrotIndex,
            });
            const cardText = result.revealed_card
                ? `${result.revealed_card.value}${getSuitSymbol(result.revealed_card.suit)}`
                : 'card';
            if (result.matched) {
                stopAiTimer();
                const stats = loadCareerStats();
                stats.snapHits += 1;
                saveCareerStats(stats);
                delete playerSeenSlots[carrotIndex];
                saveSeenSlots();
                showToast(`⚡ Matched ${cardText}! Shed #${carrotIndex + 1} — keep snapping if you have another!`, 'success');
                await refreshGameState(true);
                const me = gameState?.players?.find(p => p.id === playerId);
                if (gameState?.match_open && (me?.active_carrot_count || 0) > 0) {
                    snapMode = true;
                    lastBoardRenderKey = '';
                    updateUI();
                } else {
                    snapMode = false;
                }
            } else {
                snapMode = false;
                const stats = loadCareerStats();
                stats.snapMisses += 1;
                saveCareerStats(stats);
                delete playerSeenSlots[carrotIndex];
                saveSeenSlots();
                if (result.revealed_card) {
                    setTempPeek(playerId, carrotIndex, result.revealed_card, 'MISS', true, 1600);
                }
                let penText;
                if (result.kept_face_down) {
                    penText = result.penalties_added > 0
                        ? `Kept face-down + ${result.penalties_added} penalty carrot(s).`
                        : 'Deck empty — card returned face-down.';
                } else {
                    penText = result.penalties_added > 0
                        ? `Discarded + ${result.penalties_added} penalty carrot(s).`
                        : 'Deck empty — card returned face-down.';
                }
                showToast(`❌ Flipped ${cardText} — didn't match! ${penText} Snapping closed.`, 'error');
                await refreshGameState(true);
            }
        } catch (error) {
            snapMode = false;
            showToast(error.message, 'error');
            await refreshGameState(true);
        }
    });
}

async function usePowerSeven(carrotIndex) {
    await withActionLock(async () => {
        try {
            const result = await apiCall('/use-power/', 'POST', {
                player_id: playerId,
                power: '7',
                target_carrot_index: carrotIndex,
            });
            if (result.carrot) {
                playerSeenSlots[carrotIndex] = result.carrot;
                saveSeenSlots();
                setTempPeek(playerId, carrotIndex, result.carrot, 'PEEK', false, 6500);
                if (isRedKing(result.carrot)) SoundFX.redKing();
                showToast(`👁️ Your #${carrotIndex + 1} is ${result.carrot.value}${getSuitSymbol(result.carrot.suit)} (${cardPointValue(result.carrot)} pts)`, 'info');
            }
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function usePowerEight(targetPlayerId, carrotIndex) {
    await withActionLock(async () => {
        try {
            const target = gameState?.players?.find(p => p.id === targetPlayerId);
            const result = await apiCall('/use-power/', 'POST', {
                player_id: playerId,
                power: '8',
                target_player_id: targetPlayerId,
                target_carrot_index: carrotIndex,
            });
            if (result.carrot) {
                setTempPeek(targetPlayerId, carrotIndex, result.carrot, 'PEEK', false, 6500);
                showToast(`👁️ ${target?.name || 'Opponent'}'s #${carrotIndex + 1} is ${result.carrot.value}${getSuitSymbol(result.carrot.suit)} (${cardPointValue(result.carrot)} pts)`, 'info');
            }
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

function resetSwapSelection() {
    swapSelections = [];
    lastBoardRenderKey = '';
    updateUI();
}

async function executePowerNine() {
    const first = swapSelections[0];
    const second = swapSelections[1];
    swapSelections = [];
    lastBoardRenderKey = '';

    await withActionLock(async () => {
        try {
            await apiCall('/use-power/', 'POST', {
                player_id: playerId,
                power: '9',
                carrot1_player_id: first.playerId,
                carrot1_index: first.carrotIndex,
                carrot2_player_id: second.playerId,
                carrot2_index: second.carrotIndex,
            });
            showToast(`Swapped ${first.playerName} #${first.carrotIndex + 1} ↔ ${second.playerName} #${second.carrotIndex + 1}`, 'success');
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
            await refreshGameState(true);
        }
    });
}

async function skipPower() {
    swapSelections = [];
    lastBoardRenderKey = '';
    await withActionLock(async () => {
        try {
            await apiCall('/skip-power/', 'POST', { player_id: playerId });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function endTurn() {
    clearTempPeek(false);
    await withActionLock(async () => {
        try {
            await apiCall('/end-turn/', 'POST', { player_id: playerId });
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

async function claimCooked() {
    clearTempPeek(false);
    await withActionLock(async () => {
        try {
            await apiCall('/claim-cooked/', 'POST', { player_id: playerId });
            const stats = loadCareerStats();
            stats.cookedCalls += 1;
            saveCareerStats(stats);
            showToast('🔥 You claimed Cooked! Everyone (including you) gets one final turn.', 'info');
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
}

function shareRoundRecap() {
    if (!lastGameOverScores) return;
    const r = lastGameOverScores;
    const title = r.match_over
        ? `🥕 Carrots Match Complete (Round ${r.round_number || 1})`
        : `🥕 Carrots Round ${r.round_number || 1}`;
    const lines = [title];
    for (const s of r.scores) {
        const crown = r.match_over && s.is_match_winner ? '👑 ' : (s.is_winner ? '🏆 ' : '• ');
        const rks = (s.carrots || []).filter(c => isRedKing(c.card)).length;
        const rkTxt = rks > 0 ? ` ★${rks}RK` : '';
        const totTxt = (r.target_score || 0) > 0 ? ` (Total: ${s.total_score})` : '';
        lines.push(`${crown}${s.name}: ${s.score} pt${Math.abs(s.score) === 1 ? '' : 's'}${totTxt}${rkTxt}`);
    }
    const text = lines.join('\n');
    navigator.clipboard?.writeText(text)
        .then(() => showToast('Round recap copied to clipboard!', 'success'))
        .catch(() => showToast('Could not copy recap.', 'error'));
}

async function showGameOver() {
    const reqEpoch = sessionEpoch;
    const reqRoom = roomCode;
    stopAiTimer();
    stopReactiveAiTimer();
    stopTurnTimer();
    clearTempPeek(false);
    clearSavedSeenSlots();
    try {
        const result = await apiCall(`/scores/${reqRoom}/`);
        if (reqEpoch !== sessionEpoch || !roomCode || roomCode !== reqRoom) return;
        lastGameOverScores = result;
        const winners = result.scores.filter(s => s.is_winner);
        const titleEl = document.getElementById('gameover-title');
        const subEl = document.getElementById('gameover-subtitle');
        const matchBanner = document.getElementById('match-banner');
        const historyEl = document.getElementById('round-history');
        const finalPlaysBox = document.getElementById('gameover-final-plays');
        const finalPlaysList = document.getElementById('gameover-final-plays-list');

        const roundKey = `${roomCode}:${result.round_number || 1}:${result.finished_at || (result.round_history || []).length}`;
        const myEntry = result.scores.find(s => s.player_id === playerId);
        if (myEntry && lastShownGameOverRoundKey !== roundKey) {
            lastShownGameOverRoundKey = roundKey;
            const stats = loadCareerStats();
            if (!stats.recordedRoundKeys.includes(roundKey)) {
                stats.recordedRoundKeys = [...stats.recordedRoundKeys, roundKey].slice(-80);
                stats.roundsPlayed += 1;
                stats.totalScoreSum += myEntry.score;
                if (myEntry.is_winner) {
                    stats.roundsWon += 1;
                    stats.currentStreak += 1;
                    if (stats.currentStreak > stats.bestStreak) {
                        stats.bestStreak = stats.currentStreak;
                    }
                } else {
                    stats.currentStreak = 0;
                }
                if (stats.bestScore === null || myEntry.score < stats.bestScore) {
                    stats.bestScore = myEntry.score;
                }
                const redKings = (myEntry.carrots || []).filter(c => isRedKing(c.card)).length;
                stats.redKings += redKings;
                saveCareerStats(stats);
            }
        }

        // Only celebrate match winners when match_over is true!
        const didWin = result.match_over
            ? Boolean(result.match_winner_ids?.includes(playerId))
            : winners.some(w => w.player_id === playerId);
        if (didWin) {
            SoundFX.win();
            launchConfetti();
        }

        const ptWord = (n) => `${n} point${Math.abs(n) === 1 ? '' : 's'}`;
        titleEl.textContent = result.match_over
            ? `Match Complete after Round ${result.round_number || 1}!`
            : `Round ${result.round_number || 1} Complete!`;
        if (winners.length === 1) {
            const winVerb = (winners[0].player_id === playerId && winners[0].name === 'You')
                ? 'You win'
                : `${winners[0].name} wins`;
            subEl.textContent = `🏆 ${winVerb} the round with ${ptWord(winners[0].score)}!`;
        } else if (winners.length > 1) {
            subEl.textContent = `🏆 Tie between ${winners.map(w => w.name).join(' & ')} (${ptWord(winners[0].score)})!`;
        } else {
            subEl.textContent = '';
        }

        if (matchBanner) {
            if ((result.target_score || 0) > 0) {
                if (result.match_over && result.match_winner_ids?.length) {
                    const mWinners = result.scores.filter(s => result.match_winner_ids.includes(s.player_id));
                    matchBanner.textContent = `👑 MATCH CHAMPION: ${mWinners.map(w => w.name).join(' & ')} (${mWinners[0]?.total_score ?? 0} total pts, Goal ${result.target_score})!`;
                } else {
                    matchBanner.textContent = `🎯 Match Goal: Lowest total when someone reaches ${result.target_score} pts`;
                }
                matchBanner.style.display = 'block';
            } else {
                matchBanner.style.display = 'none';
            }
        }

        const scoresList = document.getElementById('final-scores');
        const showTotals = (result.target_score || 0) > 0 || (result.round_number || 1) > 1;
        scoresList.innerHTML = result.scores.map(s => {
            const isChamp = result.match_over && s.is_match_winner;
            const itemClass = isChamp ? 'match-champion' : (s.is_winner ? 'winner' : '');
            const leadIcon = isChamp ? '👑 ' : (s.is_winner ? '🏆 ' : '');
            return `
            <div class="score-item ${itemClass}">
                <div class="score-item-top">
                    <span style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
                        <span>${leadIcon}${s.is_ai ? '🤖 ' : ''}${escapeHtml(s.name)}</span>
                        ${s.has_claimed_cooked ? '<span class="cooked-chip">🔥 Called Cooked</span>' : ''}
                        ${s.wins > 0 ? `<span class="badge">Wins: ${s.wins}</span>` : ''}
                    </span>
                    <span>${s.score} pt${Math.abs(s.score) === 1 ? '' : 's'}${showTotals ? ` <small style="color:var(--text-muted);font-weight:500;">(Total: ${s.total_score ?? s.score})</small>` : ''}</span>
                </div>
                ${s.carrots ? `
                    <div class="score-cards-row">
                        ${s.carrots.map(c => {
                            if (!c.card) {
                                return `<div class="score-card-chip"><div class="card empty-slot" role="img" aria-label="Snapped carrot, 0 points">Snapped</div><span class="score-pts">0 pts</span></div>`;
                            }
                            const rk = isRedKing(c.card);
                            return `
                                <div class="score-card-chip">
                                    <div class="card face-up ${cardVisualClasses(c.card)}" role="img" aria-label="${cardSpokenName(c.card)}">${renderCardInner(c.card)}</div>
                                    <span class="score-pts ${rk ? 'red-king' : ''}">${rk ? '★ -1 pt' : `${c.points} pt${Math.abs(c.points) === 1 ? '' : 's'}`}</span>
                                </div>
                            `;
                        }).join('')}
                    </div>
                ` : ''}
            </div>`;
        }).join('');

        if (historyEl) {
            const history = result.round_history || [];
            if ((result.target_score || 0) > 0 || history.length > 1) {
                historyEl.style.display = 'block';
                historyEl.innerHTML = `
                    <div class="round-history-title">Round History</div>
                    <div class="round-history-list">
                        ${history.map(rh => `
                            <div class="round-history-row">
                                <strong>Round ${rh.round}</strong>
                                <span>${rh.scores.map(sc => `${escapeHtml(sc.name)}: ${sc.score}${sc.is_winner ? ' 🏆' : ''}`).join(' · ')}</span>
                            </div>
                        `).join('')}
                    </div>
                `;
            } else {
                historyEl.style.display = 'none';
                historyEl.innerHTML = '';
            }
        }

        if (finalPlaysBox && finalPlaysList) {
            const tail = (gameState?.action_log || []).slice(-5).reverse();
            if (tail.length) {
                finalPlaysBox.style.display = 'block';
                finalPlaysList.innerHTML = tail.map(e => `<li>${escapeHtml(e.message)}</li>`).join('');
            } else {
                finalPlaysBox.style.display = 'none';
            }
        }

        syncGameOverHostControls(Boolean(result.match_over));
        showScreen('gameover-screen');
    } catch (error) {
        console.error('Error loading scores:', error);
    }
}

function backToLobby(clearUrl = false) {
    sessionEpoch += 1;
    stopPolling();
    stopAiTimer();
    stopReactiveAiTimer();
    stopTurnTimer();
    aiStepInFlight = false;
    actionInFlight = false;
    clearTempPeek(false);
    clearSession();
    clearSavedSeenSlots();
    playerId = null;
    playerToken = null;
    roomCode = null;
    isHost = false;
    lastKnownIsHost = false;
    gameState = null;
    lastGameOverScores = null;
    resetLocalRoundTracking();
    lastTurnPlayerId = null;

    ['room-qr-img', 'invite-modal-qr-img'].forEach(id => {
        const qrImg = document.getElementById(id);
        if (qrImg) {
            qrImg.removeAttribute('src');
            qrImg.dataset.code = '';
            qrImg.classList.remove('loaded');
        }
    });
    if (clearUrl) {
        exitInviteMode();
        document.getElementById('invite-existing-note')?.remove?.();
    }
    syncPreferenceButtons();
    showScreen('lobby-screen');
}

// ---------------------------------------------------------------------------
// Keyboard Navigation & Focus Trap
// ---------------------------------------------------------------------------
function moveCardFocusByArrow(dir) {
    const cards = Array.from(document.querySelectorAll('#opponents-area .card.interactive, #my-carrots .card.interactive'));
    if (!cards.length) return;
    const idx = cards.indexOf(document.activeElement);
    if (idx === -1) {
        cards[0].focus();
        return;
    }
    const delta = (dir === 'ArrowRight' || dir === 'ArrowDown') ? 1 : -1;
    cards[(idx + delta + cards.length) % cards.length].focus();
}

function handleGlobalKeydown(e) {
    // Modal Escape + Tab focus trap
    if (isAnyModalOpen()) {
        if (e.key === 'Escape') {
            e.preventDefault();
            if (activeModalId) closeModal(activeModalId);
            else {
                closeRulesModal();
                closeStatsModal();
                closeInviteModal();
                closeConfirmModal();
            }
            return;
        }
        if (e.key === 'Tab' && activeModalId) {
            const modal = document.getElementById(activeModalId);
            const focusables = getFocusableElements(modal);
            if (!focusables.length) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && (document.activeElement === first || document.activeElement === modal?.querySelector('h3'))) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        }
        return;
    }

    if (e.key === 'Escape') {
        closeMobileMenu();
        if (snapMode) {
            snapMode = false;
            lastBoardRenderKey = '';
            updateUI();
        }
        if (swapSelections.length > 0) {
            resetSwapSelection();
        }
        return;
    }

    const activeEl = document.activeElement;
    if ((e.key === 'Enter' || e.key === ' ') && activeEl?.classList?.contains('interactive')) {
        e.preventDefault();
        activeEl.click();
        return;
    }

    const tag = (e.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const k = e.key.toLowerCase();
    if (e.key === '?') {
        e.preventDefault();
        openRulesModal();
        return;
    }
    if (k === 'm') {
        e.preventDefault();
        toggleSound();
        return;
    }
    if (k === 't') {
        e.preventDefault();
        openStatsModal();
        return;
    }
    if (k === 'v') {
        const speedBtn = document.getElementById('bot-speed-btn');
        if (speedBtn && speedBtn.style.display !== 'none') {
            e.preventDefault();
            cycleBotSpeed();
            return;
        }
    }

    // Enter / N on Game Over triggers Play Next Round / Play Again for host
    if (gameState?.state === 'finished' && isHost && (k === 'n' || (e.key === 'Enter' && !['BUTTON', 'SUMMARY', 'A'].includes(tag)))) {
        e.preventDefault();
        playAgain();
        return;
    }

    if (!gameState || gameState.state !== 'playing') return;
    const myPlayer = gameState.players.find(p => p.id === playerId);
    if (!myPlayer || myPlayer.is_spectator) return;

    const isMyTurn = gameState.current_player_id === playerId;
    const phase = gameState.turn_phase;

    if (k === 'h') {
        const hasServerPeeks = myPlayer.carrots?.some(c => c.peeking);
        if (hasServerPeeks || localTempPeek) {
            e.preventDefault();
            acknowledgePeek();
            return;
        }
    }

    if (isMyTurn && phase === 'power' && !snapMode && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        moveCardFocusByArrow(e.key);
        return;
    }

    if (k === 'd' && isMyTurn && phase === 'draw') {
        e.preventDefault();
        drawFromDeck();
    } else if (k === 'f' && isMyTurn && phase === 'draw') {
        e.preventDefault();
        drawFromDiscard();
    } else if (k === 'x' && isMyTurn && phase === 'action' && gameState.drawn_source === 'deck') {
        e.preventDefault();
        discardCard();
    } else if (k === 'x' && isMyTurn && phase === 'power') {
        e.preventDefault();
        skipPower();
    } else if (k === 's' && gameState.match_open) {
        e.preventDefault();
        toggleSnapMode();
    } else if (k === 'e' && isMyTurn && phase === 'end_turn') {
        e.preventDefault();
        endTurn();
    } else if (k === 'c' && isMyTurn && phase === 'end_turn' && !gameState.cooked_by_id) {
        e.preventDefault();
        claimCooked();
    } else if (/^[0-9]$/.test(k)) {
        const idx = k === '0' ? 9 : Number(k) - 1;
        if (idx < (myPlayer.carrots?.length || 0) && !myPlayer.carrots[idx]?.empty) {
            e.preventDefault();
            handleMyCarrotClick(idx);
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    syncPreferenceButtons();

    const nameInput = document.getElementById('player-name');
    const codeInput = document.getElementById('room-code-input');

    const savedName = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_PREFIX + 'playerName') : '';
    if (nameInput && !nameInput.value && savedName) {
        nameInput.value = savedName;
    }

    // Sanitize room code input so pasted leading spaces never truncate valid chars
    codeInput?.addEventListener('paste', e => {
        const pasted = e.clipboardData?.getData('text');
        if (typeof pasted === 'string') {
            e.preventDefault();
            codeInput.value = pasted.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        }
    });
    codeInput?.addEventListener('input', () => {
        const cleaned = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (codeInput.value !== cleaned) codeInput.value = cleaned;
    });

    nameInput?.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            if (activeLobbyTab === 'solo') createSoloGame();
            else if (codeInput?.value.trim()) joinRoom();
            else createRoom();
        }
    });
    codeInput?.addEventListener('keydown', e => {
        if (e.key === 'Enter') joinRoom();
    });

    document.addEventListener('click', e => {
        const actions = document.getElementById('top-bar-actions');
        const menuBtn = document.getElementById('mobile-menu-btn');
        if (actions?.classList.contains('open') && !actions.contains(e.target) && !menuBtn?.contains(e.target)) {
            closeMobileMenu();
        }
    });

    document.addEventListener('keydown', handleGlobalKeydown);
    document.addEventListener('visibilitychange', () => {
        if (!roomCode) return;
        if (document.hidden) {
            stopPolling();
        } else {
            refreshGameState(false).then(() => schedulePoll());
        }
    });

    tryReconnect();
});
