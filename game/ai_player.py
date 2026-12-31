import random

from .models import card_score
from . import game_logic


BOT_NAMES = ['Pip', 'Bramble', 'Clover', 'Hazel', 'Mochi', 'Ziggy', 'Truffle']
UNKNOWN_EV = 6.45

DIFFICULTY_CONFIG = {
    'easy': {
        'snap_chance': 0.25,
        'cooked_threshold': 10,
        'max_unknown_for_cooked': 2,
        'discard_take_max': 3,
        'replace_unknown_max': 5,
        'use_other_memory': False,
        'forget_chance': 0.25,
    },
    'medium': {
        'snap_chance': 0.55,
        'cooked_threshold': 7,
        'max_unknown_for_cooked': 1,
        'discard_take_max': 3,
        'replace_unknown_max': 4,
        'use_other_memory': True,
        'forget_chance': 0.08,
    },
    'hard': {
        'snap_chance': 0.85,
        'cooked_threshold': 6,
        'max_unknown_for_cooked': 0,
        'discard_take_max': 4,
        'replace_unknown_max': 5,
        'use_other_memory': True,
        'forget_chance': 0.0,
    },
}


def _maybe_forget_memory(player, cfg, rng=None):
    forget_chance = cfg.get('forget_chance', 0.0)
    if forget_chance <= 0:
        return False
    rng = rng or random
    mem = game_logic._copy_ai_memory(player)
    own_keys = list(mem['own'].keys())
    if len(own_keys) <= 1 or rng.random() >= forget_chance:
        return False
    dropped = rng.choice(own_keys)
    del mem['own'][dropped]
    player.ai_memory = mem
    player.save(update_fields=['ai_memory'])
    return True


def pick_bot_name(room):
    used = {p.name for p in room.players.all()}
    for name in BOT_NAMES:
        if name not in used:
            return name
    idx = 1
    while f'Bot {idx}' in used:
        idx += 1
    return f'Bot {idx}'


def _get_cfg(player):
    return DIFFICULTY_CONFIG.get(player.ai_difficulty, DIFFICULTY_CONFIG['medium'])


def _own_slot_knowledge(player):
    """Returns (known_slots: list[(idx, card, score)], unknown_slots: list[idx])."""
    carrots = player.get_carrots()
    own_mem = (player.ai_memory or {}).get('own') or {}
    known = []
    unknown = []
    for idx, card in enumerate(carrots):
        if card is None:
            continue
        mem_card = own_mem.get(str(idx))
        if mem_card is not None:
            known.append((idx, mem_card, card_score(mem_card)))
        else:
            unknown.append(idx)
    known.sort(key=lambda item: item[2], reverse=True)
    return known, unknown


def maybe_ai_snap(room, rng=None, max_snaps=None):
    """Checks if AI players remember carrots matching the open top discard,
    allowing chained snaps while match_open remains True."""
    if room.state != 'playing' or not room.match_open:
        return None

    rng = rng or random
    snaps = []
    while room.state == 'playing' and room.match_open:
        if max_snaps is not None and len(snaps) >= max_snaps:
            break
        top = room.get_top_discard()
        if top is None:
            break

        ai_players = list(
            room.players.filter(is_ai=True, is_spectator=False).order_by('position')
        )
        rng.shuffle(ai_players)
        snapped_this_pass = False

        for ai in ai_players:
            cfg = _get_cfg(ai)
            known, _ = _own_slot_knowledge(ai)
            matching = [
                idx for idx, mem_card, sc in known
                if mem_card['value'] == top['value'] and sc > 0
            ]
            if not matching:
                continue
            if rng.random() <= cfg['snap_chance']:
                res, err = game_logic.try_match_carrot(ai, matching[0])
                if err is None:
                    snaps.append({'player_id': ai.id, 'result': res})
                    room.refresh_from_db()
                    snapped_this_pass = True
                    break

        if not snapped_this_pass:
            break

    return snaps or None


def _should_take_discard(player, top_discard, cfg):
    if top_discard is None or player.active_carrot_count() == 0:
        return False

    top_score = card_score(top_discard)
    known, unknown = _own_slot_knowledge(player)
    max_known = known[0][2] if known else None

    if top_score <= 2 and ((max_known is not None and max_known > top_score) or unknown):
        return True
    if top_score <= cfg['discard_take_max'] and max_known is not None and max_known >= top_score + 4:
        return True
    return False


def _choose_replace_slot(player, new_card_score):
    known, unknown = _own_slot_knowledge(player)
    if known and known[0][2] > max(new_card_score, UNKNOWN_EV):
        return known[0][0]
    if unknown:
        return unknown[0]
    if known:
        return known[0][0]
    return None


def _run_action_phase(room, player, cfg):
    if not player.hand:
        return
    card = player.hand[0]
    s = card_score(card)

    if room.drawn_source == 'discard':
        slot = _choose_replace_slot(player, s)
        if slot is not None:
            game_logic.replace_carrot(player, 0, slot)
        return

    known, unknown = _own_slot_knowledge(player)
    max_known_slot, _, max_known_score = known[0] if known else (None, None, None)
    is_cooked_round = room.players.filter(has_claimed_cooked=True).exists()
    opponents_exist = any(
        p.id != player.id and p.active_carrot_count() > 0
        for p in game_logic.get_active_players(room)
    )

    if card['value'] in game_logic.POWER_VALUES and s >= 7:
        val = card['value']
        should_use_power = False
        if val == '7':
            should_use_power = bool(unknown) and not (
                is_cooked_round and max_known_score is not None and max_known_score >= 9
            )
        elif val == '8':
            should_use_power = (not is_cooked_round) or (
                max_known_score is None or max_known_score <= s + 1
            )
        elif val == '9':
            should_use_power = opponents_exist and (
                (max_known_score is not None and max_known_score >= 8)
                or cfg['use_other_memory']
                or bool(unknown)
            )
        if should_use_power:
            game_logic.discard_from_hand(player, 0)
            return

    if (
        max_known_slot is not None
        and max_known_score >= s + 2
        and (not unknown or max_known_score > UNKNOWN_EV)
        and player.active_carrot_count() > 0
    ):
        game_logic.replace_carrot(player, 0, max_known_slot)
        return

    if unknown and s <= cfg['replace_unknown_max']:
        game_logic.replace_carrot(player, 0, unknown[0])
        return

    if (
        max_known_slot is not None
        and max_known_score > s
        and (not unknown or max_known_score > UNKNOWN_EV)
        and s <= 5
    ):
        game_logic.replace_carrot(player, 0, max_known_slot)
        return

    game_logic.discard_from_hand(player, 0)


def _run_power_phase(room, player, cfg):
    power = room.pending_power
    if power == '7':
        known, unknown = _own_slot_knowledge(player)
        if unknown:
            game_logic.use_power_seven(player, unknown[0])
        elif known:
            game_logic.use_power_seven(player, known[-1][0])
        else:
            game_logic.skip_power(player)
        return

    opponents = [
        p for p in game_logic.get_active_players(room)
        if p.id != player.id and p.active_carrot_count() > 0
    ]

    if power == '8':
        if not opponents:
            game_logic.skip_power(player)
            return
        opponents.sort(key=lambda p: (not p.has_claimed_cooked, p.active_carrot_count()))
        target = opponents[0]
        others_mem = ((player.ai_memory or {}).get('others') or {}).get(str(target.id)) or {}
        occupied = [i for i, c in enumerate(target.get_carrots()) if c is not None]
        unknown_opp = [i for i in occupied if str(i) not in others_mem]
        slot = unknown_opp[0] if unknown_opp else occupied[0]
        game_logic.use_power_eight(player, target.id, slot)
        return

    if power == '9':
        if not opponents:
            game_logic.skip_power(player)
            return

        known_own, unknown_own = _own_slot_knowledge(player)
        if not known_own and not unknown_own:
            game_logic.skip_power(player)
            return

        others_mem = (player.ai_memory or {}).get('others') or {}

        if player.ai_difficulty == 'hard':
            cooked_opp = next((opp for opp in opponents if opp.has_claimed_cooked), None)
            if cooked_opp and known_own:
                own_slot, _, own_score = known_own[0]
                cooked_mem = others_mem.get(str(cooked_opp.id)) or {}
                low_cooked = []
                for slot_str, card in cooked_mem.items():
                    slot_i = int(slot_str)
                    if cooked_opp.get_carrot(slot_i) is not None and card_score(card) <= 4:
                        low_cooked.append((slot_i, card_score(card)))
                if low_cooked:
                    low_cooked.sort(key=lambda item: item[1])
                    if own_score > low_cooked[0][1]:
                        game_logic.use_power_nine(player, player.id, own_slot, cooked_opp.id, low_cooked[0][0])
                        return
                if own_score >= 8:
                    target_occ = next(
                        (
                            i for i, c in enumerate(cooked_opp.get_carrots())
                            if c is not None and (
                                str(i) not in cooked_mem
                                or card_score(cooked_mem[str(i)]) < own_score
                            )
                        ),
                        None,
                    )
                    if target_occ is not None:
                        game_logic.use_power_nine(player, player.id, own_slot, cooked_opp.id, target_occ)
                        return

        if cfg['use_other_memory']:
            best_opp = None
            for opp in opponents:
                opp_map = others_mem.get(str(opp.id)) or {}
                for slot_str, card in opp_map.items():
                    slot_i = int(slot_str)
                    if opp.get_carrot(slot_i) is None:
                        continue
                    sc = card_score(card)
                    if best_opp is None or sc < best_opp[2]:
                        best_opp = (opp, slot_i, sc)

            if best_opp is not None and best_opp[2] <= 3:
                opp, opp_slot, opp_score = best_opp
                if known_own and known_own[0][2] > UNKNOWN_EV and known_own[0][2] > opp_score:
                    game_logic.use_power_nine(player, player.id, known_own[0][0], opp.id, opp_slot)
                    return
                if unknown_own and opp_score <= 3:
                    game_logic.use_power_nine(player, player.id, unknown_own[0], opp.id, opp_slot)
                    return
                if known_own and known_own[0][2] > opp_score:
                    game_logic.use_power_nine(player, player.id, known_own[0][0], opp.id, opp_slot)
                    return

        if known_own and known_own[0][2] >= 8:
            own_slot, _, own_score = known_own[0]
            for opp in opponents:
                opp_map = others_mem.get(str(opp.id)) or {}
                for i, c in enumerate(opp.get_carrots()):
                    if c is None:
                        continue
                    known_c = opp_map.get(str(i))
                    if known_c is None or card_score(known_c) < own_score - 2:
                        game_logic.use_power_nine(player, player.id, own_slot, opp.id, i)
                        return

        game_logic.skip_power(player)
        return

    game_logic.skip_power(player)


def _run_end_turn_phase(room, player, cfg):
    if room.players.filter(has_claimed_cooked=True).exists():
        game_logic.end_turn(player)
        return

    known, unknown = _own_slot_knowledge(player)
    known_sum = sum(sc for _, _, sc in known)
    estimated_total = known_sum + (len(unknown) * 6.2)
    active_count = player.active_carrot_count()

    carrot_bonus = 3 if (room.starting_carrots or 4) >= 6 else 0
    should_cook = (
        active_count == 0
        or (
            len(unknown) <= cfg['max_unknown_for_cooked']
            and estimated_total <= cfg['cooked_threshold'] + carrot_bonus
        )
        or (estimated_total <= 4 and len(unknown) <= 1)
    )
    if should_cook:
        game_logic.claim_cooked(player)
    else:
        game_logic.end_turn(player)


def execute_reactive_ai_snap(room, rng=None):
    """Allows an AI player to snap once reactively on a human discard."""
    if room.state != 'playing' or not room.match_open:
        return {'acted': False, 'reason': 'no_snap'}
    snaps = maybe_ai_snap(room, rng=rng, max_snaps=1)
    if snaps:
        room.refresh_from_db()
        return {
            'acted': True,
            'step': 'reactive_snap',
            'snapped_player_id': snaps[0]['player_id'],
            'state': room.state,
            'turn_phase': room.turn_phase,
        }
    return {'acted': False, 'reason': 'no_snap'}


def execute_ai_step(room, expected_player_id=None, expected_phase=None, rng=None):
    """Executes one single phase of an AI player's turn (or one AI snap if match_open).
    Safe to call under Room row lock inside transaction.atomic()."""
    if room.state != 'playing':
        return {'acted': False, 'reason': 'not_playing'}

    players = game_logic.get_active_players(room)
    if not players:
        return {'acted': False, 'reason': 'no_players'}

    current_player = players[room.current_turn_index % len(players)]
    if expected_player_id is not None and current_player.id != expected_player_id:
        return {'acted': False, 'reason': 'turn_changed'}
    if not current_player.is_ai:
        return {'acted': False, 'reason': 'not_ai_turn'}
    if expected_phase is not None and room.turn_phase != expected_phase:
        return {'acted': False, 'reason': 'phase_changed'}

    rng = rng or random
    cfg = _get_cfg(current_player)
    step = room.turn_phase

    if room.turn_phase == 'draw':
        if room.match_open:
            snaps = maybe_ai_snap(room, rng=rng, max_snaps=1)
            if snaps:
                room.refresh_from_db()
                return {
                    'acted': True,
                    'step': 'snap',
                    'player_id': current_player.id,
                    'player_name': current_player.name,
                    'snapped_player_id': snaps[0]['player_id'],
                    'state': room.state,
                    'turn_phase': room.turn_phase,
                }
        _maybe_forget_memory(current_player, cfg, rng=rng)
        if _should_take_discard(current_player, room.get_top_discard(), cfg):
            game_logic.draw_from_discard(current_player)
        else:
            card, err = game_logic.draw_from_deck(current_player)
            if err and room.get_top_discard() and current_player.active_carrot_count() > 0:
                game_logic.draw_from_discard(current_player)
    elif room.turn_phase == 'action':
        _run_action_phase(room, current_player, cfg)
    elif room.turn_phase == 'power':
        _run_power_phase(room, current_player, cfg)
    elif room.turn_phase == 'end_turn':
        if room.match_open:
            snaps = maybe_ai_snap(room, rng=rng, max_snaps=1)
            if snaps:
                room.refresh_from_db()
                return {
                    'acted': True,
                    'step': 'snap',
                    'player_id': current_player.id,
                    'player_name': current_player.name,
                    'snapped_player_id': snaps[0]['player_id'],
                    'state': room.state,
                    'turn_phase': room.turn_phase,
                }
        _run_end_turn_phase(room, current_player, cfg)
    else:
        return {'acted': False, 'reason': 'unknown_phase'}

    room.refresh_from_db()
    return {
        'acted': True,
        'step': step,
        'player_id': current_player.id,
        'player_name': current_player.name,
        'state': room.state,
        'turn_phase': room.turn_phase,
    }


def execute_ai_turn(room, expected_player_id=None, rng=None):
    """Executes one complete AI player turn (and any eligible AI snap).
    Safe to call under Room row lock inside transaction.atomic()."""
    if room.state != 'playing':
        return {'acted': False, 'reason': 'not_playing'}

    players = game_logic.get_active_players(room)
    if not players:
        return {'acted': False, 'reason': 'no_players'}

    current_player = players[room.current_turn_index % len(players)]
    if expected_player_id is not None and current_player.id != expected_player_id:
        return {'acted': False, 'reason': 'turn_changed'}
    if not current_player.is_ai:
        return {'acted': False, 'reason': 'not_ai_turn'}

    rng = rng or random
    cfg = _get_cfg(current_player)

    if room.turn_phase == 'draw' and room.match_open:
        maybe_ai_snap(room, rng=rng)
        room.refresh_from_db()
        current_player.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'draw':
        _maybe_forget_memory(current_player, cfg, rng=rng)
        if _should_take_discard(current_player, room.get_top_discard(), cfg):
            game_logic.draw_from_discard(current_player)
        else:
            card, err = game_logic.draw_from_deck(current_player)
            if err and room.get_top_discard() and current_player.active_carrot_count() > 0:
                game_logic.draw_from_discard(current_player)
        room.refresh_from_db()
        current_player.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'action':
        _run_action_phase(room, current_player, cfg)
        room.refresh_from_db()
        current_player.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'power':
        _run_power_phase(room, current_player, cfg)
        room.refresh_from_db()
        current_player.refresh_from_db()

    if room.state == 'playing' and room.turn_phase == 'end_turn':
        if room.match_open:
            maybe_ai_snap(room, rng=rng)
            room.refresh_from_db()
            current_player.refresh_from_db()
        if room.state == 'playing' and room.turn_phase == 'end_turn':
            _run_end_turn_phase(room, current_player, cfg)
            room.refresh_from_db()

    return {
        'acted': True,
        'player_id': current_player.id,
        'player_name': current_player.name,
        'state': room.state,
    }
