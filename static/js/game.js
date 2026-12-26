let playerId = null;
let playerToken = null;
let roomCode = null;
let isHost = false;
let gameState = null;
let pollTimer = null;
let aiStepTimer = null;
let aiScheduledForPlayerId = null;
let aiStepInFlight = false;
let snapMode = false;
let powerModalDismissed = false;
let swapSelections = [];
let lastSeenLogId = 0;
let activeLobbyTab = 'solo';
let soloNumBots = 2;
let soloDifficulty = 'medium';

const API_BASE = '/api';
const STORAGE_PREFIX = 'carrots_';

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
        throw new Error(result.error || 'API error');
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
    aiScheduledForPlayerId = null;
}

function maybeScheduleAiStep() {
    if (!gameState || gameState.state !== 'playing' || snapMode) {
        stopAiTimer();
        return;
    }
    const current = gameState.players.find(p => p.id === gameState.current_player_id);
    if (!current || !current.is_ai) {
        stopAiTimer();
        return;
    }
    if (aiStepInFlight) {
        return;
    }
    if (aiStepTimer && aiScheduledForPlayerId === current.id) {
        return;
    }
    if (aiStepTimer && aiScheduledForPlayerId !== current.id) {
        stopAiTimer();
    }
    const delay = gameState.match_open ? 1600 : 900;
    const expectedId = current.id;
    aiScheduledForPlayerId = expectedId;
    aiStepTimer = setTimeout(() => {
        aiStepTimer = null;
        aiScheduledForPlayerId = null;
        triggerAiStep(expectedId);
    }, delay);
}

async function triggerAiStep(expectedPlayerId) {
    if (aiStepInFlight || !roomCode || !playerId) return;
    aiStepInFlight = true;
    aiScheduledForPlayerId = null;
    try {
        await apiCall('/ai-step/', 'POST', {
            player_id: playerId,
            expected_player_id: expectedPlayerId,
        });
        await refreshGameState();
    } catch (error) {
        console.error('AI step error:', error);
    } finally {
        aiStepInFlight = false;
        maybeScheduleAiStep();
    }
}

function schedulePoll(delayMs = 2000) {
    stopPolling();
    if (!roomCode) return;
    pollTimer = setTimeout(async () => {
        await refreshGameState();
        const delay = gameState?.state === 'finished' ? 3000 : 2000;
        schedulePoll(delay);
    }, delayMs);
}

async function refreshGameState() {
    if (!roomCode) return;
    try {
        const query = playerId ? `?player_id=${playerId}` : '';
        const state = await apiCall(`/game-state/${roomCode}/${query}`);
        const prevState = gameState?.state;
        const prevRound = gameState?.round_number;
        const prevPower = gameState?.pending_power;

        gameState = state;

        if (state.turn_phase !== 'power' || state.pending_power !== prevPower) {
            powerModalDismissed = false;
        }
        if (!state.match_open) {
            snapMode = false;
        }

        const myPlayer = state.players.find(p => p.id === playerId);
        if (myPlayer) {
            isHost = myPlayer.position === 0;
        }

        if (state.state === 'playing' && (prevState === 'finished' || (prevRound && state.round_number !== prevRound))) {
            showScreen('game-screen');
        }

        updateUI();

        if (state.state === 'finished' && prevState !== 'finished') {
            await showGameOver();
        }
    } catch (error) {
        console.error('Poll error:', error);
    }
}

async function tryReconnect() {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room');
    if (urlRoom) {
        switchLobbyTab('multi');
        const codeInput = document.getElementById('room-code-input');
        if (codeInput) codeInput.value = urlRoom.trim().toUpperCase().slice(0, 6);
    }

    const session = loadSession();
    if (!session) return false;

    if (urlRoom && urlRoom.trim().toUpperCase() !== session.roomCode) {
        return false;
    }

    playerId = session.playerId;
    playerToken = session.playerToken;
    roomCode = session.roomCode;
    isHost = session.isHost;

    try {
        const state = await apiCall(`/game-state/${roomCode}/?player_id=${playerId}`);
        const me = state.players.find(p => p.id === playerId);
        if (!me) {
            throw new Error('Player no longer in room');
        }
        isHost = me.position === 0;
        gameState = state;
        saveSession();

        if (state.state === 'waiting') {
            showWaitingScreen();
        } else if (state.state === 'playing') {
            showScreen('game-screen');
            updateUI();
        } else if (state.state === 'finished') {
            await showGameOver();
        }
        schedulePoll(2000);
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

async function createSoloGame() {
    const name = document.getElementById('player-name').value.trim();
    if (!name) {
        showToast('Please enter your name', 'error');
        return;
    }

    try {
        const result = await apiCall('/create-solo-game/', 'POST', {
            name,
            num_bots: soloNumBots,
            difficulty: soloDifficulty,
        });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = true;
        lastSeenLogId = 0;

        saveSession();
        await refreshGameState();
        showScreen('game-screen');
        schedulePoll(2000);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function addBot() {
    const select = document.getElementById('bot-difficulty-select');
    const difficulty = select ? select.value : 'medium';
    try {
        await apiCall('/add-bot/', 'POST', { player_id: playerId, difficulty });
        await refreshGameState();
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
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function createRoom() {
    const name = document.getElementById('player-name').value.trim();
    if (!name) {
        showToast('Please enter your name', 'error');
        return;
    }

    try {
        const result = await apiCall('/create-room/', 'POST', { name });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = true;
        lastSeenLogId = 0;

        saveSession();
        await refreshGameState();
        showWaitingScreen();
        schedulePoll(2000);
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

    try {
        const result = await apiCall('/join-room/', 'POST', { name, room_code: code });
        playerId = result.player_id;
        playerToken = result.player_token;
        roomCode = result.room_code;
        isHost = false;
        lastSeenLogId = 0;

        saveSession();
        await refreshGameState();
        showWaitingScreen();
        schedulePoll(2000);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function startGame() {
    try {
        await apiCall('/start-game/', 'POST', { player_id: playerId });
        await refreshGameState();
        showScreen('game-screen');
        schedulePoll(2000);
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function playAgain() {
    try {
        await apiCall('/play-again/', 'POST', { player_id: playerId });
        powerModalDismissed = false;
        snapMode = false;
        lastSeenLogId = 0;
        await refreshGameState();
        showScreen('game-screen');
        schedulePoll(2000);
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
    const botControls = document.getElementById('bot-controls');
    const addBotBtn = document.getElementById('add-bot-btn');

    if (countBadge) {
        countBadge.textContent = `${gameState.players.length} / 8`;
    }
    if (startBtn && isHost) {
        startBtn.style.display = 'inline-flex';
        startBtn.disabled = gameState.players.length < 2;
        startBtn.textContent = gameState.players.length < 2
            ? 'Need at least 2 players...'
            : 'Start Game';
    }
    if (botControls) {
        botControls.style.display = isHost ? 'flex' : 'none';
    }
    if (addBotBtn) {
        addBotBtn.disabled = gameState.players.length >= 8;
    }

    playersList.innerHTML = gameState.players.map(p => `
        <div class="player-item">
            <div class="player-item-left">
                <div class="position">${p.position + 1}</div>
                <span>${p.is_ai ? '🤖 ' : ''}${escapeHtml(p.name)}${p.id === playerId ? ' (you)' : ''}</span>
            </div>
            <div>
                ${p.position === 0 ? '<span class="host-tag">HOST</span>' : ''}
                ${p.is_ai ? `<span class="bot-tag">${escapeHtml(p.ai_difficulty || 'medium')}</span>` : ''}
                ${isHost && p.is_ai ? `<button type="button" class="remove-bot-btn" onclick="removeBot(${p.id})">✕</button>` : ''}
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

function updateGameBoard() {
    const myPlayer = gameState.players.find(p => p.id === playerId);
    const currentPlayer = gameState.players.find(p => p.id === gameState.current_player_id);
    const isMyTurn = gameState.current_player_id === playerId;
    const phase = gameState.turn_phase;
    const highlights = getRecentHighlights();

    document.getElementById('game-room-code').textContent = roomCode;
    document.getElementById('round-number').textContent = gameState.round_number || 1;
    document.getElementById('deck-count').textContent = gameState.deck_count;
    document.getElementById('deck-pile-count').textContent = gameState.deck_count;

    const turnIndicator = document.getElementById('turn-indicator');
    if (isMyTurn) {
        turnIndicator.textContent = 'Your Turn!';
        turnIndicator.className = 'turn-indicator my-turn';
    } else {
        turnIndicator.textContent = `${currentPlayer ? currentPlayer.name : 'Someone'}'s Turn`;
        turnIndicator.className = 'turn-indicator';
    }

    const cookedBanner = document.getElementById('cooked-banner');
    if (gameState.cooked_by_id) {
        const chef = gameState.players.find(p => p.id === gameState.cooked_by_id);
        cookedBanner.textContent = `🔥 ${chef ? chef.name : 'Someone'} claimed their carrots are COOKED! Final round in progress!`;
        cookedBanner.style.display = 'block';
    } else {
        cookedBanner.style.display = 'none';
    }

    updatePhaseBanner(isMyTurn, phase, currentPlayer);

    const deckPile = document.getElementById('deck-pile');
    deckPile.className = `card card-back deck-card ${isMyTurn && phase === 'draw' ? 'draw-ready interactive' : ''}`;

    const discardPile = document.getElementById('discard-pile');
    if (gameState.discard_pile) {
        const card = gameState.discard_pile;
        const canDrawDiscard = isMyTurn && phase === 'draw' && (myPlayer?.active_carrot_count || 0) > 0;
        discardPile.className = `card face-up ${escapeHtml(card.suit)} discard-card ${canDrawDiscard ? 'draw-ready interactive' : ''}`;
        discardPile.innerHTML = renderCardInner(card);
    } else {
        discardPile.className = 'card discard-card empty-slot';
        discardPile.innerHTML = '<span>Empty</span>';
    }

    updateOpponents(highlights);
    updateMyCarrots(myPlayer, isMyTurn, phase, highlights);
    updateDrawnTray(myPlayer, isMyTurn, phase);
    updateActionButtons(myPlayer, isMyTurn, phase);
    updateActionLog();

    const modal = document.getElementById('power-modal');
    if (isMyTurn && phase === 'power' && gameState.pending_power && !powerModalDismissed) {
        const alreadyOpen = (
            modal.style.display === 'flex' &&
            modal.dataset.mode === 'pending-power' &&
            modal.dataset.power === gameState.pending_power
        );
        if (!alreadyOpen) {
            openPendingPowerModal();
        }
    } else if (!isMyTurn || phase !== 'power') {
        if (modal.dataset.mode === 'pending-power') {
            closePowerModal();
        }
    }

    maybeScheduleAiStep();
}

function updatePhaseBanner(isMyTurn, phase, currentPlayer) {
    const banner = document.getElementById('phase-banner');
    if (snapMode) {
        banner.className = 'phase-banner snap-active';
        banner.textContent = '⚡ Snap Match active — click one of YOUR carrots with the same rank as the top discard (or click Cancel Snap).';
        return;
    }

    if (isMyTurn) {
        banner.className = 'phase-banner my-action';
        if (phase === 'draw') {
            banner.textContent = 'Step 1: Draw a card from the Deck or take the top Discard card.';
        } else if (phase === 'action') {
            if (gameState.drawn_source === 'discard') {
                banner.textContent = 'Step 2: You took from Discard — click one of your carrots below to replace it.';
            } else {
                banner.textContent = 'Step 2: Click one of your carrots below to replace it, or Discard your drawn card.';
            }
        } else if (phase === 'power') {
            banner.textContent = `Power ${gameState.pending_power}: Use your card power or Skip Power.`;
        } else if (phase === 'end_turn') {
            banner.textContent = 'End of turn: Click End Turn, or call "Carrots are Cooked!" to start the final round.';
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

function updateOpponents(highlights) {
    const opponentsArea = document.getElementById('opponents-area');
    const opponents = gameState.players.filter(p => p.id !== playerId);

    opponentsArea.innerHTML = opponents.map(p => {
        const isTheirTurn = gameState.current_player_id === p.id;
        const gridClass = p.carrots.length > 4 ? 'carrots-grid wide' : 'carrots-grid';
        const winsBadge = p.wins > 0 ? `<span class="badge">🏆 ${p.wins}</span>` : '';
        const cookedIcon = p.has_claimed_cooked ? ' 🔥' : '';

        return `
            <div class="opponent ${isTheirTurn ? 'active-turn' : ''}" data-player-id="${p.id}">
                <div class="opponent-header">
                    <span class="opponent-name">${p.is_ai ? '🤖 ' : ''}${escapeHtml(p.name)}${cookedIcon}</span>
                    ${winsBadge}
                </div>
                <div class="${gridClass}">
                    ${p.carrots.map((c, i) => {
                        const hl = highlights.has(`${p.id}:${i}`) ? 'recent-highlight' : '';
                        if (c.empty) {
                            return `<div class="card empty-slot ${hl}">—</div>`;
                        }
                        if (c.card) {
                            return `<div class="card face-up ${escapeHtml(c.card.suit)} ${hl}">${renderCardInner(c.card)}</div>`;
                        }
                        return `<div class="card card-back ${hl}"><span class="slot-badge">#${i + 1}</span></div>`;
                    }).join('')}
                </div>
                <div class="opponent-meta">
                    <span>Carrots: ${p.active_carrot_count}</span>
                    <span>${p.hand_count > 0 ? 'Holding card' : (isTheirTurn ? (p.is_ai ? 'AI thinking...' : 'Thinking...') : '')}</span>
                </div>
            </div>
        `;
    }).join('');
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

    const canReplace = isMyTurn && phase === 'action' && (myPlayer.hand?.length || 0) > 0;
    const canMatch = snapMode && gameState.match_open;

    const hasPeeks = myPlayer.carrots.some(c => c.peeking);
    const ackBtn = document.getElementById('ack-peek-btn');
    if (ackBtn) {
        ackBtn.style.display = hasPeeks ? 'inline-flex' : 'none';
    }

    const scoreHint = document.getElementById('my-score-hint');
    if (scoreHint) {
        scoreHint.textContent = `(${myPlayer.active_carrot_count} remaining${myPlayer.wins > 0 ? ` · 🏆 ${myPlayer.wins}` : ''})`;
    }

    grid.innerHTML = myPlayer.carrots.map((c, i) => {
        const hl = highlights.has(`${myPlayer.id}:${i}`) ? 'recent-highlight' : '';
        if (c.empty) {
            return `<div class="card empty-slot ${hl}" data-carrot-index="${i}">Cleared</div>`;
        }

        let extraClass = '';
        if (canMatch) {
            extraClass = 'selectable-match interactive';
        } else if (canReplace) {
            extraClass = 'selectable-replace interactive';
        }

        if (c.card) {
            return `
                <div class="card face-up ${escapeHtml(c.card.suit)} ${extraClass} ${hl}"
                     data-carrot-index="${i}"
                     onclick="handleMyCarrotClick(${i})">
                    ${c.peeking ? '<span class="peek-badge">PEEK</span>' : ''}
                    ${renderCardInner(c.card)}
                    <span class="slot-badge">#${i + 1}</span>
                </div>
            `;
        }

        return `
            <div class="card card-back ${extraClass} ${hl}"
                 data-carrot-index="${i}"
                 onclick="handleMyCarrotClick(${i})">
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
        <div class="card face-up ${escapeHtml(card.suit)} selected">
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

function updateActionButtons(myPlayer, isMyTurn, phase) {
    const container = document.getElementById('action-buttons');
    const buttons = [];

    if (isMyTurn && phase === 'action' && gameState.drawn_source === 'deck') {
        buttons.push(`<button type="button" onclick="discardCard()" class="btn secondary">Discard Drawn Card</button>`);
    }

    if (isMyTurn && phase === 'power' && gameState.pending_power) {
        buttons.push(`<button type="button" onclick="reopenPendingPower()" class="btn primary">Use Power ${escapeHtml(gameState.pending_power)}</button>`);
        buttons.push(`<button type="button" onclick="skipPower()" class="btn ghost">Skip Power</button>`);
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

function updateActionLog() {
    const list = document.getElementById('action-log');
    if (!list) return;
    const entries = gameState?.action_log || [];
    const reversed = [...entries].reverse();
    list.innerHTML = reversed.map(e => `<li>${escapeHtml(e.message)}</li>`).join('');

    if (entries.length) {
        const latest = entries[entries.length - 1];
        if (latest.id > lastSeenLogId) {
            lastSeenLogId = latest.id;
        }
    }
}

async function acknowledgePeek() {
    try {
        await apiCall('/acknowledge-peek/', 'POST', { player_id: playerId });
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function drawFromDeck() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    try {
        await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'deck' });
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function drawFromDiscard() {
    if (!gameState || gameState.current_player_id !== playerId || gameState.turn_phase !== 'draw') {
        return;
    }
    if (!gameState.discard_pile) return;
    try {
        await apiCall('/draw-card/', 'POST', { player_id: playerId, source: 'discard' });
        await refreshGameState();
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
        powerModalDismissed = false;
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function toggleSnapMode() {
    if (!gameState?.match_open) return;
    snapMode = !snapMode;
    updateUI();
}

async function handleMyCarrotClick(carrotIndex) {
    if (snapMode && gameState?.match_open) {
        await executeMatch(carrotIndex);
        return;
    }

    if (gameState?.current_player_id === playerId && gameState?.turn_phase === 'action') {
        try {
            await apiCall('/replace-carrot/', 'POST', {
                player_id: playerId,
                hand_card_index: 0,
                carrot_index: carrotIndex,
            });
            powerModalDismissed = false;
            await refreshGameState();
        } catch (error) {
            showToast(error.message, 'error');
        }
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
            showToast(`⚡ Matched ${cardText}! You shed carrot #${carrotIndex + 1}.`, 'success');
        } else {
            showToast(`❌ Flipped ${cardText} — no match! +${result.penalties_added} penalty carrot(s).`, 'error');
        }
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
        await refreshGameState();
    }
}

function reopenPendingPower() {
    powerModalDismissed = false;
    openPendingPowerModal();
}

function openPendingPowerModal() {
    const power = gameState?.pending_power;
    if (!power) return;

    if (power === '7') showPowerSevenModal();
    else if (power === '8') showPowerEightModal();
    else if (power === '9') showPowerNineModal();
}

function showPowerSevenModal() {
    const modal = document.getElementById('power-modal');
    const title = document.getElementById('power-modal-title');
    const body = document.getElementById('power-modal-body');
    const actions = document.getElementById('power-modal-actions');

    const myPlayer = gameState.players.find(p => p.id === playerId);
    modal.dataset.mode = 'pending-power';
    modal.dataset.power = '7';
    title.textContent = 'Power 7 — Peek at Your Carrot';
    body.innerHTML = (!myPlayer || myPlayer.active_carrot_count === 0)
        ? `<p style="text-align: center; color: var(--text-muted);">No carrots left to peek — click Skip Power.</p>`
        : `
            <p style="text-align: center; color: var(--text-muted); margin-bottom: 14px;">Select one of your carrots to privately peek at:</p>
            <div class="target-carrots-row" style="justify-content: center;">
                ${myPlayer.carrots.map((c, i) => c.empty ? '' : `
                    <div class="card card-back mini-card interactive" onclick="usePowerSeven(${i})">
                        <span class="slot-badge">#${i + 1}</span>
                    </div>
                `).join('')}
            </div>
        `;
    actions.innerHTML = `
        <button type="button" onclick="skipPower()" class="btn ghost">Skip Power</button>
        <button type="button" onclick="dismissPowerModal()" class="btn secondary">Minimize</button>
    `;
    modal.style.display = 'flex';
}

async function usePowerSeven(carrotIndex) {
    try {
        const result = await apiCall('/use-power/', 'POST', {
            player_id: playerId,
            power: '7',
            target_carrot_index: carrotIndex,
        });
        powerModalDismissed = false;
        showPowerRevealModal('Power 7 — Private Peek', `Your carrot #${carrotIndex + 1} is:`, result.carrot);
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function showPowerEightModal() {
    const modal = document.getElementById('power-modal');
    const title = document.getElementById('power-modal-title');
    const body = document.getElementById('power-modal-body');
    const actions = document.getElementById('power-modal-actions');

    const opponents = gameState.players.filter(p => p.id !== playerId && p.active_carrot_count > 0);
    modal.dataset.mode = 'pending-power';
    modal.dataset.power = '8';
    title.textContent = "Power 8 — Peek at Opponent's Carrot";
    body.innerHTML = opponents.length === 0
        ? `<p style="text-align: center; color: var(--text-muted);">No opponent carrots available to peek.</p>`
        : `
            <p style="text-align: center; color: var(--text-muted); margin-bottom: 10px;">Select an opponent's carrot to privately inspect:</p>
            ${opponents.map(p => `
                <div class="target-option">
                    <strong>${escapeHtml(p.name)}</strong>
                    <div class="target-carrots-row">
                        ${p.carrots.map((c, i) => c.empty ? '' : `
                            <div class="card card-back mini-card interactive" onclick="usePowerEight(${p.id}, ${i})">
                                <span class="slot-badge">#${i + 1}</span>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `).join('')}
        `;
    actions.innerHTML = `
        <button type="button" onclick="skipPower()" class="btn ghost">Skip Power</button>
        <button type="button" onclick="dismissPowerModal()" class="btn secondary">Minimize</button>
    `;
    modal.style.display = 'flex';
}

async function usePowerEight(targetPlayerId, carrotIndex) {
    try {
        const target = gameState.players.find(p => p.id === targetPlayerId);
        const result = await apiCall('/use-power/', 'POST', {
            player_id: playerId,
            power: '8',
            target_player_id: targetPlayerId,
            target_carrot_index: carrotIndex,
        });
        powerModalDismissed = false;
        showPowerRevealModal(
            'Power 8 — Private Peek',
            `${target ? target.name : 'Opponent'}'s carrot #${carrotIndex + 1} is:`,
            result.carrot
        );
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function showPowerNineModal() {
    swapSelections = [];
    const modal = document.getElementById('power-modal');
    const title = document.getElementById('power-modal-title');
    const body = document.getElementById('power-modal-body');
    const actions = document.getElementById('power-modal-actions');

    const totalCarrots = gameState.players.reduce((sum, p) => sum + (p.active_carrot_count || 0), 0);
    modal.dataset.mode = 'pending-power';
    modal.dataset.power = '9';
    title.textContent = 'Power 9 — Blind Swap Two Carrots';
    if (totalCarrots < 2) {
        body.innerHTML = `<p style="text-align: center; color: var(--text-muted);">Fewer than 2 carrots on the table — click Skip Power.</p>`;
        actions.innerHTML = `
            <button type="button" onclick="skipPower()" class="btn ghost">Skip Power</button>
            <button type="button" onclick="dismissPowerModal()" class="btn secondary">Minimize</button>
        `;
        modal.style.display = 'flex';
        return;
    }

    body.innerHTML = `
        <p style="text-align: center; color: var(--text-muted); margin-bottom: 10px;">Pick any two carrots on the table to swap without looking:</p>
        <div id="swap-summary" class="target-option" style="text-align: center;">Pick first carrot...</div>
        <div id="all-carrots"></div>
    `;
    actions.innerHTML = `
        <button type="button" onclick="resetSwapSelection()" class="btn ghost">Clear Selection</button>
        <button type="button" onclick="skipPower()" class="btn ghost">Skip Power</button>
        <button type="button" onclick="dismissPowerModal()" class="btn secondary">Minimize</button>
    `;
    renderAllCarrotsForSwap();
    modal.style.display = 'flex';
}

function renderAllCarrotsForSwap() {
    const container = document.getElementById('all-carrots');
    const summary = document.getElementById('swap-summary');
    if (!container) return;

    if (summary) {
        if (swapSelections.length === 0) {
            summary.textContent = 'Pick first carrot...';
        } else {
            const s = swapSelections[0];
            summary.innerHTML = `Selected <strong>${escapeHtml(s.playerName)} #${s.carrotIndex + 1}</strong> — now pick second carrot...`;
        }
    }

    container.innerHTML = gameState.players
        .filter(p => p.active_carrot_count > 0)
        .map(p => `
            <div class="target-option">
                <strong>${escapeHtml(p.name)}${p.id === playerId ? ' (you)' : ''}</strong>
                <div class="target-carrots-row">
                    ${p.carrots.map((c, i) => {
                        if (c.empty) return '';
                        const isPicked = swapSelections.some(s => s.playerId === p.id && s.carrotIndex === i);
                        return `
                            <div class="card card-back mini-card interactive ${isPicked ? 'selected' : ''}"
                                 onclick="selectSwapCarrot(${p.id}, ${i})">
                                <span class="slot-badge">#${i + 1}</span>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `).join('');
}

function resetSwapSelection() {
    swapSelections = [];
    renderAllCarrotsForSwap();
}

function selectSwapCarrot(selPlayerId, carrotIndex) {
    if (swapSelections.length === 1 && swapSelections[0].playerId === selPlayerId && swapSelections[0].carrotIndex === carrotIndex) {
        resetSwapSelection();
        return;
    }

    const p = gameState.players.find(pl => pl.id === selPlayerId);
    swapSelections.push({
        playerId: selPlayerId,
        playerName: p ? p.name : `Player ${selPlayerId}`,
        carrotIndex,
    });

    if (swapSelections.length === 1) {
        renderAllCarrotsForSwap();
    } else if (swapSelections.length >= 2) {
        executePowerNine();
    }
}

async function executePowerNine() {
    const first = swapSelections[0];
    const second = swapSelections[1];
    closePowerModal();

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
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function showPowerRevealModal(heading, subtitle, carrot) {
    const modal = document.getElementById('power-modal');
    const title = document.getElementById('power-modal-title');
    const body = document.getElementById('power-modal-body');
    const actions = document.getElementById('power-modal-actions');

    modal.dataset.mode = 'reveal';
    modal.dataset.power = '';
    title.textContent = heading;
    body.innerHTML = `
        <p style="text-align: center; color: var(--text-muted); margin-bottom: 14px;">${escapeHtml(subtitle)}</p>
        <div class="card face-up ${escapeHtml(carrot?.suit || '')}" style="margin: 0 auto;">
            ${carrot ? renderCardInner(carrot) : 'Empty'}
        </div>
    `;
    actions.innerHTML = `<button type="button" onclick="closePowerModal()" class="btn primary">Got It</button>`;
    modal.style.display = 'flex';
}

function dismissPowerModal() {
    powerModalDismissed = true;
    closePowerModal();
}

function closePowerModal() {
    const modal = document.getElementById('power-modal');
    modal.style.display = 'none';
    modal.dataset.mode = '';
    modal.dataset.power = '';
    swapSelections = [];
}

async function skipPower() {
    closePowerModal();
    try {
        await apiCall('/skip-power/', 'POST', { player_id: playerId });
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function endTurn() {
    try {
        await apiCall('/end-turn/', 'POST', { player_id: playerId });
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function claimCooked() {
    try {
        await apiCall('/claim-cooked/', 'POST', { player_id: playerId });
        showToast('🔥 You claimed Cooked! Everyone else gets one final turn.', 'info');
        await refreshGameState();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function showGameOver() {
    stopAiTimer();
    closePowerModal();
    try {
        const result = await apiCall(`/scores/${roomCode}/`);
        const winners = result.scores.filter(s => s.is_winner);
        const titleEl = document.getElementById('gameover-title');
        const subEl = document.getElementById('gameover-subtitle');

        titleEl.textContent = `Round ${result.round_number || 1} Complete!`;
        if (winners.length === 1) {
            subEl.textContent = `🏆 ${winners[0].name} wins with ${winners[0].score} points!`;
        } else if (winners.length > 1) {
            subEl.textContent = `🏆 Tie between ${winners.map(w => w.name).join(' & ')} (${winners[0].score} pts)!`;
        } else {
            subEl.textContent = '';
        }

        const scoresList = document.getElementById('final-scores');
        scoresList.innerHTML = result.scores.map(s => `
            <div class="score-item ${s.is_winner ? 'winner' : ''}">
                <div class="score-item-top">
                    <span>
                        ${s.is_winner ? '🏆 ' : ''}${escapeHtml(s.name)}
                        ${s.has_claimed_cooked ? ' 🔥' : ''}
                        ${s.wins > 0 ? `<span class="badge" style="margin-left: 6px;">Wins: ${s.wins}</span>` : ''}
                    </span>
                    <span>${s.score} pts</span>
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

        const playAgainBtn = document.getElementById('play-again-btn');
        const waitMsg = document.getElementById('play-again-wait-msg');
        if (playAgainBtn && waitMsg) {
            playAgainBtn.style.display = isHost ? 'inline-flex' : 'none';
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
    aiStepInFlight = false;
    closePowerModal();
    clearSession();
    playerId = null;
    playerToken = null;
    roomCode = null;
    isHost = false;
    gameState = null;
    snapMode = false;
    powerModalDismissed = false;
    swapSelections = [];
    lastSeenLogId = 0;

    showScreen('lobby-screen');
}

function openRulesModal() {
    document.getElementById('rules-modal').style.display = 'flex';
}

function closeRulesModal() {
    document.getElementById('rules-modal').style.display = 'none';
}

document.addEventListener('DOMContentLoaded', () => {
    const nameInput = document.getElementById('player-name');
    const codeInput = document.getElementById('room-code-input');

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

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            closeRulesModal();
            if (snapMode) {
                snapMode = false;
                updateUI();
            }
            const modal = document.getElementById('power-modal');
            if (modal && modal.style.display === 'flex') {
                if (modal.dataset.mode === 'pending-power') dismissPowerModal();
                else closePowerModal();
            }
        }
    });

    tryReconnect();
});
