from datetime import timedelta
import random

from django.utils import timezone

from .models import Player, Room, create_deck, card_label, card_score


POWER_VALUES = ('7', '8', '9')
MAX_LOG_ENTRIES = 15
ALLOWED_REACTIONS = ('🥕', '🔥', '😱', '👀', '👏', '💀')
MAX_REACTIONS = 8
VALID_STARTING_CARROTS = (4, 6)
VALID_TARGET_SCORES = (0, 50, 100)
VALID_TURN_TIMERS = (0, 20, 30, 45)


def get_active_players(room):
    return list(room.players.filter(is_spectator=False).order_by('position'))


def get_host_player(room):
    host = room.players.filter(is_host=True, is_ai=False).order_by('position').first()
    if host is not None:
        return host
    return room.players.filter(is_ai=False).order_by('position').first()


def is_player_host(room, player):
    if player is None:
        return False
    host = get_host_player(room)
    return host is not None and host.id == player.id


def ensure_host(room):
    room.players.filter(is_ai=True, is_host=True).update(is_host=False)
    humans = list(room.players.filter(is_ai=False).order_by('position'))
    if not humans:
        return None
    flagged = [h for h in humans if h.is_host]
    if len(flagged) == 1:
        return flagged[0]
    host = humans[0]
    for h in humans:
        desired = (h.id == host.id)
        if h.is_host != desired:
            h.is_host = desired
            h.save(update_fields=['is_host'])
    return host


def cleanup_stale_rooms(max_age_hours=48):
    cutoff = timezone.now() - timedelta(hours=max_age_hours)
    deleted, _ = Room.objects.filter(updated_at__lt=cutoff).delete()
    return deleted


def _repack_positions(players_qs):
    for idx, p in enumerate(players_qs.order_by('position', 'id')):
        if p.position != idx:
            p.position = idx
            p.save(update_fields=['position'])


def _copy_ai_memory(ai):
    mem = ai.ai_memory or {}
    own = dict(mem.get('own') or {})
    others = {k: dict(v) for k, v in (mem.get('others') or {}).items()}
    return {'own': own, 'others': others}


def _ai_forget_slot(room, target_player_id, slot_index):
    slot_key = str(slot_index)
    pid_key = str(target_player_id)
    for ai in room.players.filter(is_ai=True):
        mem = _copy_ai_memory(ai)
        changed = False
        if ai.id == target_player_id:
            if slot_key in mem['own']:
                del mem['own'][slot_key]
                changed = True
        else:
            other_map = mem['others'].get(pid_key)
            if other_map and slot_key in other_map:
                del other_map[slot_key]
                changed = True
        if changed:
            ai.ai_memory = mem
            ai.save(update_fields=['ai_memory'])


def _ai_observe_public_replace(room, acting_player, slot_index, new_card, from_discard):
    slot_key = str(slot_index)
    pid_key = str(acting_player.id)
    for ai in room.players.filter(is_ai=True):
        mem = _copy_ai_memory(ai)
        changed = False
        if ai.id == acting_player.id:
            mem['own'][slot_key] = new_card
            changed = True
        elif from_discard and ai.ai_difficulty in ('medium', 'hard'):
            mem['others'].setdefault(pid_key, {})[slot_key] = new_card
            changed = True
        else:
            other_map = mem['others'].get(pid_key)
            if other_map and slot_key in other_map:
                del other_map[slot_key]
                changed = True
        if changed:
            ai.ai_memory = mem
            ai.save(update_fields=['ai_memory'])


def _ai_observe_swap(room, p1_id, i1, p2_id, i2):
    k1 = str(i1)
    k2 = str(i2)
    p1_key = str(p1_id)
    p2_key = str(p2_id)
    for ai in room.players.filter(is_ai=True):
        mem = _copy_ai_memory(ai)
        v1 = mem['own'].get(k1) if ai.id == p1_id else mem['others'].get(p1_key, {}).get(k1)
        v2 = mem['own'].get(k2) if ai.id == p2_id else mem['others'].get(p2_key, {}).get(k2)
        if v1 is None and v2 is None:
            continue

        def _set_slot(pid, pid_k, slot_k, val):
            if pid == ai.id:
                if val is None:
                    mem['own'].pop(slot_k, None)
                else:
                    mem['own'][slot_k] = val
            else:
                if val is None:
                    if pid_k in mem['others']:
                        mem['others'][pid_k].pop(slot_k, None)
                else:
                    mem['others'].setdefault(pid_k, {})[slot_k] = val

        _set_slot(p1_id, p1_key, k1, v2)
        _set_slot(p2_id, p2_key, k2, v1)
        ai.ai_memory = mem
        ai.save(update_fields=['ai_memory'])


def _append_log(
    room,
    event_type,
    message,
    highlights=None,
    actor_id=None,
    card=None,
    kept_face_down=None,
    penalties_added=None,
):
    log = list(room.action_log or [])
    next_id = (log[-1]['id'] + 1) if log else 1
    entry = {
        'id': next_id,
        'type': event_type,
        'message': message,
        'highlights': highlights or [],
    }
    if actor_id is not None:
        entry['actor_id'] = actor_id
    if card is not None:
        entry['card'] = card
    if kept_face_down is not None:
        entry['kept_face_down'] = bool(kept_face_down)
    if penalties_added is not None:
        entry['penalties_added'] = int(penalties_added)
    log.append(entry)
    if len(log) > MAX_LOG_ENTRIES:
        log = log[-MAX_LOG_ENTRIES:]
    room.action_log = log


def _require_turn(player, expected_phases=None):
    """Returns (room, current_player, error_string)."""
    room = player.room
    if room.state != 'playing':
        return None, None, "Game is not in progress"
    if player.is_spectator:
        return None, None, "Spectators cannot act until the next round"
    players = get_active_players(room)
    if not players:
        return None, None, "No players in room"
    current = players[room.current_turn_index % len(players)]
    if current.id != player.id:
        return None, None, "Not your turn"
    if expected_phases is not None:
        if isinstance(expected_phases, str):
            expected_phases = (expected_phases,)
        if room.turn_phase not in expected_phases:
            return None, None, f"Action not allowed in '{room.turn_phase}' phase"
    return room, current, None


def _finish_action_phase(room):
    """Called after an action (and any triggered power) resolves.
    During a normal round, enters 'end_turn' so the active player can
    optionally claim Cooked before passing the turn. Once someone has
    already claimed Cooked, turns advance automatically."""
    room.pending_power = ''
    room.drawn_source = ''
    if room.players.filter(has_claimed_cooked=True).exists():
        get_next_turn(room)
    else:
        room.turn_phase = 'end_turn'
        room.save()


def draw_from_deck_pile(room):
    """Draw a card from the room's deck. Reshuffles discard pile (except top) if empty.
    Returns (card, reshuffled)."""
    reshuffled = False
    if not room.deck:
        if len(room.discard_pile) > 1:
            discard_pile = list(room.discard_pile)
            top = discard_pile.pop()
            new_deck = discard_pile[:]
            random.shuffle(new_deck)
            room.deck = new_deck
            room.discard_pile = [top]
            reshuffled = True
        else:
            return None, False
    deck = list(room.deck)
    card = deck.pop()
    room.deck = deck
    return card, reshuffled


def _ensure_power_timer_grace(room, min_seconds=10):
    if not room.turn_timer_seconds or room.turn_timer_seconds <= 0 or room.turn_started_at is None:
        return
    now = timezone.now()
    remaining = (room.turn_started_at + timedelta(seconds=room.turn_timer_seconds) - now).total_seconds()
    if remaining < min_seconds:
        desired_start = now - timedelta(seconds=max(0, room.turn_timer_seconds - min_seconds))
        if desired_start > room.turn_started_at:
            room.turn_started_at = desired_start


def get_latecomer_seed_score(room):
    if (room.target_score or 0) <= 0:
        return 0
    existing_scores = sorted(
        (p.total_score or 0)
        for p in room.players.filter(is_spectator=False)
    )
    if not existing_scores:
        return 0
    return existing_scores[len(existing_scores) // 2]


def _seed_latecomer_scores(room):
    if (room.target_score or 0) <= 0:
        return
    median_score = get_latecomer_seed_score(room)
    for spec in room.players.filter(is_spectator=True, total_score=0):
        spec.total_score = median_score
        spec.save(update_fields=['total_score'])


def start_game(room, increment_round=False, reset_match=False):
    if not reset_match and (increment_round or (room.round_number or 1) > 1 or bool(room.round_history)):
        _seed_latecomer_scores(room)

    room.players.filter(is_spectator=True).update(is_spectator=False)
    _repack_positions(room.players.all())
    players = get_active_players(room)

    if reset_match:
        room.round_number = 1
        room.round_history = []
        for p in players:
            p.total_score = 0
            p.wins = 0
            p.save(update_fields=['total_score', 'wins'])
    elif increment_round:
        room.round_number = (room.round_number or 1) + 1
    else:
        room.round_number = room.round_number or 1

    n_carrots = room.starting_carrots if room.starting_carrots in VALID_STARTING_CARROTS else 4
    peek_indices = [n_carrots - 2, n_carrots - 1]

    deck = create_deck()
    room.state = 'playing'
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''
    room.match_open = False
    room.action_log = []
    room.reactions = []
    room.turn_started_at = timezone.now()
    room.finished_at = None

    if players:
        room.current_turn_index = (room.round_number - 1) % len(players)
    else:
        room.current_turn_index = 0

    for player in players:
        dealt = [deck.pop() for _ in range(n_carrots)]
        player.carrots = dealt
        for i in range(4):
            setattr(player, f'carrot_{i}', dealt[i] if i < len(dealt) else None)
            setattr(player, f'visible_{i}', i in peek_indices)
        player.peekable_slots = list(peek_indices)
        player.hand = []
        player.has_claimed_cooked = False
        if player.is_ai:
            player.ai_memory = {
                'own': {str(idx): dealt[idx] for idx in peek_indices},
                'others': {},
            }
        else:
            player.ai_memory = {}
        player.save()

    starter = deck.pop() if deck else None
    room.discard_pile = [starter] if starter else []
    room.deck = deck

    if starter:
        _append_log(
            room,
            'start',
            f"Round {room.round_number} started! Starter discard: {card_label(starter)}.",
            card=starter,
        )
    else:
        _append_log(room, 'start', f"Round {room.round_number} started!")

    room.save()
    return room


def acknowledge_peek(player):
    if player.peekable_slots:
        player.peekable_slots = []
        for i in range(4):
            setattr(player, f'visible_{i}', False)
        player.save()
    return True


def draw_from_deck(player):
    room, current, err = _require_turn(player, 'draw')
    if err:
        return None, err

    if len(player.hand) > 0:
        return None, "You already have a card in hand"

    card, reshuffled = draw_from_deck_pile(room)
    if card is None:
        finish_round_now(room, "🏁 Deck exhausted! Final carrots revealed.")
        return None, None

    player.peekable_slots = []
    for i in range(4):
        setattr(player, f'visible_{i}', False)
    player.hand = [card]
    room.turn_phase = 'action'
    room.drawn_source = 'deck'
    room.match_open = False

    if reshuffled:
        _append_log(room, 'reshuffle', "Discard pile reshuffled into the deck.")
    _append_log(room, 'draw', f"{player.name} drew a card from the deck.", actor_id=player.id)

    player.save()
    room.save()
    return card, None


def draw_from_discard(player):
    room, current, err = _require_turn(player, 'draw')
    if err:
        return None, err

    if len(player.hand) > 0:
        return None, "You already have a card in hand"

    if not room.discard_pile:
        return None, "Discard pile is empty"

    if player.active_carrot_count() == 0:
        return None, "No carrots left to replace with discard card"

    discard_pile = list(room.discard_pile)
    card = discard_pile.pop()
    room.discard_pile = discard_pile

    player.peekable_slots = []
    for i in range(4):
        setattr(player, f'visible_{i}', False)
    player.hand = [card]
    room.turn_phase = 'action'
    room.drawn_source = 'discard'
    room.match_open = False
    _append_log(
        room,
        'draw_discard',
        f"{player.name} took {card_label(card)} from the discard pile.",
        actor_id=player.id,
        card=card,
    )

    player.save()
    room.save()
    return card, None


def discard_from_hand(player, hand_card_index=0):
    room, current, err = _require_turn(player, 'action')
    if err:
        return None, err

    if len(player.hand) == 0:
        return None, "No card in hand to discard"

    if room.drawn_source != 'deck':
        return None, "You can only discard a card drawn from the deck"

    hand = list(player.hand)
    if hand_card_index < 0 or hand_card_index >= len(hand):
        return None, "Invalid hand card index"

    card = hand.pop(hand_card_index)
    player.hand = hand

    discard_pile = list(room.discard_pile)
    discard_pile.append(card)
    room.discard_pile = discard_pile
    room.match_open = True
    room.drawn_source = ''
    _append_log(
        room,
        'discard',
        f"{player.name} discarded {card_label(card)}.",
        actor_id=player.id,
        card=card,
    )

    player.save()
    if card['value'] in POWER_VALUES:
        room.turn_phase = 'power'
        room.pending_power = card['value']
        _ensure_power_timer_grace(room)
        room.save()
    else:
        _finish_action_phase(room)

    return card, None


def replace_carrot(player, hand_card_index, carrot_index):
    room, current, err = _require_turn(player, 'action')
    if err:
        return None, err

    hand = list(player.hand)
    if len(hand) == 0:
        return None, "No card in hand"

    carrots = player.get_carrots()
    if carrot_index < 0 or carrot_index >= len(carrots):
        return None, "Invalid carrot index"

    if carrots[carrot_index] is None:
        return None, "No carrot at that position"

    if hand_card_index < 0 or hand_card_index >= len(hand):
        return None, "Invalid hand card index"

    new_card = hand.pop(hand_card_index)
    old_card = carrots[carrot_index]
    player.hand = hand
    player.set_carrot(carrot_index, new_card)
    player.set_visible(carrot_index, False)

    was_from_discard = (room.drawn_source == 'discard')
    discard_pile = list(room.discard_pile)
    discard_pile.append(old_card)
    room.discard_pile = discard_pile
    room.match_open = True
    room.drawn_source = ''
    _append_log(
        room,
        'replace',
        f"{player.name} replaced carrot #{carrot_index + 1} and discarded {card_label(old_card)}.",
        highlights=[{'player_id': player.id, 'carrot_index': carrot_index}],
        actor_id=player.id,
        card=old_card,
    )

    player.save()
    _ai_observe_public_replace(room, player, carrot_index, new_card, from_discard=was_from_discard)
    if player.is_ai:
        player.refresh_from_db(fields=['ai_memory'])
    if old_card['value'] in POWER_VALUES:
        room.turn_phase = 'power'
        room.pending_power = old_card['value']
        _ensure_power_timer_grace(room)
        room.save()
    else:
        _finish_action_phase(room)

    return {
        'new_card': new_card,
        'old_card': old_card,
        'power_triggered': room.pending_power or None,
    }, None


def use_power_seven(player, target_carrot_index):
    room, current, err = _require_turn(player, 'power')
    if err:
        return None, err

    if room.pending_power != '7':
        return None, "No Power 7 pending"

    carrots = player.get_carrots()
    if target_carrot_index < 0 or target_carrot_index >= len(carrots):
        return None, "Invalid carrot index"

    carrot = carrots[target_carrot_index]
    if carrot is None:
        return None, "No carrot at that position"

    if player.is_ai:
        mem = _copy_ai_memory(player)
        mem['own'][str(target_carrot_index)] = carrot
        player.ai_memory = mem
        player.save(update_fields=['ai_memory'])

    _append_log(
        room,
        'power_7',
        f"{player.name} used Power 7 to peek at carrot #{target_carrot_index + 1}.",
        highlights=[{'player_id': player.id, 'carrot_index': target_carrot_index}],
        actor_id=player.id,
    )
    _finish_action_phase(room)
    return carrot, None


def use_power_eight(player, target_player_id, target_carrot_index):
    room, current, err = _require_turn(player, 'power')
    if err:
        return None, err

    if room.pending_power != '8':
        return None, "No Power 8 pending"

    try:
        target_player = Player.objects.get(id=target_player_id, room=room)
    except Player.DoesNotExist:
        return None, "Target player not found"

    if target_player.id == player.id:
        return None, "Cannot target yourself with 8"

    if target_player.is_spectator:
        return None, "Cannot target a spectator"

    carrots = target_player.get_carrots()
    if target_carrot_index < 0 or target_carrot_index >= len(carrots):
        return None, "Invalid carrot index"

    carrot = carrots[target_carrot_index]
    if carrot is None:
        return None, "No carrot at that position"

    if player.is_ai:
        mem = _copy_ai_memory(player)
        mem['others'].setdefault(str(target_player.id), {})[str(target_carrot_index)] = carrot
        player.ai_memory = mem
        player.save(update_fields=['ai_memory'])

    _append_log(
        room,
        'power_8',
        f"{player.name} used Power 8 to peek at {target_player.name}'s carrot #{target_carrot_index + 1}.",
        highlights=[{'player_id': target_player.id, 'carrot_index': target_carrot_index}],
        actor_id=player.id,
    )
    _finish_action_phase(room)
    return carrot, None


def use_power_nine(player, carrot1_player_id, carrot1_index, carrot2_player_id, carrot2_index):
    room, current, err = _require_turn(player, 'power')
    if err:
        return False, err

    if room.pending_power != '9':
        return False, "No Power 9 pending"

    if carrot1_player_id == carrot2_player_id and carrot1_index == carrot2_index:
        return False, "Select two different carrots to swap"

    try:
        player1 = Player.objects.get(id=carrot1_player_id, room=room)
    except Player.DoesNotExist:
        return False, "Player not found"

    if player1.is_spectator:
        return False, "Cannot target a spectator"

    carrots1 = player1.get_carrots()
    if carrot1_index < 0 or carrot1_index >= len(carrots1):
        return False, "Invalid carrot index"
    if carrots1[carrot1_index] is None:
        return False, "No carrot at that position"

    if carrot1_player_id == carrot2_player_id:
        if carrot2_index < 0 or carrot2_index >= len(carrots1):
            return False, "Invalid carrot index"
        if carrots1[carrot2_index] is None:
            return False, "No carrot at that position"

        card1 = carrots1[carrot1_index]
        card2 = carrots1[carrot2_index]
        player1.set_carrot(carrot1_index, card2)
        player1.set_carrot(carrot2_index, card1)
        player1.set_visible(carrot1_index, False)
        player1.set_visible(carrot2_index, False)
        player1.save()
        player2 = player1
    else:
        try:
            player2 = Player.objects.get(id=carrot2_player_id, room=room)
        except Player.DoesNotExist:
            return False, "Player not found"

        if player2.is_spectator:
            return False, "Cannot target a spectator"

        carrots2 = player2.get_carrots()
        if carrot2_index < 0 or carrot2_index >= len(carrots2):
            return False, "Invalid carrot index"
        if carrots2[carrot2_index] is None:
            return False, "No carrot at that position"

        card1 = carrots1[carrot1_index]
        card2 = carrots2[carrot2_index]
        player1.set_carrot(carrot1_index, card2)
        player2.set_carrot(carrot2_index, card1)
        player1.set_visible(carrot1_index, False)
        player2.set_visible(carrot2_index, False)
        player1.save()
        player2.save()

    _ai_observe_swap(room, player1.id, carrot1_index, player2.id, carrot2_index)
    _append_log(
        room,
        'power_9',
        f"{player.name} used Power 9 to swap {player1.name}'s #{carrot1_index + 1} with {player2.name}'s #{carrot2_index + 1}.",
        highlights=[
            {'player_id': player1.id, 'carrot_index': carrot1_index},
            {'player_id': player2.id, 'carrot_index': carrot2_index},
        ],
        actor_id=player.id,
    )
    _finish_action_phase(room)
    return True, None


def skip_power(player):
    room, current, err = _require_turn(player, 'power')
    if err:
        return False, err

    _append_log(
        room,
        'power_skip',
        f"{player.name} skipped Power {room.pending_power}.",
        actor_id=player.id,
    )
    _finish_action_phase(room)
    return True, None


def end_turn(player):
    room, current, err = _require_turn(player, 'end_turn')
    if err:
        return False, err

    get_next_turn(room)
    return True, None


def claim_cooked(player):
    room, current, err = _require_turn(player, 'end_turn')
    if err:
        return False, err

    if room.players.filter(has_claimed_cooked=True).exists():
        return False, "Someone has already claimed cooked"

    player.has_claimed_cooked = True
    player.save()
    _append_log(
        room,
        'cooked',
        f"🔥 {player.name} claimed their carrots are COOKED! Everyone gets one final turn!",
        actor_id=player.id,
    )
    get_next_turn(room, just_claimed_cooked=True)
    return True, None


def finish_round_now(room, message="🏁 Game over! Final carrots revealed."):
    players = get_active_players(room)
    if not players:
        return

    room.state = 'finished'
    room.match_open = False
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''
    room.turn_started_at = None
    if room.finished_at is None:
        room.finished_at = timezone.now()

    scored = [(p, p.calculate_score()) for p in players]
    min_score = min(score for _, score in scored)
    round_entries = []
    for p, score in scored:
        p.total_score = (p.total_score or 0) + score
        is_winner = (score == min_score)
        if is_winner:
            p.wins = (p.wins or 0) + 1
        p.save(update_fields=['total_score', 'wins'])
        round_entries.append({
            'player_id': p.id,
            'name': p.name,
            'score': score,
            'total_score': p.total_score,
            'is_winner': is_winner,
        })

    round_entries.sort(key=lambda e: e['score'])
    history = list(room.round_history or [])
    history.append({
        'round': room.round_number,
        'scores': round_entries,
    })
    room.round_history = history

    _append_log(room, 'finish', message)
    room.save()


def get_next_turn(room, just_claimed_cooked=False):
    players = get_active_players(room)
    if not players:
        return

    finishing_player = players[room.current_turn_index % len(players)]
    if not just_claimed_cooked and finishing_player.has_claimed_cooked:
        finish_round_now(room)
        return

    room.current_turn_index = (room.current_turn_index + 1) % len(players)
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''
    room.turn_started_at = timezone.now()

    next_player = players[room.current_turn_index]
    if next_player.has_claimed_cooked:
        _append_log(
            room,
            'final_turn',
            f"🔥 Final turn of the game! {next_player.name} takes the last turn.",
            actor_id=next_player.id,
        )

    room.save()


def try_match_carrot(player, carrot_index, target_player_id=None):
    room = player.room
    if room.state != 'playing':
        return None, "Game is not in progress"

    if player.is_spectator:
        return None, "Spectators cannot match carrots"

    if target_player_id is not None and int(target_player_id) != player.id:
        return None, "You can only match your own carrots"

    top_discard = room.get_top_discard()
    if top_discard is None:
        return None, "No card on discard pile"

    if not room.match_open:
        return None, "No active discard to match right now"

    carrots = player.get_carrots()
    if carrot_index < 0 or carrot_index >= len(carrots):
        return None, "Invalid carrot index"

    carrot = carrots[carrot_index]
    if carrot is None:
        return None, "No carrot at that position"

    player.set_visible(carrot_index, False)

    if carrot['value'] == top_discard['value']:
        player.set_carrot(carrot_index, None)
        player.save()
        _ai_forget_slot(room, player.id, carrot_index)
        if player.is_ai:
            player.refresh_from_db(fields=['ai_memory'])

        discard_pile = list(room.discard_pile)
        discard_pile.append(carrot)
        room.discard_pile = discard_pile
        room.match_open = True
        _append_log(
            room,
            'match_hit',
            f"⚡ {player.name} matched {card_label(carrot)} and shed carrot #{carrot_index + 1}!",
            highlights=[{'player_id': player.id, 'carrot_index': carrot_index}],
            actor_id=player.id,
            card=carrot,
        )
        room.save()
        return {
            'matched': True,
            'revealed_card': carrot,
            'penalties_added': 0,
        }, None

    # Mistake: close snapping. If fewer than 2 unseen cards remain, avoid giving
    # a free blind upgrade (0 net penalty cards): keep the flipped card face-down
    # in its slot and add 1 extra penalty card if one is available.
    available_unseen = len(room.deck) + max(0, len(room.discard_pile) - 1)
    if available_unseen == 0:
        room.match_open = False
        player.save()
        _append_log(
            room,
            'match_miss',
            f"❌ {player.name} flipped {card_label(carrot)} (needed {top_discard['value']}) — deck empty, card returned face-down; snapping closed!",
            highlights=[{'player_id': player.id, 'carrot_index': carrot_index}],
            actor_id=player.id,
            card=carrot,
            kept_face_down=True,
            penalties_added=0,
        )
        room.save()
        return {
            'matched': False,
            'revealed_card': carrot,
            'penalties_added': 0,
            'kept_face_down': True,
        }, None

    if available_unseen == 1:
        penalty, _ = draw_from_deck_pile(room)
        penalties_added = 0
        if penalty:
            player.add_penalty_carrot(penalty)
            penalties_added = 1
        room.match_open = False
        player.save()
        _append_log(
            room,
            'match_miss',
            f"❌ {player.name} flipped {card_label(carrot)} (needed {top_discard['value']}) — kept face-down + {penalties_added} penalty carrot(s); snapping closed!",
            highlights=[{'player_id': player.id, 'carrot_index': carrot_index}],
            actor_id=player.id,
            card=carrot,
            kept_face_down=True,
            penalties_added=penalties_added,
        )
        room.save()
        return {
            'matched': False,
            'revealed_card': carrot,
            'penalties_added': penalties_added,
            'kept_face_down': True,
        }, None

    penalties = []
    for _ in range(2):
        penalty, _ = draw_from_deck_pile(room)
        if penalty:
            penalties.append(penalty)

    discard_pile = list(room.discard_pile)
    discard_pile.append(carrot)
    room.discard_pile = discard_pile
    room.match_open = False

    player.set_carrot(carrot_index, None)
    player.save()
    _ai_forget_slot(room, player.id, carrot_index)
    if player.is_ai:
        player.refresh_from_db(fields=['ai_memory'])

    penalties_added = 0
    for idx, penalty in enumerate(penalties):
        if idx == 0:
            player.set_carrot(carrot_index, penalty)
        else:
            player.add_penalty_carrot(penalty)
        penalties_added += 1

    player.save()
    _append_log(
        room,
        'match_miss',
        f"❌ {player.name} flipped {card_label(carrot)} (needed {top_discard['value']}) — discarded + {penalties_added} penalty carrot(s); snapping closed!",
        highlights=[{'player_id': player.id, 'carrot_index': carrot_index}],
        actor_id=player.id,
        card=carrot,
        kept_face_down=False,
        penalties_added=penalties_added,
    )
    room.save()
    return {
        'matched': False,
        'revealed_card': carrot,
        'penalties_added': penalties_added,
        'kept_face_down': False,
    }, None


def calculate_scores(room):
    players = get_active_players(room)
    hide_scores = (room.state == 'playing')
    raw_scores = []
    for player in players:
        score = None if hide_scores else player.calculate_score()
        entry = {
            'player_id': player.id,
            'name': player.name,
            'position': player.position,
            'score': score,
            'total_score': player.total_score or 0,
            'wins': player.wins or 0,
            'is_ai': player.is_ai,
            'has_claimed_cooked': player.has_claimed_cooked,
        }
        if room.state == 'finished':
            entry['carrots'] = [
                {
                    'card': c,
                    'points': card_score(c) if c else 0,
                }
                for c in player.get_carrots()
            ]
        raw_scores.append(entry)

    if hide_scores:
        for entry in raw_scores:
            entry.pop('position', None)
        return raw_scores

    summary = get_match_summary(room)
    if summary['match_over']:
        raw_scores.sort(key=lambda x: (x['total_score'], x['score'], x['position']))
    else:
        raw_scores.sort(key=lambda x: (x['score'], x['position']))
    if raw_scores:
        min_score = min(entry['score'] for entry in raw_scores)
        match_winner_set = set(summary['match_winner_ids'])
        for entry in raw_scores:
            entry['is_winner'] = (entry['score'] == min_score)
            entry['is_match_winner'] = (entry['player_id'] in match_winner_set)
            entry.pop('position', None)
    return raw_scores


def get_match_summary(room):
    active = get_active_players(room)
    target = room.target_score or 0
    match_over = bool(
        target
        and room.state == 'finished'
        and active
        and any((p.total_score or 0) >= target for p in active)
    )
    match_winner_ids = []
    if match_over and active:
        min_total = min((p.total_score or 0) for p in active)
        match_winner_ids = [p.id for p in active if (p.total_score or 0) == min_total]
    return {
        'target_score': target,
        'match_over': match_over,
        'match_winner_ids': match_winner_ids,
        'round_history': list(room.round_history or []),
    }


def auto_play_timed_out_turn(room):
    if room.state != 'playing':
        return {'timed_out': False, 'reason': 'not_playing'}
    if not room.turn_timer_seconds or room.turn_timer_seconds <= 0:
        return {'timed_out': False, 'reason': 'no_timer'}
    if room.turn_started_at is None:
        return {'timed_out': False, 'reason': 'no_start_time'}
    if timezone.now() < room.turn_started_at + timedelta(seconds=room.turn_timer_seconds):
        return {'timed_out': False, 'reason': 'not_expired'}

    active = get_active_players(room)
    if not active:
        return {'timed_out': False, 'reason': 'no_players'}

    cur = active[room.current_turn_index % len(active)]

    if room.turn_phase == 'draw':
        card, err = draw_from_deck(cur)
        if err and room.get_top_discard() and cur.active_carrot_count() > 0:
            draw_from_discard(cur)
        room.refresh_from_db()
        cur.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'action':
        if room.drawn_source == 'deck':
            discard_from_hand(cur, 0)
        else:
            for idx, c in enumerate(cur.get_carrots()):
                if c is not None:
                    replace_carrot(cur, 0, idx)
                    break
        room.refresh_from_db()
        cur.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'power':
        skip_power(cur)
        room.refresh_from_db()
        cur.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'end_turn':
        end_turn(cur)
        room.refresh_from_db()

    _append_log(
        room,
        'timeout',
        f"⏱️ {cur.name}'s turn timed out — auto-played.",
        actor_id=cur.id,
    )
    room.save()
    return {'timed_out': True, 'player_id': cur.id}


def leave_room(player):
    room = player.room
    if room.state == 'waiting' or player.is_spectator:
        was_spectator = player.is_spectator
        leaving_name = player.name
        player.delete()
        if not room.players.filter(is_ai=False).exists():
            room.delete()
            return {'status': 'room_closed'}
        if room.state == 'waiting':
            _repack_positions(room.players.all())
        ensure_host(room)
        if not was_spectator or room.state == 'playing':
            _append_log(room, 'leave', f"{leaving_name} left the table.")
        room.save()
        return {'status': 'left'}

    other_humans_exist = room.players.filter(is_ai=False).exclude(id=player.id).exists()
    if not other_humans_exist:
        room.delete()
        return {'status': 'room_closed'}

    base_name = player.name[:-6] if player.name.endswith(' (Bot)') else player.name
    player.name = f"{base_name[:14]} (Bot)"
    player.is_ai = True
    player.is_host = False
    player.ai_difficulty = 'medium'
    player.token = ''
    player.ai_memory = {'own': {}, 'others': {}}
    player.save()

    new_host = ensure_host(room)
    msg = f"🤖 {base_name} left — {player.name} took over their seat."
    if new_host:
        msg += f" {new_host.name} is now host."
    _append_log(room, 'takeover', msg, actor_id=player.id)
    room.save()
    return {'status': 'converted_to_bot', 'new_host_id': new_host.id if new_host else None}


def kick_player(host, target_player_id):
    room = host.room
    if not is_player_host(room, host):
        return False, "Only the host can kick players"
    if host.id == target_player_id:
        return False, "Cannot kick yourself"

    try:
        target = Player.objects.get(id=target_player_id, room=room)
    except Player.DoesNotExist:
        return False, "Player not found"

    if room.state != 'waiting' and not target.is_spectator:
        return False, "Can only kick players in the waiting room or spectators"

    target_name = target.name
    target.delete()
    if room.state == 'waiting':
        _repack_positions(room.players.all())
    if room.state == 'playing':
        _append_log(room, 'kick', f"{target_name} was removed by the host.")
    room.save()
    return True, None


def convert_player_to_bot(host, target_player_id):
    room = host.room
    if not is_player_host(room, host):
        return None, "Only the host can hand a seat to an AI bot"
    if room.state != 'playing':
        return None, "Bot takeover is only available during an active game"
    if host.id == target_player_id:
        return None, "Cannot convert yourself to a bot"

    try:
        target = Player.objects.get(id=target_player_id, room=room)
    except Player.DoesNotExist:
        return None, "Player not found"

    if target.is_spectator:
        return None, "Cannot convert a spectator to a bot"
    if target.is_ai:
        return None, "Player is already an AI bot"

    base_name = target.name[:-6] if target.name.endswith(' (Bot)') else target.name
    target.name = f"{base_name[:14]} (Bot)"
    target.is_ai = True
    target.is_host = False
    target.ai_difficulty = 'medium'
    target.token = ''
    target.ai_memory = {'own': {}, 'others': {}}
    target.save()

    _append_log(
        room,
        'takeover',
        f"🤖 {target.name} took over {base_name}'s seat.",
        actor_id=target.id,
    )
    room.save()
    return target, None


def return_to_waiting_room(host):
    room = host.room
    if not is_player_host(room, host):
        return False, "Only the host can return to the waiting room"
    if room.state != 'finished':
        return False, "Can only return to waiting room after a round finishes"

    match_was_over = get_match_summary(room)['match_over']
    room.state = 'waiting'
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''
    room.match_open = False
    room.turn_started_at = None
    room.finished_at = None
    if match_was_over:
        room.round_number = 1
        room.round_history = []
        room.players.all().update(total_score=0, wins=0, is_spectator=False)
    else:
        room.round_number = len(room.round_history or []) + 1
        _seed_latecomer_scores(room)
        room.players.filter(is_spectator=True).update(is_spectator=False)
    _repack_positions(room.players.all())
    _append_log(room, 'waiting', f"{host.name} returned the table to the waiting room.")
    room.save()
    return True, None


def add_reaction(player, emoji):
    if emoji not in ALLOWED_REACTIONS:
        return None, "Invalid reaction"

    room = player.room
    reactions = list(room.reactions or [])
    next_id = (reactions[-1]['id'] + 1) if reactions else 1
    entry = {
        'id': next_id,
        'player_id': player.id,
        'name': player.name,
        'emoji': emoji,
    }
    reactions.append(entry)
    if len(reactions) > MAX_REACTIONS:
        reactions = reactions[-MAX_REACTIONS:]
    room.reactions = reactions
    room.save(update_fields=['reactions', 'state_version', 'updated_at'])
    return entry, None
