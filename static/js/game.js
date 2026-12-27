let playerId = null;
let playerToken = null;
let roomCode = null;
let isHost = false;
let gameState = null;
let currentEtag = null;
let pollTimer = null;
let aiStepTimer = null;
let aiScheduledKey = null;
let aiStepInFlight = false;
let turnTimerInterval = null;
let timedOutTurnKey = null;
let serverClockOffsetMs = 0;
let snapMode = false;
let swapSelections = [];
let localTempPeek = null;
let lastSeenLogId = 0;
let lastSeenMemoryLogId = 0;
let lastSoundLogId = 0;
let lastAnimatedLogId = 0;
let lastReactionId = 0;
let reactiveAiTimer = null;
let reactiveScheduledKey = null;
let playerSeenSlots = {};
let recordedRoundKey = null;
let lastBoardRenderKey = '';
let lastTurnPlayerId = null;
let activeLobbyTab = 'solo';
let soloNumBots = 2;
let soloDifficulty = 'medium';
let soloCarrots = 4;
let soloTarget = 0;
let mobileFeedExpanded = false;

const API_BASE = '/api';
const STORAGE_PREFIX = 'carrots_';
const STATS_STORAGE_KEY = STORAGE_PREFIX + 'stats_v1';
const BOT_SPEEDS = {
    chill: { normal: 1250, match: 2200, label: 'Chill', next: 'normal' },
    normal: { normal: 750, match: 1500, label: 'Normal', next: 'fast' },
    fast: { normal: 320, match: 850, label: 'Fast', next: 'chill' },
};

let soundMuted = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'soundMuted') === 'true');
let fourColorDeck = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'fourColorDeck') === 'true');
let coachEnabled = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_PREFIX + 'coachEnabled') === 'true');
let botSpeed = (typeof localStorage !== 'undefined' && BOT_SPEEDS[localStorage.getItem(STORAGE_PREFIX + 'botSpeed')])
    ? localStorage.getItem(STORAGE_PREFIX + 'botSpeed')
    : 'normal';

function defaultCareerStats() {
    return {
        roundsPlayed: 0,
        roundsWon: 0,
        bestScore: null,
        snapHits: 0,
        snapMisses: 0,
        redKings: 0,
        cookedCalls: 0,
    };
}

function loadCareerStats() {
    if (typeof localStorage === 'undefined') return defaultCareerStats();
    try {
        const raw = localStorage.getItem(STATS_STORAGE_KEY);
        if (!raw) return defaultCareerStats();
        return { ...defaultCareerStats(), ...JSON.parse(raw) };
    } catch {
        return defaultCareerStats();
    }
}

function saveCareerStats(stats) {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(stats));
}

function renderStatsModal() {
    const grid = document.getElementById('stats-grid');
    if (!grid) return;
    const s = loadCareerStats();
    const winRate = s.roundsPlayed > 0 ? `${Math.round((s.roundsWon / s.roundsPlayed) * 100)}%` : '—';
    const snapTotal = s.snapHits + s.snapMisses;
    const snapAcc = snapTotal > 0 ? `${Math.round((s.snapHits / snapTotal) * 100)}% (${s.snapHits}/${snapTotal})` : '—';
    const best = s.bestScore !== null ? `${s.bestScore} pts` : '—';
    grid.innerHTML = `
        <div class="stat-card"><div class="stat-value">${s.roundsPlayed}</div><div class="stat-label">Rounds Played</div></div>
        <div class="stat-card"><div class="stat-value">${s.roundsWon} <small style="font-size:0.85rem;">(${winRate})</small></div><div class="stat-label">Rounds Won</div></div>
        <div class="stat-card"><div class="stat-value">${best}</div><div class="stat-label">Best Round Score</div></div>
        <div class="stat-card"><div class="stat-value">${snapAcc}</div><div class="stat-label">Snap Accuracy</div></div>
        <div class="stat-card"><div class="stat-value">${s.redKings}</div><div class="stat-label">Red Kings Landed</div></div>
        <div class="stat-card"><div class="stat-value">${s.cookedCalls}</div><div class="stat-label">Cooked Calls</div></div>
    `;
}

function openStatsModal() {
    renderStatsModal();
    const modal = document.getElementById('stats-modal');
    if (modal) modal.style.display = 'flex';
}

function closeStatsModal() {
    const modal = document.getElementById('stats-modal');
    if (modal) modal.style.display = 'none';
}

function resetCareerStats() {
    saveCareerStats(defaultCareerStats());
    renderStatsModal();
    showToast('Career stats reset.', 'info');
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
    snapHit() {
        this._tone(587, 0.09, 'sine', 0.08, 0);
        this._tone(880, 0.14, 'sine', 0.09, 0.06);
    },
    snapMiss() {
        this._tone(210, 0.18, 'sawtooth', 0.06, 0, 145);
    },
    power() {
        this._tone(523, 0.08, 'triangle', 0.07, 0);
        this._tone(659, 0.11, 'triangle', 0.07, 0.07);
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
        soundBtn.textContent = soundMuted ? '🔇 Muted' : '🔊 Sound';
        soundBtn.classList.toggle('toggle-on', !soundMuted);
    }

    const deckBtn = document.getElementById('deck-color-btn');
    if (deckBtn) {
        deckBtn.textContent = fourColorDeck ? '4-Color' : '2-Color';
        deckBtn.classList.toggle('toggle-on', fourColorDeck);
    }

    const coachBtn = document.getElementById('coach-toggle-btn');
    if (coachBtn) {
        coachBtn.textContent = coachEnabled ? '💡 Coach: On' : '💡 Coach';
        coachBtn.classList.toggle('toggle-on', coachEnabled);
    }

    const speedBtn = document.getElementById('bot-speed-btn');
    if (speedBtn) {
        const hasAi = Boolean(gameState?.players?.some(p => p.is_ai));
        speedBtn.style.display = hasAi ? 'inline-flex' : 'none';
        speedBtn.textContent = `AI: ${BOT_SPEEDS[botSpeed].label}`;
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
    const result = await response.json();

    if (!response.ok) {
        const err = new Error(result.error || 'API error');
        err.status = response.status;
        throw err;
    }

    return result;
}

function showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');

    const leaveBtn = document.getElementById('leave-room-btn');
    if (leaveBtn) {
        leaveBtn.style.display = screenId === 'lobby-screen' ? 'none' : 'inline-flex';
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
    reactiveScheduledKey = null;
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

function setTempPeek(targetPlayerId, carrotIndex, card, label = 'PEEK', isMiss = false) {
    clearTempPeek(false);
    const timerId = setTimeout(() => {
        if (localTempPeek && localTempPeek.playerId === targetPlayerId && localTempPeek.carrotIndex === carrotIndex) {
            localTempPeek = null;
            lastBoardRenderKey = '';
            updateUI();
        }
    }, 4000);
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
    if (!gameState || gameState.state !== 'playing' || snapMode) {
        stopAiTimer();
        stopReactiveAiTimer();
        return;
    }
    const current = gameState.players.find(p => p.id === gameState.current_player_id);
    const speedCfg = BOT_SPEEDS[botSpeed] || BOT_SPEEDS.normal;

    if (!current || !current.is_ai) {
        stopAiTimer();
        const hasActiveAi = gameState.players.some(p => p.is_ai && !p.is_spectator);
        if (gameState.match_open && hasActiveAi && !aiStepInFlight) {
            const rKey = `reactive:${roomCode}:${gameState.discard_count || 0}:${gameState.state_version || 0}`;
            if (!reactiveAiTimer || reactiveScheduledKey !== rKey) {
                stopReactiveAiTimer();
                reactiveScheduledKey = rKey;
                reactiveAiTimer = setTimeout(() => {
                    reactiveAiTimer = null;
                    triggerReactiveAiSnap();
                }, speedCfg.match + 500);
            }
        } else {
            stopReactiveAiTimer();
        }
        return;
    }

    stopReactiveAiTimer();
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
    const delay = gameState.match_open ? speedCfg.match : speedCfg.normal;
    const expectedId = current.id;
    const expectedPhase = gameState.turn_phase;
    aiScheduledKey = desiredKey;
    aiStepTimer = setTimeout(() => {
        aiStepTimer = null;
        aiScheduledKey = null;
        triggerAiStep(expectedId, expectedPhase);
    }, delay);
}

async function triggerReactiveAiSnap() {
    if (aiStepInFlight || !roomCode || !playerId) return;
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
    const effectiveDelay = delayMs !== null ? delayMs : getPollInterval();
    pollTimer = setTimeout(async () => {
        await refreshGameState(false);
        schedulePoll(getPollInterval());
    }, effectiveDelay);
}

function captureBoardRects() {
    const rects = { slots: {}, opponents: {}, deck: null, discard: null, drawn: null };
    if (typeof document.querySelectorAll !== 'function') return rects;
    const deckEl = document.getElementById('deck-pile');
    const discardEl = document.getElementById('discard-pile');
    const drawnEl = document.getElementById('drawn-tray');
    if (deckEl?.getBoundingClientRect) rects.deck = deckEl.getBoundingClientRect();
    if (discardEl?.getBoundingClientRect) rects.discard = discardEl.getBoundingClientRect();
    if (drawnEl?.getBoundingClientRect && drawnEl.style.display !== 'none') rects.drawn = drawnEl.getBoundingClientRect();
    document.querySelectorAll('.card[data-player-id][data-carrot-index]').forEach(el => {
        if (el.getBoundingClientRect) {
            rects.slots[`${el.dataset.playerId}:${el.dataset.carrotIndex}`] = el.getBoundingClientRect();
        }
    });
    document.querySelectorAll('.opponent[data-player-id]').forEach(el => {
        if (el.getBoundingClientRect) {
            rects.opponents[el.dataset.playerId] = el.getBoundingClientRect();
        }
    });
    return rects;
}

function playSoundsForNewLogs(prevTurnId) {
    const entries = gameState?.action_log || [];
    const newEntries = entries.filter(e => e.id > lastSoundLogId);
    if (newEntries.length) {
        lastSoundLogId = entries[entries.length - 1].id;
        const latest = newEntries[newEntries.length - 1];
        if (latest.type === 'match_hit') SoundFX.snapHit();
        else if (latest.type === 'match_miss') SoundFX.snapMiss();
        else if (latest.type === 'cooked') SoundFX.cooked();
        else if (latest.type?.startsWith('power_')) SoundFX.power();
        else if (['draw', 'draw_discard', 'discard', 'replace'].includes(latest.type)) SoundFX.flip();
    }
    if (gameState?.state === 'playing' && prevTurnId !== gameState.current_player_id && gameState.current_player_id === playerId) {
        SoundFX.yourTurn();
    }
}

function syncSeenSlotsFromState(state, myPlayer) {
    const entries = state?.action_log || [];
    for (const entry of entries) {
        if (entry.id <= lastSeenMemoryLogId) continue;
        if ((entry.type === 'power_9' || entry.type === 'match_hit' || entry.type === 'match_miss') && entry.highlights) {
            for (const h of entry.highlights) {
                if (h.player_id === playerId) {
                    delete playerSeenSlots[h.carrot_index];
                }
            }
        }
        lastSeenMemoryLogId = entry.id;
    }
    if (!myPlayer) return;
    myPlayer.carrots.forEach((c, idx) => {
        if (c.empty) {
            delete playerSeenSlots[idx];
        } else if (c.peeking && c.card) {
            playerSeenSlots[idx] = c.card;
        }
    });
}

function showNewReactions() {
    const list = gameState?.reactions || [];
    const fresh = list.filter(r => r.id > lastReactionId);
    if (!fresh.length) return;
    lastReactionId = list[list.length - 1].id;

    for (const r of fresh) {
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
        if (!rect || !rect.width || typeof document.createElement !== 'function' || !document.body) continue;

        const bubble = document.createElement('div');
        bubble.className = 'reaction-bubble';
        bubble.textContent = `${r.emoji} ${r.name}`;
        bubble.style.left = `${rect.left + rect.width / 2}px`;
        bubble.style.top = `${Math.max(12, rect.top + 8)}px`;
        document.body.appendChild(bubble);
        setTimeout(() => bubble.remove(), 2200);
    }
}

async function refreshGameState(force = false) {
    if (!roomCode) return;
    try {
        const query = playerId ? `?player_id=${playerId}` : '';
        const headers = {};
        if (playerToken) {
            headers['X-Player-Token'] = playerToken;
        }
        if (currentEtag && !force) {
            headers['If-None-Match'] = currentEtag;
        }

        const response = await fetch(`${API_BASE}/game-state/${roomCode}/${query}`, { method: 'GET', headers });
        if (response.status === 304) {
            maybeScheduleAiStep();
            return;
        }

        if (response.status === 404 || response.status === 403) {
            backToLobby();
            showToast('Room closed or you were removed from the table.', 'info');
            return;
        }

        const state = await response.json();
        if (!response.ok) {
            throw new Error(state.error || 'API error');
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
        }
        if (prevRound && state.round_number !== prevRound) {
            lastAnimatedLogId = 0;
            lastSeenLogId = 0;
            lastSeenMemoryLogId = 0;
            lastSoundLogId = 0;
            lastReactionId = 0;
            playerSeenSlots = {};
            recordedRoundKey = null;
            reactiveScheduledKey = null;
            lastBoardRenderKey = '';
            timedOutTurnKey = null;
            clearTempPeek(false);
        }

        const myPlayer = state.players.find(p => p.id === playerId);
        if (myPlayer) {
            isHost = Boolean(myPlayer.is_host);
        }
        syncSeenSlotsFromState(state, myPlayer);

        syncPreferenceButtons();

        if (state.state === 'playing' && (prevState === 'finished' || (prevRound && state.round_number !== prevRound))) {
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
    if (codeInput) codeInput.value = cleanCode;

    const banner = document.getElementById('invite-banner');
    const bannerText = document.getElementById('invite-banner-text');
    const tabs = document.getElementById('lobby-mode-tabs');
    const createBtn = document.getElementById('create-room-btn');
    const divider = document.getElementById('multi-divider');
    const joinBtn = document.getElementById('join-room-btn');

    if (banner) banner.style.display = 'flex';
    if (bannerText) bannerText.textContent = `🥕 You're invited to Table ${cleanCode}!`;
    if (tabs) tabs.style.display = 'none';
    if (createBtn) createBtn.style.display = 'none';
    if (divider) divider.style.display = 'none';
    if (joinBtn) joinBtn.textContent = `Join Table ${cleanCode}`;

    const nameInput = document.getElementById('player-name');
    if (nameInput && typeof nameInput.focus === 'function') {
        nameInput.focus();
    }
}

function exitInviteMode() {
    const banner = document.getElementById('invite-banner');
    const tabs = document.getElementById('lobby-mode-tabs');
    const createBtn = document.getElementById('create-room-btn');
    const divider = document.getElementById('multi-divider');
    const joinBtn = document.getElementById('join-room-btn');

    if (banner) banner.style.display = 'none';
    if (tabs) tabs.style.display = 'grid';
    if (createBtn) createBtn.style.display = 'inline-flex';
    if (divider) divider.style.display = 'flex';
    if (joinBtn) joinBtn.textContent = 'Join';
    switchLobbyTab('solo');
}

async function tryReconnect() {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room');
    const cleanUrlRoom = urlRoom ? urlRoom.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : '';
    if (cleanUrlRoom) {
        enterInviteMode(cleanUrlRoom);
    }

    const session = loadSession();
    if (!session) return false;

    if (cleanUrlRoom && cleanUrlRoom !== session.roomCode) {
        return false;
    }

    playerId = session.playerId;
    playerToken = session.playerToken;
    roomCode = session.roomCode;
    isHost = session.isHost;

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
        gameState = state;
        const entries = state.action_log || [];
        lastAnimatedLogId = entries.length ? entries[entries.length - 1].id : 0;
        lastSeenLogId = lastAnimatedLogId;
        lastSeenMemoryLogId = lastAnimatedLogId;
        lastSoundLogId = lastAnimatedLogId;
        const reacts = state.reactions || [];
        lastReactionId = reacts.length ? reacts[reacts.length - 1].id : 0;
        playerSeenSlots = {};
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
    } catch (error) {
        clearSession();
        playerId = null;
        playerToken = null;
        roomCode = null;
        isHost = false;
        return false;
    }
}

function showWaitingScreen() {
    document.getElementById('room-code-display').textContent = roomCode;
    document.getElementById('start-btn').style.display = isHost ? 'inline-flex' : 'none';
    document.getElementById('waiting-msg').style.display = isHost ? 'none' : 'block';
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
    document.getElementById('tab-solo')?.classList.toggle('active', tab === 'solo');
    document.getElementById('tab-multi')?.classList.toggle('active', tab === 'multi');
    document.getElementById('panel-solo')?.classList.toggle('active', tab === 'solo');
    document.getElementById('panel-multi')?.classList.toggle('active', tab === 'multi');
}

function selectSoloBots(count) {
    soloNumBots = count;
    document.querySelectorAll('#solo-bots-group .seg-btn').forEach(btn => {
        btn.classList.toggle('active', Number(btn.dataset.bots) === count);
    });
}

function selectSoloDifficulty(diff) {
    soloDifficulty = diff;
    document.querySelectorAll('#solo-diff-group .seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.diff === diff);
    });
}

function selectSoloCarrots(count) {
    soloCarrots = count;
    document.querySelectorAll('#solo-carrots-group .seg-btn').forEach(btn => {
        btn.classList.toggle('active', Number(btn.dataset.carrots) === count);
    });
}

function selectSoloTarget(target) {
    soloTarget = target;
    document.querySelectorAll('#solo-target-group .seg-btn').forEach(btn => {
        btn.classList.toggle('active', Number(btn.dataset.target) === target);
    });
}

async function createSoloGame() {
    const name = document.getElementById('player-name').value.trim();
    if (!name) {
        showToast('Please enter your name', 'error');
        return;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    try {
        const result = await apiCall('/create-solo-game/', 'POST', {
            name,
            num_bots: soloNumBots,
            difficulty: soloDifficulty,
            starting_carrots: soloCarrots,
            target_score: soloTarget,
        });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = true;
        currentEtag = null;
        lastSeenLogId = 0;
        lastSeenMemoryLogId = 0;
        lastSoundLogId = 0;
        lastAnimatedLogId = 0;
        lastReactionId = 0;
        playerSeenSlots = {};
        recordedRoundKey = null;
        lastBoardRenderKey = '';

        saveSession();
        await refreshGameState(true);
        showScreen('game-screen');
        schedulePoll();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function addBot() {
    const select = document.getElementById('bot-difficulty-select');
    const difficulty = select ? select.value : 'medium';
    try {
        await apiCall('/add-bot/', 'POST', { player_id: playerId, difficulty });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function removeBot(botPlayerId) {
    try {
        await apiCall('/remove-bot/', 'POST', {
            player_id: playerId,
            bot_player_id: botPlayerId,
        });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function kickPlayer(targetPlayerId) {
    try {
        await apiCall('/kick-player/', 'POST', {
            player_id: playerId,
            target_player_id: targetPlayerId,
        });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function takeoverBot(targetPlayerId) {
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
}

async function updateRoomSettings() {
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
}

async function leaveRoom() {
    if (roomCode && playerId) {
        try {
            await apiCall('/leave-room/', 'POST', { player_id: playerId });
        } catch {
            // Room may already be closed
        }
    }
    backToLobby();
}

async function createRoom() {
    const name = document.getElementById('player-name').value.trim();
    if (!name) {
        showToast('Please enter your name', 'error');
        return;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    try {
        const result = await apiCall('/create-room/', 'POST', { name });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = true;
        currentEtag = null;
        lastSeenLogId = 0;
        lastSeenMemoryLogId = 0;
        lastSoundLogId = 0;
        lastAnimatedLogId = 0;
        lastReactionId = 0;
        playerSeenSlots = {};
        recordedRoundKey = null;
        lastBoardRenderKey = '';

        saveSession();
        await refreshGameState(true);
        showWaitingScreen();
        schedulePoll();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function joinRoom() {
    const name = document.getElementById('player-name').value.trim();
    const code = document.getElementById('room-code-input').value.trim().toUpperCase();

    if (!name || !code) {
        showToast('Enter both your name and a room code', 'error');
        return;
    }
    localStorage.setItem(STORAGE_PREFIX + 'playerName', name);

    try {
        const result = await apiCall('/join-room/', 'POST', { name, room_code: code });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = false;
        currentEtag = null;
        lastSeenLogId = 0;
        lastSeenMemoryLogId = 0;
        lastSoundLogId = 0;
        lastAnimatedLogId = 0;
        lastReactionId = 0;
        playerSeenSlots = {};
        recordedRoundKey = null;
        lastBoardRenderKey = '';

        saveSession();
        await refreshGameState(true);
        if (result.is_spectator) {
            showToast('👀 Joined as spectator — you will be dealt in next round!', 'info');
            if (gameState?.state === 'finished') {
                await showGameOver();
            } else {
                showScreen('game-screen');
            }
        } else {
            showWaitingScreen();
        }
        schedulePoll();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function startGame() {
    try {
        await apiCall('/start-game/', 'POST', { player_id: playerId });
        lastAnimatedLogId = 0;
        lastBoardRenderKey = '';
        await refreshGameState(true);
        showScreen('game-screen');
        schedulePoll();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function playAgain() {
    try {
        await apiCall('/play-again/', 'POST', { player_id: playerId });
        snapMode = false;
        swapSelections = [];
        clearTempPeek(false);
        lastSeenLogId = 0;
        lastSeenMemoryLogId = 0;
        lastSoundLogId = 0;
        lastAnimatedLogId = 0;
        lastReactionId = 0;
        playerSeenSlots = {};
        recordedRoundKey = null;
        lastBoardRenderKey = '';
        await refreshGameState(true);
        showScreen('game-screen');
        schedulePoll();
    } catch (error) {
        showToast(error.message, 'error');
    }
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

function updateUI() {
    if (!gameState) return;

    if (gameState.state === 'waiting') {
        updateWaitingRoom();
    } else if (gameState.state === 'playing') {
        if (!document.getElementById('game-screen').classList.contains('active')) {
            showScreen('game-screen');
        }
        updateGameBoard();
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
                <span>${p.is_ai ? '🤖 ' : ''}${escapeHtml(p.name)}${p.id === playerId ? ' (you)' : ''}</span>
            </div>
            <div>
                ${p.is_host ? '<span class="host-tag">HOST</span>' : ''}
                ${p.is_ai ? `<span class="bot-tag">${escapeHtml(p.ai_difficulty || 'medium')}</span>` : ''}
                ${isHost && p.id !== playerId
                    ? (p.is_ai
                        ? `<button type="button" class="remove-bot-btn" onclick="removeBot(${p.id})" title="Remove bot">✕</button>`
                        : `<button type="button" class="remove-bot-btn" onclick="kickPlayer(${p.id})" title="Kick player">✕</button>`)
                    : ''}
            </div>
        </div>
    `).join('');
}

function getSuitSymbol(suit) {
    const symbols = {
        hearts: '♥',
        diamonds: '♦',
        clubs: '♣',
        spades: '♠',
    };
    return symbols[suit] || '';
}

function renderCardInner(card) {
    const sym = getSuitSymbol(card.suit);
    const val = escapeHtml(card.value);
    return `
        <span class="card-corner top-left"><span>${val}</span><span>${sym}</span></span>
        <span class="card-center-suit">${sym}</span>
        <span class="card-corner bottom-right"><span>${val}</span><span>${sym}</span></span>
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
    });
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
        apiCall('/timeout-turn/', 'POST', { player_id: playerId })
            .then(() => refreshGameState(true))
            .catch(() => {});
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
    if (phase === 'draw') return 'AI drawing...';
    if (phase === 'action') return 'AI deciding...';
    if (phase === 'power') return `AI using Power ${pendingPower || ''}...`;
    if (phase === 'end_turn') return 'AI finishing...';
    return 'AI thinking...';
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
        if (gameState.is_final_turn) {
            cookedBanner.textContent = `🔥 FINAL TURN OF THE GAME! ${chefName} takes the last turn!`;
            cookedBanner.className = 'cooked-banner final-turn';
        } else {
            cookedBanner.textContent = `🔥 ${chefName} claimed their carrots are COOKED! Everyone (including ${chefName}) gets one final turn!`;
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

    const renderKey = computeBoardRenderKey();
    if (renderKey !== lastBoardRenderKey) {
        lastBoardRenderKey = renderKey;

        const deckPile = document.getElementById('deck-pile');
        const canDrawDeck = isMyTurn && phase === 'draw';
        deckPile.className = `card card-back deck-card ${canDrawDeck ? 'draw-ready interactive' : ''}`;
        if (canDrawDeck) {
            deckPile.setAttribute('role', 'button');
            deckPile.setAttribute('tabindex', '0');
            deckPile.setAttribute('aria-label', `Draw from deck (${gameState.deck_count} cards)`);
        } else {
            deckPile.removeAttribute('role');
            deckPile.removeAttribute('tabindex');
        }

        const discardPile = document.getElementById('discard-pile');
        if (gameState.discard_pile) {
            const card = gameState.discard_pile;
            const canDrawDiscard = isMyTurn && phase === 'draw' && (myPlayer?.active_carrot_count || 0) > 0;
            discardPile.className = `card face-up ${escapeHtml(card.suit)} discard-card ${canDrawDiscard ? 'draw-ready interactive' : ''}`;
            discardPile.innerHTML = renderCardInner(card);
            if (canDrawDiscard) {
                discardPile.setAttribute('role', 'button');
                discardPile.setAttribute('tabindex', '0');
                discardPile.setAttribute('aria-label', `Take ${card.value} of ${card.suit} from discard pile`);
            } else {
                discardPile.removeAttribute('role');
                discardPile.removeAttribute('tabindex');
            }
        } else {
            discardPile.className = 'card discard-card empty-slot';
            discardPile.innerHTML = '<span>Empty</span>';
            discardPile.removeAttribute('role');
            discardPile.removeAttribute('tabindex');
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
    }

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

    const activeIndices = [];
    myPlayer.carrots.forEach((c, idx) => {
        if (!c.empty) activeIndices.push(idx);
    });
    const knownEntries = activeIndices
        .filter(idx => Boolean(playerSeenSlots[idx]))
        .map(idx => ({ idx, card: playerSeenSlots[idx], pts: cardPointValue(playerSeenSlots[idx]) }));
    const unknownIndices = activeIndices.filter(idx => !playerSeenSlots[idx]);

    let hint = '💡 Coach: Watch every discard so you can snap matching ranks!';
    const top = gameState.discard_pile;

    if (gameState.match_open && top) {
        const matchSlot = knownEntries.find(k => k.card.value === top.value);
        if (matchSlot) {
            hint = `💡 Coach: You saw a ${top.value} in slot #${matchSlot.idx + 1} — press S to Snap Match!`;
            box.style.display = 'block';
            box.textContent = hint;
            return;
        }
    }

    if (isMyTurn) {
        if (phase === 'draw') {
            if (top && cardPointValue(top) <= 3 && activeIndices.length > 0) {
                hint = `💡 Coach: Top discard ${top.value}${getSuitSymbol(top.suit)} is worth ${cardPointValue(top)} pts — strong pickup (F)!`;
            } else {
                hint = '💡 Coach: Draw from the Deck (D) to look for a low card or a 7/8/9 power.';
            }
        } else if (phase === 'action' && myPlayer.hand?.length) {
            const held = myPlayer.hand[0];
            const pts = cardPointValue(held);
            const highestKnown = [...knownEntries].sort((a, b) => b.pts - a.pts)[0];
            if (pts === -1) {
                hint = '💡 Coach: Red King is worth -1 pt! Swap it into a high or unknown carrot.';
            } else if (['7', '8', '9'].includes(held.value) && gameState.drawn_source === 'deck') {
                hint = `💡 Coach: Discard ${held.value} (X) to trigger Power ${held.value}!`;
            } else if (highestKnown && highestKnown.pts > pts) {
                hint = `💡 Coach: Swap ${held.value} (${pts} pts) into your high slot #${highestKnown.idx + 1} (${highestKnown.pts} pts).`;
            } else if (pts <= 4 && unknownIndices.length) {
                hint = `💡 Coach: ${held.value} (${pts} pts) is solid — replace an unknown slot like #${unknownIndices[0] + 1}.`;
            } else {
                hint = `💡 Coach: ${held.value} (${pts} pts) is steep — discard it (X) if you drew from the Deck.`;
            }
        } else if (phase === 'power') {
            if (gameState.pending_power === '7') {
                hint = unknownIndices.length
                    ? `💡 Coach: Power 7 — peek an unknown carrot such as #${unknownIndices[0] + 1}.`
                    : '💡 Coach: Power 7 — verify any carrot or Skip Power.';
            } else if (gameState.pending_power === '8') {
                hint = '💡 Coach: Power 8 — inspect a carrot on the opponent closest to winning.';
            } else if (gameState.pending_power === '9') {
                hint = '💡 Coach: Power 9 — blind-swap one of your high known cards with an opponent’s low slot.';
            }
        } else if (phase === 'end_turn') {
            const knownSum = knownEntries.reduce((acc, k) => acc + k.pts, 0);
            if (unknownIndices.length === 0 && knownSum <= 6) {
                hint = `💡 Coach: Known total is only ${knownSum} pts — great time to call Cooked (C)!`;
            } else {
                hint = '💡 Coach: Click End Turn (E), or keep trimming unknown/high cards next round.';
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
    if (typeof document === 'undefined' || !document.body) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const layer = document.getElementById('confetti-layer');
    if (!layer) return;
    layer.innerHTML = '';
    const colors = ['#f5b942', '#4caf50', '#42a5f5', '#ff7043', '#ab47bc', '#ffee58'];
    for (let i = 0; i < 45; i++) {
        const piece = document.createElement('span');
        piece.className = 'confetti-piece';
        piece.style.left = `${Math.random() * 100}%`;
        piece.style.background = colors[i % colors.length];
        piece.style.setProperty('--fall-dur', `${1.6 + Math.random() * 1.1}s`);
        piece.style.setProperty('--drift-x', `${Math.round((Math.random() - 0.5) * 140)}px`);
        piece.style.animationDelay = `${Math.random() * 0.35}s`;
        layer.appendChild(piece);
    }
    setTimeout(() => {
        if (layer) layer.innerHTML = '';
    }, 2800);
}

function updatePhaseBanner(isMyTurn, phase, currentPlayer, myPlayer, isSpectator = false) {
    const banner = document.getElementById('phase-banner');
    if (isSpectator) {
        banner.className = 'phase-banner';
        banner.textContent = `Watching ${currentPlayer?.name || 'player'}'s turn...`;
        return;
    }
    if (snapMode) {
        banner.className = 'phase-banner snap-active';
        banner.textContent = '⚡ Snap Match active — click one of YOUR carrots with the same rank as the top discard (or Cancel Snap).';
        return;
    }

    if (isMyTurn) {
        if (phase === 'power') {
            banner.className = 'phase-banner power-active';
            const power = gameState.pending_power;
            if (power === '7') {
                banner.textContent = (myPlayer?.active_carrot_count || 0) === 0
                    ? 'Power 7: You have no carrots left to peek — click Skip Power.'
                    : '👁️ Power 7 — Click one of YOUR carrots below to privately peek at it.';
            } else if (power === '8') {
                const hasOpp = gameState.players.some(p => p.id !== playerId && p.active_carrot_count > 0);
                banner.textContent = hasOpp
                    ? "👁️ Power 8 — Click any OPPONENT'S carrot above to privately inspect it."
                    : 'Power 8: No opponent carrots left — click Skip Power.';
            } else if (power === '9') {
                const total = gameState.players.reduce((sum, p) => sum + (p.active_carrot_count || 0), 0);
                if (total < 2) {
                    banner.textContent = 'Power 9: Fewer than 2 carrots on the table — click Skip Power.';
                } else if (swapSelections.length === 1) {
                    const s = swapSelections[0];
                    banner.textContent = `🔄 Power 9 — Selected ${s.playerName} #${s.carrotIndex + 1}. Click a second carrot anywhere on the board to swap!`;
                } else {
                    banner.textContent = '🔄 Power 9 — Click any two carrots directly on the table to blind-swap them!';
                }
            }
            return;
        }

        banner.className = 'phase-banner my-action';
        if (phase === 'draw') {
            banner.textContent = 'Step 1: Draw a card from the Deck or take the top Discard card.';
        } else if (phase === 'action') {
            if (gameState.drawn_source === 'discard') {
                banner.textContent = 'Step 2: You took from Discard — click one of your carrots below to replace it.';
            } else {
                banner.textContent = 'Step 2: Click one of your carrots below to replace it, or Discard your drawn card.';
            }
        } else if (phase === 'end_turn') {
            banner.textContent = 'End of turn: Click End Turn, or call "Carrots are Cooked!" so everyone gets one final turn.';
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
    const canTargetOpp = !snapMode && isMyTurn && phase === 'power' && (gameState.pending_power === '8' || gameState.pending_power === '9');

    const oppHtml = opponents.map(p => {
        const isTheirTurn = gameState.current_player_id === p.id;
        const gridClass = p.carrots.length > 4 ? 'carrots-grid wide' : 'carrots-grid';
        const winsBadge = p.wins > 0 ? `<span class="badge">🏆 ${p.wins}</span>` : '';
        const cookedIcon = p.has_claimed_cooked ? ' 🔥' : '';
        const takeoverBtn = (isHost && !p.is_ai && !myPlayer?.is_spectator)
            ? `<button type="button" class="takeover-btn" onclick="takeoverBot(${p.id})" title="Hand seat to AI bot">🤖</button>`
            : '';

        return `
            <div class="opponent ${isTheirTurn ? 'active-turn' : ''}" data-player-id="${p.id}">
                <div class="opponent-header">
                    <span class="opponent-name"><span class="seat-dot seat-color-${p.position % 8}" aria-hidden="true"></span>${p.is_ai ? '🤖 ' : ''}${escapeHtml(p.name)}${cookedIcon}</span>
                    <div style="display:flex;align-items:center;gap:6px;">
                        ${winsBadge}
                        ${takeoverBtn}
                    </div>
                </div>
                <div class="${gridClass}">
                    ${p.carrots.map((c, i) => {
                        const hl = highlights.has(`${p.id}:${i}`) ? 'recent-highlight' : '';
                        if (c.empty) {
                            return `<div class="card empty-slot ${hl}" data-player-id="${p.id}" data-carrot-index="${i}">—</div>`;
                        }

                        const isTempPeek = localTempPeek && localTempPeek.playerId === p.id && localTempPeek.carrotIndex === i && localTempPeek.card;
                        const isSwapPicked = swapSelections.some(s => s.playerId === p.id && s.carrotIndex === i);
                        const classes = [];
                        if (canTargetOpp) classes.push('selectable-power interactive');
                        if (isSwapPicked) classes.push('swap-selected');
                        if (hl) classes.push(hl);
                        const a11y = canTargetOpp
                            ? `role="button" tabindex="0" aria-label="${escapeHtml(p.name)} carrot #${i + 1}"`
                            : '';

                        if (isTempPeek) {
                            return `
                                <div class="card face-up ${escapeHtml(localTempPeek.card.suit)} card-flip-in ${classes.join(' ')}"
                                     data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                     onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                    <span class="peek-badge">${escapeHtml(localTempPeek.label)}</span>
                                    ${renderCardInner(localTempPeek.card)}
                                </div>
                            `;
                        }

                        if (c.card) {
                            return `
                                <div class="card face-up ${escapeHtml(c.card.suit)} ${classes.join(' ')}"
                                     data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                     onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                    ${renderCardInner(c.card)}
                                </div>
                            `;
                        }

                        return `
                            <div class="card card-back ${classes.join(' ')}"
                                 data-player-id="${p.id}" data-carrot-index="${i}" ${a11y}
                                 onclick="handleOpponentCarrotClick(${p.id}, ${i})">
                                ${isSwapPicked ? '<span class="swap-badge">SWAP 1</span>' : ''}
                                <span class="slot-badge">#${i + 1}</span>
                            </div>
                        `;
                    }).join('')}
                </div>
                <div class="opponent-meta">
                    <span>Carrots: ${p.active_carrot_count}</span>
                    <span>${p.hand_count > 0 ? 'Holding card' : (isTheirTurn ? (p.is_ai ? getAiStatusText(phase, gameState.pending_power) : 'Thinking...') : '')}</span>
                </div>
            </div>
        `;
    }).join('');

    const specHtml = spectators.length
        ? `<div class="opponent" style="min-width:150px;display:flex;flex-direction:column;justify-content:center;gap:6px;">
                <div class="opponent-name">👀 Spectators</div>
                ${spectators.map(s => `
                    <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.82rem;color:var(--text-muted);">
                        <span>${escapeHtml(s.name)}${s.id === playerId ? ' (you)' : ''}</span>
                        ${isHost && s.id !== playerId ? `<button type="button" class="remove-bot-btn" onclick="kickPlayer(${s.id})" title="Remove spectator">✕</button>` : ''}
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
    if (count > 6) {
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
            ackBtn.textContent = 'Hide Bottom 2';
            ackBtn.style.display = 'inline-flex';
        } else if (hasTempPeek) {
            ackBtn.textContent = 'Hide Peek';
            ackBtn.style.display = 'inline-flex';
        } else {
            ackBtn.style.display = 'none';
        }
    }

    const scoreHint = document.getElementById('my-score-hint');
    if (scoreHint) {
        scoreHint.textContent = `(${myPlayer.active_carrot_count} remaining${myPlayer.wins > 0 ? ` · 🏆 ${myPlayer.wins}` : ''})`;
    }

    grid.innerHTML = myPlayer.carrots.map((c, i) => {
        const hl = highlights.has(`${myPlayer.id}:${i}`) ? 'recent-highlight' : '';
        if (c.empty) {
            return `<div class="card empty-slot ${hl}" data-player-id="${myPlayer.id}" data-carrot-index="${i}">Cleared</div>`;
        }

        const isTempPeek = localTempPeek && localTempPeek.playerId === myPlayer.id && localTempPeek.carrotIndex === i && localTempPeek.card;
        const isSwapPicked = swapSelections.some(s => s.playerId === myPlayer.id && s.carrotIndex === i);
        const classes = [];
        if (canMatch) classes.push('selectable-match interactive');
        else if (canPowerOwn) classes.push('selectable-power interactive');
        else if (canReplace) classes.push('selectable-replace interactive');
        if (isSwapPicked) classes.push('swap-selected');
        if (hl) classes.push(hl);
        const a11y = isInteractive
            ? `role="button" tabindex="0" aria-label="Your carrot #${i + 1}"`
            : '';

        const displayCard = isTempPeek ? localTempPeek.card : c.card;
        if (displayCard) {
            const animClass = isTempPeek ? (localTempPeek.isMiss ? 'card-flip-in card-shake' : 'card-flip-in') : '';
            const badgeHtml = isTempPeek
                ? `<span class="peek-badge ${localTempPeek.isMiss ? 'miss-badge' : ''}">${escapeHtml(localTempPeek.label)}</span>`
                : (c.peeking ? '<span class="peek-badge">PEEK</span>' : '');
            return `
                <div class="card face-up ${escapeHtml(displayCard.suit)} ${animClass} ${classes.join(' ')}"
                     data-player-id="${myPlayer.id}"
                     data-carrot-index="${i}" ${a11y}
                     onclick="handleMyCarrotClick(${i})">
                    ${badgeHtml}
                    ${isSwapPicked ? '<span class="swap-badge">SWAP 1</span>' : ''}
                    ${renderCardInner(displayCard)}
                    <span class="slot-badge">#${i + 1}</span>
                </div>
            `;
        }

        return `
            <div class="card card-back ${classes.join(' ')}"
                 data-player-id="${myPlayer.id}"
                 data-carrot-index="${i}" ${a11y}
                 onclick="handleMyCarrotClick(${i})">
                ${isSwapPicked ? '<span class="swap-badge">SWAP 1</span>' : ''}
                <span class="slot-badge">#${i + 1}</span>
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
    tray.style.display = 'flex';
    tray.innerHTML = `
        <div class="card face-up ${escapeHtml(card.suit)} selected card-flip-in">
            ${renderCardInner(card)}
        </div>
        <div class="drawn-tray-info">
            <div class="drawn-tray-title">Drawn from ${fromDiscard ? 'Discard' : 'Deck'}: ${escapeHtml(card.value)}${getSuitSymbol(card.suit)}</div>
            <div class="drawn-tray-hint">
                ${fromDiscard
                    ? 'Click any of your carrots below to replace it with this card.'
                    : 'Click one of your carrots below to swap, or discard this card.'}
            </div>
            ${!fromDiscard ? '<button type="button" onclick="discardCard()" class="btn secondary small">Discard Drawn Card</button>' : ''}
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

    if (isMyTurn && phase === 'action' && gameState.drawn_source === 'deck') {
        buttons.push(`<button type="button" onclick="discardCard()" class="btn secondary">Discard Drawn Card</button>`);
    }

    if (isMyTurn && phase === 'power' && gameState.pending_power) {
        if (gameState.pending_power === '9' && swapSelections.length > 0) {
            buttons.push(`<button type="button" onclick="resetSwapSelection()" class="btn secondary">Clear Selection</button>`);
        }
        buttons.push(`<button type="button" onclick="skipPower()" class="btn ghost">Skip Power ${escapeHtml(gameState.pending_power)}</button>`);
    }

    if (isMyTurn && phase === 'end_turn') {
        buttons.push(`<button type="button" onclick="endTurn()" class="btn primary">End Turn</button>`);
        if (!gameState.cooked_by_id) {
            buttons.push(`<button type="button" onclick="claimCooked()" class="btn warning">🔥 Carrots are Cooked!</button>`);
        }
    }

    if (gameState.match_open && gameState.discard_pile && (myPlayer?.active_carrot_count || 0) > 0) {
        buttons.push(`
            <button type="button" onclick="toggleSnapMode()" class="btn snap-btn ${snapMode ? 'active-snap' : ''}">
                ${snapMode ? 'Cancel Snap' : `⚡ Snap Match (${escapeHtml(gameState.discard_pile.value)})`}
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

function animateCardFlight(fromRect, toRect, innerHtml, extraClasses, durationMs = 420) {
    if (!fromRect || !toRect || !fromRect.width || !toRect.width) return;
    if (typeof document.createElement !== 'function' || !document.body) return;

    const flyer = document.createElement('div');
    flyer.className = `card flying-card ${extraClasses}`;
    flyer.style.left = `${fromRect.left}px`;
    flyer.style.top = `${fromRect.top}px`;
    flyer.style.width = `${fromRect.width}px`;
    flyer.style.height = `${fromRect.height}px`;
    flyer.style.transform = 'translate3d(0, 0, 0) scale(1)';
    flyer.innerHTML = innerHtml || '';
    document.body.appendChild(flyer);

    const dx = (toRect.left + toRect.width / 2) - (fromRect.left + fromRect.width / 2);
    const dy = (toRect.top + toRect.height / 2) - (fromRect.top + fromRect.height / 2);
    const scaleX = toRect.width / fromRect.width;
    const scaleY = toRect.height / fromRect.height;

    const startFlight = () => {
        flyer.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${scaleX}, ${scaleY})`;
    };
    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => window.requestAnimationFrame(startFlight));
    } else {
        setTimeout(startFlight, 16);
    }

    setTimeout(() => {
        flyer.remove();
    }, durationMs + 60);
}

function pulseElement(el, className, durationMs = 360) {
    if (!el || !el.classList) return;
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
                document.querySelectorAll('#my-carrots .card').forEach((el, i) => {
                    el.style.setProperty('--deal-order', i);
                    pulseElement(el, 'card-deal-in', 550);
                });
                pulseElement(discardEl, 'card-land', 320);
            } else if (entry.type === 'draw') {
                const targetRect = entry.actor_id === playerId ? postRects.drawn : actorCardRect;
                animateCardFlight(deckRect, targetRect, '', 'card-back');
            } else if (entry.type === 'draw_discard' && entry.card) {
                const targetRect = entry.actor_id === playerId ? postRects.drawn : actorCardRect;
                animateCardFlight(discardPre, targetRect, renderCardInner(entry.card), `face-up ${escapeHtml(entry.card.suit)}`);
            } else if (entry.type === 'discard' && entry.card) {
                const fromRect = entry.actor_id === playerId ? (preRects.drawn || deckRect) : actorCardRect;
                animateCardFlight(fromRect, discardPost, renderCardInner(entry.card), `face-up ${escapeHtml(entry.card.suit)}`);
                pulseElement(discardEl, 'card-land', 340);
            } else if (entry.type === 'replace' && entry.card && hl) {
                const slotKey = `${hl.player_id}:${hl.carrot_index}`;
                const slotRect = preRects.slots[slotKey] || postRects.slots[slotKey];
                animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${escapeHtml(entry.card.suit)}`);
                pulseElement(discardEl, 'card-land', 340);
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
                animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${escapeHtml(entry.card.suit)}`);
                pulseElement(discardEl, 'card-land', 340);
            } else if (entry.type === 'match_miss' && hl) {
                const slotKey = `${hl.player_id}:${hl.carrot_index}`;
                const slotRect = preRects.slots[slotKey] || postRects.slots[slotKey];
                const slotEl = document.querySelector(`.card[data-player-id="${hl.player_id}"][data-carrot-index="${hl.carrot_index}"]`);
                if (entry.card && slotRect) {
                    animateCardFlight(slotRect, discardPost, renderCardInner(entry.card), `face-up ${escapeHtml(entry.card.suit)}`);
                    pulseElement(discardEl, 'card-land', 340);
                }
                pulseElement(slotEl, 'card-shake', 460);
                const toRect = postRects.slots[slotKey] || postRects.opponents[hl.player_id] || slotEl?.getBoundingClientRect?.();
                animateCardFlight(deckRect, toRect, '', 'card-back');
            }
        }, idx * 220);
    });
}

async function acknowledgePeek() {
    const myPlayer = gameState?.players?.find(p => p.id === playerId);
    const hasServerPeeks = myPlayer?.carrots?.some(c => c.peeking);
    if (!hasServerPeeks) {
        clearTempPeek(true);
        return;
    }
    try {
        clearTempPeek(false);
        await apiCall('/acknowledge-peek/', 'POST', { player_id: playerId });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function drawFromDeck() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    clearTempPeek(false);
    try {
        await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'deck' });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function drawFromDiscard() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    if (!gameState.discard_pile) return;
    clearTempPeek(false);
    try {
        await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'discard' });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function discardCard() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'action') {
        return;
    }
    try {
        await apiCall('/discard-card/', 'POST', { player_id: playerId, hand_card_index: 0 });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function toggleSnapMode() {
    if (!gameState?.match_open) return;
    const myPlayer = gameState.players.find(p => p.id === playerId);
    if (!myPlayer || myPlayer.is_spectator || (myPlayer.active_carrot_count || 0) <= 0) return;
    snapMode = !snapMode;
    lastBoardRenderKey = '';
    updateUI();
}

function handleBoardSwapClick(targetPlayerId, carrotIndex) {
    const existingIdx = swapSelections.findIndex(
        s => s.playerId === targetPlayerId && s.carrotIndex === carrotIndex
    );
    if (existingIdx !== -1) {
        swapSelections.splice(existingIdx, 1);
        lastBoardRenderKey = '';
        updateUI();
        return;
    }

    const p = gameState.players.find(pl => pl.id === targetPlayerId);
    swapSelections.push({
        playerId: targetPlayerId,
        playerName: p ? p.name : `Player ${targetPlayerId}`,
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
    if (snapMode && gameState.match_open) {
        await executeMatch(carrotIndex);
        return;
    }

    if (gameState.current_player_id !== playerId) return;

    if (gameState.turn_phase === 'action') {
        const myPlayer = gameState.players.find(p => p.id === playerId);
        const placedCard = myPlayer?.hand?.[0] || null;
        try {
            await apiCall('/replace-carrot/', 'POST', {
                player_id: playerId,
                hand_card_index: 0,
                carrot_index: carrotIndex,
            });
            if (placedCard) {
                playerSeenSlots[carrotIndex] = placedCard;
            }
            await refreshGameState(true);
        } catch (error) {
            showToast(error.message, 'error');
        }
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
    if (gameState.current_player_id !== playerId || gameState.turn_phase !== 'power') return;

    if (gameState.pending_power === '8') {
        await usePowerEight(targetPlayerId, carrotIndex);
    } else if (gameState.pending_power === '9') {
        handleBoardSwapClick(targetPlayerId, carrotIndex);
    }
}

async function executeMatch(carrotIndex) {
    snapMode = false;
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
            showToast(`⚡ Matched ${cardText}! Shed carrot #${carrotIndex + 1} — keep snapping if you have another!`, 'success');
        } else {
            const stats = loadCareerStats();
            stats.snapMisses += 1;
            saveCareerStats(stats);
            delete playerSeenSlots[carrotIndex];
            showToast(`❌ Flipped ${cardText} — didn't match! Discarded + ${result.penalties_added} penalty carrot(s). Snapping closed.`, 'error');
        }
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
        await refreshGameState(true);
    }
}

async function usePowerSeven(carrotIndex) {
    try {
        const result = await apiCall('/use-power/', 'POST', {
            player_id: playerId,
            power: '7',
            target_carrot_index: carrotIndex,
        });
        if (result.carrot) {
            playerSeenSlots[carrotIndex] = result.carrot;
            setTempPeek(playerId, carrotIndex, result.carrot, 'PEEK', false);
        }
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function usePowerEight(targetPlayerId, carrotIndex) {
    try {
        const result = await apiCall('/use-power/', 'POST', {
            player_id: playerId,
            power: '8',
            target_player_id: targetPlayerId,
            target_carrot_index: carrotIndex,
        });
        if (result.carrot) {
            setTempPeek(targetPlayerId, carrotIndex, result.carrot, 'PEEK', false);
        }
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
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
}

async function skipPower() {
    swapSelections = [];
    lastBoardRenderKey = '';
    try {
        await apiCall('/skip-power/', 'POST', { player_id: playerId });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function endTurn() {
    clearTempPeek(false);
    try {
        await apiCall('/end-turn/', 'POST', { player_id: playerId });
        await refreshGameState(true);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function claimCooked() {
    clearTempPeek(false);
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
}

async function showGameOver() {
    stopAiTimer();
    stopReactiveAiTimer();
    stopTurnTimer();
    clearTempPeek(false);
    try {
        const result = await apiCall(`/scores/${roomCode}/`);
        const winners = result.scores.filter(s => s.is_winner);
        const titleEl = document.getElementById('gameover-title');
        const subEl = document.getElementById('gameover-subtitle');
        const matchBanner = document.getElementById('match-banner');
        const historyEl = document.getElementById('round-history');

        const roundKey = `${roomCode}:${result.round_number || 1}`;
        const myEntry = result.scores.find(s => s.player_id === playerId);
        if (myEntry && recordedRoundKey !== roundKey) {
            recordedRoundKey = roundKey;
            const stats = loadCareerStats();
            stats.roundsPlayed += 1;
            if (myEntry.is_winner) stats.roundsWon += 1;
            if (stats.bestScore === null || myEntry.score < stats.bestScore) {
                stats.bestScore = myEntry.score;
            }
            const redKings = (myEntry.carrots || []).filter(
                c => c.card && c.card.value === 'K' && (c.card.suit === 'hearts' || c.card.suit === 'diamonds')
            ).length;
            stats.redKings += redKings;
            saveCareerStats(stats);
        }

        const didWin = winners.some(w => w.player_id === playerId)
            || (result.match_over && result.match_winner_ids?.includes(playerId));
        if (didWin) {
            SoundFX.win();
            launchConfetti();
        }

        titleEl.textContent = result.match_over
            ? `Match Complete after Round ${result.round_number || 1}!`
            : `Round ${result.round_number || 1} Complete!`;
        if (winners.length === 1) {
            subEl.textContent = `🏆 ${winners[0].name} wins the round with ${winners[0].score} points!`;
        } else if (winners.length > 1) {
            subEl.textContent = `🏆 Tie between ${winners.map(w => w.name).join(' & ')} (${winners[0].score} pts)!`;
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
        scoresList.innerHTML = result.scores.map(s => `
            <div class="score-item ${s.is_winner ? 'winner' : ''}">
                <div class="score-item-top">
                    <span>
                        ${s.is_winner ? '🏆 ' : ''}${s.is_ai ? '🤖 ' : ''}${escapeHtml(s.name)}
                        ${s.has_claimed_cooked ? ' 🔥' : ''}
                        ${s.wins > 0 ? `<span class="badge" style="margin-left: 6px;">Wins: ${s.wins}</span>` : ''}
                    </span>
                    <span>${s.score} pts${(result.target_score || 0) > 0 || (result.round_number || 1) > 1 ? ` <small style="color:var(--text-muted);font-weight:500;">(Total: ${s.total_score ?? s.score})</small>` : ''}</span>
                </div>
                ${s.carrots ? `
                    <div class="score-cards-row">
                        ${s.carrots.map(c => {
                            if (!c.card) {
                                return `<div class="score-card-chip"><div class="card empty-slot">—</div><span class="score-pts">0</span></div>`;
                            }
                            const isRedKing = c.card.value === 'K' && (c.card.suit === 'hearts' || c.card.suit === 'diamonds');
                            return `
                                <div class="score-card-chip">
                                    <div class="card face-up ${escapeHtml(c.card.suit)}">${renderCardInner(c.card)}</div>
                                    <span class="score-pts ${isRedKing ? 'red-king' : ''}">${c.points} pt${Math.abs(c.points) === 1 ? '' : 's'}</span>
                                </div>
                            `;
                        }).join('')}
                    </div>
                ` : ''}
            </div>
        `).join('');

        if (historyEl) {
            const history = result.round_history || [];
            if (history.length > 0) {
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

        const playAgainBtn = document.getElementById('play-again-btn');
        const waitMsg = document.getElementById('play-again-wait-msg');
        if (playAgainBtn && waitMsg) {
            playAgainBtn.style.display = isHost ? 'inline-flex' : 'none';
            playAgainBtn.textContent = result.match_over ? 'Start New Match' : 'Play Next Round';
            waitMsg.style.display = isHost ? 'none' : 'block';
        }

        showScreen('gameover-screen');
    } catch (error) {
        console.error('Error loading scores:', error);
    }
}

function backToLobby() {
    stopPolling();
    stopAiTimer();
    stopReactiveAiTimer();
    stopTurnTimer();
    aiStepInFlight = false;
    clearTempPeek(false);
    clearSession();
    playerId = null;
    playerToken = null;
    roomCode = null;
    isHost = false;
    gameState = null;
    currentEtag = null;
    timedOutTurnKey = null;
    snapMode = false;
    swapSelections = [];
    lastSeenLogId = 0;
    lastSeenMemoryLogId = 0;
    lastSoundLogId = 0;
    lastAnimatedLogId = 0;
    lastReactionId = 0;
    playerSeenSlots = {};
    recordedRoundKey = null;
    lastBoardRenderKey = '';
    lastTurnPlayerId = null;
    const qrImg = document.getElementById('room-qr-img');
    if (qrImg) {
        qrImg.removeAttribute('src');
        qrImg.dataset.code = '';
        qrImg.classList.remove('loaded');
    }
    syncPreferenceButtons();

    showScreen('lobby-screen');
}

function openRulesModal() {
    document.getElementById('rules-modal').style.display = 'flex';
}

function closeRulesModal() {
    document.getElementById('rules-modal').style.display = 'none';
}

function handleGlobalKeydown(e) {
    if (e.key === 'Escape') {
        closeRulesModal();
        closeStatsModal();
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

    if (e.key === '?') {
        e.preventDefault();
        openRulesModal();
        return;
    }

    if (!gameState || gameState.state !== 'playing') return;
    const myPlayer = gameState.players.find(p => p.id === playerId);
    if (!myPlayer || myPlayer.is_spectator) return;

    const k = e.key.toLowerCase();
    const isMyTurn = gameState.current_player_id === playerId;
    const phase = gameState.turn_phase;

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
    } else if (/^[1-8]$/.test(k)) {
        const idx = Number(k) - 1;
        if (idx < (myPlayer.carrots?.length || 0)) {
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

    nameInput?.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            if (codeInput?.value.trim()) joinRoom();
            else if (activeLobbyTab === 'solo') createSoloGame();
            else createRoom();
        }
    });
    codeInput?.addEventListener('keydown', e => {
        if (e.key === 'Enter') joinRoom();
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
