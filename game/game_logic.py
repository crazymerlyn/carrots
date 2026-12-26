import random
from .models import Player, create_deck, card_label, card_score


POWER_VALUES = ('7', '8', '9')
MAX_LOG_ENTRIES = 15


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


def _append_log(room, event_type, message, highlights=None, actor_id=None, card=None):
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
    log.append(entry)
    if len(log) > MAX_LOG_ENTRIES:
        log = log[-MAX_LOG_ENTRIES:]
    room.action_log = log


def _require_turn(player, expected_phases=None):
    """Returns (room, current_player, error_string)."""
    room = player.room
    if room.state != 'playing':
        return None, None, "Game is not in progress"
    players = list(room.players.all().order_by('position'))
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


def start_game(room, increment_round=False):
    players = list(room.players.all().order_by('position'))
    if increment_round:
        room.round_number = (room.round_number or 1) + 1
    else:
        room.round_number = room.round_number or 1

    deck = create_deck()
    room.state = 'playing'
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''
    room.match_open = False
    room.action_log = []

    if players:
        room.current_turn_index = (room.round_number - 1) % len(players)
    else:
        room.current_turn_index = 0

    for player in players:
        dealt = [deck.pop() for _ in range(4)]
        player.carrots = dealt
        for i in range(4):
            setattr(player, f'carrot_{i}', dealt[i])
            setattr(player, f'visible_{i}', i in (2, 3))
        player.peekable_slots = [2, 3]
        player.hand = []
        player.has_claimed_cooked = False
        if player.is_ai:
            player.ai_memory = {
                'own': {'2': dealt[2], '3': dealt[3]},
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
        return None, "No cards left to draw"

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
        hand_card_index = 0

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


def get_next_turn(room, just_claimed_cooked=False):
    players = list(room.players.all().order_by('position'))
    if not players:
        return

    finishing_player = players[room.current_turn_index % len(players)]
    if not just_claimed_cooked and finishing_player.has_claimed_cooked:
        room.state = 'finished'
        room.match_open = False
        room.turn_phase = 'draw'
        room.drawn_source = ''
        room.pending_power = ''

        scored = [(p, p.calculate_score()) for p in players]
        min_score = min(score for _, score in scored)
        for p, score in scored:
            if score == min_score:
                p.wins = (p.wins or 0) + 1
                p.save()

        _append_log(room, 'finish', "🏁 Game over! Final carrots revealed.")
        room.save()
        return

    room.current_turn_index = (room.current_turn_index + 1) % len(players)
    room.turn_phase = 'draw'
    room.drawn_source = ''
    room.pending_power = ''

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

    # Mistake: discard the flipped card, close snapping so nobody can snap on top
    # of it, and deal up to 2 unseen face-down penalty carrots.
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
    for idx in range(2):
        penalty, _ = draw_from_deck_pile(room)
        if penalty:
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
    )
    room.save()
    return {
        'matched': False,
        'revealed_card': carrot,
        'penalties_added': penalties_added,
    }, None


def calculate_scores(room):
    players = list(room.players.all().order_by('position'))
    hide_scores = (room.state == 'playing')
    raw_scores = []
    for player in players:
        score = None if hide_scores else player.calculate_score()
        entry = {
            'player_id': player.id,
            'name': player.name,
            'position': player.position,
            'score': score,
            'wins': player.wins or 0,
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

    raw_scores.sort(key=lambda x: (x['score'], x['position']))
    if raw_scores:
        min_score = raw_scores[0]['score']
        for entry in raw_scores:
            entry['is_winner'] = (entry['score'] == min_score)
            entry.pop('position', None)
    return raw_scores
