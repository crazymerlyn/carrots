import json
import secrets

from django.db import transaction
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from .models import Room, Player
from . import game_logic
from . import ai_player


def json_error(message, status=400):
    return JsonResponse({'error': message}, status=status)


def _parse_int(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _get_provided_token(request, data=None):
    token = request.headers.get('X-Player-Token')
    if not token and data is not None:
        token = data.get('player_token')
    if not token:
        token = request.GET.get('player_token')
    return token


def _get_authenticated_player(request, data=None, lock_room=False):
    raw_id = data.get('player_id') if data is not None else request.GET.get('player_id')
    player_id = _parse_int(raw_id)
    if player_id is None:
        return None, json_error("Player ID required")

    try:
        player = Player.objects.select_related('room').get(id=player_id)
    except Player.DoesNotExist:
        return None, json_error("Player not found")

    if player.token:
        provided = _get_provided_token(request, data) or ''
        if not secrets.compare_digest(player.token, provided):
            return None, json_error("Invalid player token", status=403)

    if lock_room:
        Room.objects.select_for_update().get(pk=player.room_id)
        player = Player.objects.select_related('room').get(id=player_id)

    return player, None


@csrf_exempt
@require_http_methods(["POST"])
def create_room(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    player_name = str(data.get('name', '')).strip()[:20]
    if not player_name:
        return json_error("Name is required")

    room = Room.objects.create()
    player = Player.objects.create(
        room=room,
        name=player_name,
        position=0,
    )

    return JsonResponse({
        'room_code': room.code,
        'player_id': player.id,
        'player_token': player.token,
        'position': player.position,
    })


@csrf_exempt
@require_http_methods(["POST"])
def create_solo_game(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    player_name = str(data.get('name', '')).strip()[:20]
    if not player_name:
        return json_error("Name is required")

    raw_bots = data.get('num_bots', 2)
    num_bots = _parse_int(raw_bots)
    if num_bots is None or num_bots < 1 or num_bots > 7:
        return json_error("Number of AI opponents must be between 1 and 7")

    difficulty = str(data.get('difficulty', 'medium')).strip().lower()
    if difficulty not in ('easy', 'medium', 'hard'):
        return json_error("Difficulty must be easy, medium, or hard")

    with transaction.atomic():
        room = Room.objects.create()
        host = Player.objects.create(
            room=room,
            name=player_name,
            position=0,
            is_ai=False,
        )
        for pos in range(1, num_bots + 1):
            Player.objects.create(
                room=room,
                name=ai_player.pick_bot_name(room),
                position=pos,
                is_ai=True,
                ai_difficulty=difficulty,
            )
        game_logic.start_game(room, increment_round=False)

    return JsonResponse({
        'room_code': room.code,
        'player_id': host.id,
        'player_token': host.token,
        'position': host.position,
    })


@csrf_exempt
@require_http_methods(["POST"])
def add_bot(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    difficulty = str(data.get('difficulty', 'medium')).strip().lower()
    if difficulty not in ('easy', 'medium', 'hard'):
        return json_error("Difficulty must be easy, medium, or hard")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'waiting':
            return json_error("Can only add bots in the waiting room")

        if player.position != 0:
            return json_error("Only the host can add bots")

        existing_count = room.players.count()
        if existing_count >= 8:
            return json_error("Room is full")

        bot = Player.objects.create(
            room=room,
            name=ai_player.pick_bot_name(room),
            position=existing_count,
            is_ai=True,
            ai_difficulty=difficulty,
        )

    return JsonResponse({
        'bot_id': bot.id,
        'name': bot.name,
        'position': bot.position,
        'ai_difficulty': bot.ai_difficulty,
    })


@csrf_exempt
@require_http_methods(["POST"])
def remove_bot(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    bot_id = _parse_int(data.get('bot_player_id'))
    if bot_id is None:
        return json_error("Bot player ID required")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'waiting':
            return json_error("Can only remove bots in the waiting room")

        if player.position != 0:
            return json_error("Only the host can remove bots")

        try:
            bot = Player.objects.get(id=bot_id, room=room)
        except Player.DoesNotExist:
            return json_error("Bot not found")

        if not bot.is_ai:
            return json_error("Cannot remove a human player")

        bot.delete()
        for idx, remaining in enumerate(room.players.all().order_by('position')):
            if remaining.position != idx:
                remaining.position = idx
                remaining.save(update_fields=['position'])

    return JsonResponse({'status': 'bot removed'})


@csrf_exempt
@require_http_methods(["POST"])
def ai_step(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    raw_expected = data.get('expected_player_id')
    expected_player_id = _parse_int(raw_expected) if raw_expected is not None else None

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        result = ai_player.execute_ai_turn(
            player.room,
            expected_player_id=expected_player_id,
        )

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["POST"])
def join_room(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    room_code = str(data.get('room_code', '')).strip().upper()
    player_name = str(data.get('name', '')).strip()[:20]

    if not room_code or not player_name:
        return json_error("Room code and name are required")

    with transaction.atomic():
        try:
            room = Room.objects.select_for_update().get(code=room_code)
        except Room.DoesNotExist:
            return json_error("Room not found")

        if room.state != 'waiting':
            return json_error("Game already in progress")

        existing_count = room.players.count()
        if existing_count >= 8:
            return json_error("Room is full")

        player = Player.objects.create(
            room=room,
            name=player_name,
            position=existing_count,
        )

    return JsonResponse({
        'room_code': room.code,
        'player_id': player.id,
        'player_token': player.token,
        'position': player.position,
    })


@csrf_exempt
@require_http_methods(["POST"])
def start_game(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'waiting':
            return json_error("Game already started")

        if room.players.count() < 2:
            return json_error("Need at least 2 players")

        if player.position != 0:
            return json_error("Only the host can start the game")

        game_logic.start_game(room, increment_round=False)

    return JsonResponse({'status': 'Game started'})


@csrf_exempt
@require_http_methods(["POST"])
def play_again(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'finished':
            return json_error("Game is not finished yet")

        if room.players.count() < 2:
            return json_error("Need at least 2 players")

        if player.position != 0:
            return json_error("Only the host can start a new round")

        game_logic.start_game(room, increment_round=True)

    return JsonResponse({'status': 'New round started', 'round_number': room.round_number})


@csrf_exempt
@require_http_methods(["GET"])
def game_state(request, room_code):
    room_code = room_code.upper()

    try:
        room = Room.objects.get(code=room_code)
    except Room.DoesNotExist:
        return json_error("Room not found")

    authed_player_id = None
    raw_player_id = request.GET.get('player_id')
    if raw_player_id is not None:
        parsed_id = _parse_int(raw_player_id)
        if parsed_id is not None:
            try:
                viewer = Player.objects.get(id=parsed_id, room=room)
            except Player.DoesNotExist:
                return json_error("Player not found")
            if viewer.token:
                provided = _get_provided_token(request) or ''
                if not secrets.compare_digest(viewer.token, provided):
                    return json_error("Invalid player token", status=403)
            authed_player_id = viewer.id

    players_list = list(room.players.all().order_by('position'))
    cooked_by_id = None
    players_data = []

    for player in players_list:
        if player.has_claimed_cooked:
            cooked_by_id = player.id

        is_owner = (authed_player_id is not None and authed_player_id == player.id)
        peek_slots = set(player.peekable_slots or [])
        carrots = []

        for i, carrot in enumerate(player.get_carrots()):
            if carrot is None:
                carrots.append({'card': None, 'empty': True, 'peeking': False})
            elif room.state == 'finished':
                carrots.append({'card': carrot, 'empty': False, 'peeking': False})
            elif is_owner and i in peek_slots:
                carrots.append({'card': carrot, 'empty': False, 'peeking': True})
            else:
                carrots.append({'card': None, 'empty': False, 'peeking': False})

        player_data = {
            'id': player.id,
            'name': player.name,
            'position': player.position,
            'carrots': carrots,
            'active_carrot_count': player.active_carrot_count(),
            'hand_count': len(player.hand),
            'has_claimed_cooked': player.has_claimed_cooked,
            'wins': player.wins or 0,
            'is_ai': player.is_ai,
            'ai_difficulty': player.ai_difficulty if player.is_ai else None,
        }
        if is_owner:
            player_data['hand'] = player.hand
        players_data.append(player_data)

    current_player = None
    is_final_turn = False
    if players_list and room.state == 'playing':
        cur_p = players_list[room.current_turn_index % len(players_list)]
        current_player = cur_p.id
        is_final_turn = cur_p.has_claimed_cooked

    return JsonResponse({
        'room_code': room.code,
        'state': room.state,
        'round_number': room.round_number,
        'turn_phase': room.turn_phase,
        'drawn_source': room.drawn_source or None,
        'pending_power': room.pending_power or None,
        'match_open': room.match_open,
        'cooked_by_id': cooked_by_id,
        'is_final_turn': is_final_turn,
        'deck_count': len(room.deck),
        'discard_pile': room.discard_pile[-1] if room.discard_pile else None,
        'discard_count': len(room.discard_pile),
        'current_player_id': current_player,
        'action_log': list(room.action_log or []),
        'players': players_data,
    })


@csrf_exempt
@require_http_methods(["POST"])
def acknowledge_peek(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        game_logic.acknowledge_peek(player)

    return JsonResponse({'status': 'ok'})


@csrf_exempt
@require_http_methods(["POST"])
def draw_card(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    source = data.get('source', 'deck')

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        if source == 'deck':
            card, error = game_logic.draw_from_deck(player)
        elif source == 'discard':
            card, error = game_logic.draw_from_discard(player)
        else:
            return json_error("Invalid source")

        if error:
            return json_error(error)

    return JsonResponse({'card': card, 'source': source})


@csrf_exempt
@require_http_methods(["POST"])
def discard_card(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    hand_card_index = _parse_int(data.get('hand_card_index', 0))
    if hand_card_index is None:
        hand_card_index = 0

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        card, error = game_logic.discard_from_hand(player, hand_card_index)
        if error:
            return json_error(error)

        player.room.refresh_from_db()
        power_triggered = player.room.pending_power or None

    return JsonResponse({'card': card, 'power_triggered': power_triggered})


@csrf_exempt
@require_http_methods(["POST"])
def replace_carrot_view(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    hand_card_index = _parse_int(data.get('hand_card_index', 0))
    if hand_card_index is None:
        hand_card_index = 0

    carrot_index = _parse_int(data.get('carrot_index'))
    if carrot_index is None:
        return json_error("Carrot index required")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        result, error = game_logic.replace_carrot(player, hand_card_index, carrot_index)
        if error:
            return json_error(error)

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["POST"])
def claim_cooked_view(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        success, error = game_logic.claim_cooked(player)
        if error:
            return json_error(error)

    return JsonResponse({'status': 'cooked claimed'})


@csrf_exempt
@require_http_methods(["POST"])
def end_turn_view(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        success, error = game_logic.end_turn(player)
        if error:
            return json_error(error)

    return JsonResponse({'status': 'turn ended'})


@csrf_exempt
@require_http_methods(["POST"])
def skip_power_view(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        success, error = game_logic.skip_power(player)
        if error:
            return json_error(error)

    return JsonResponse({'status': 'power skipped'})


@csrf_exempt
@require_http_methods(["POST"])
def use_power(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    power = str(data.get('power', ''))

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        if power == '7':
            target_carrot_index = _parse_int(data.get('target_carrot_index'))
            if target_carrot_index is None:
                return json_error("Target carrot index required")

            carrot, error = game_logic.use_power_seven(player, target_carrot_index)
            if error:
                return json_error(error)

            return JsonResponse({'carrot': carrot})

        elif power == '8':
            target_player_id = _parse_int(data.get('target_player_id'))
            target_carrot_index = _parse_int(data.get('target_carrot_index'))
            if target_player_id is None or target_carrot_index is None:
                return json_error("Target player and carrot index required")

            carrot, error = game_logic.use_power_eight(
                player, target_player_id, target_carrot_index
            )
            if error:
                return json_error(error)

            return JsonResponse({'carrot': carrot})

        elif power == '9':
            carrot1_player_id = _parse_int(data.get('carrot1_player_id'))
            carrot1_index = _parse_int(data.get('carrot1_index'))
            carrot2_player_id = _parse_int(data.get('carrot2_player_id'))
            carrot2_index = _parse_int(data.get('carrot2_index'))

            if any(v is None for v in (carrot1_player_id, carrot1_index, carrot2_player_id, carrot2_index)):
                return json_error("All swap parameters required")

            success, error = game_logic.use_power_nine(
                player,
                carrot1_player_id,
                carrot1_index,
                carrot2_player_id,
                carrot2_index,
            )
            if error:
                return json_error(error)

            return JsonResponse({'status': 'swap completed'})

        else:
            return json_error("Invalid power")


@csrf_exempt
@require_http_methods(["POST"])
def try_match(request):
    try:
        data = json.loads(request.body)
    except json.JSONDecodeError:
        return json_error("Invalid JSON")

    carrot_index = _parse_int(data.get('carrot_index'))
    if carrot_index is None:
        return json_error("Carrot index required")

    raw_target = data.get('target_player_id')
    target_player_id = _parse_int(raw_target) if raw_target is not None else None
    if raw_target is not None and target_player_id is None:
        return json_error("Invalid target player ID")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        result, error = game_logic.try_match_carrot(
            player, carrot_index, target_player_id=target_player_id
        )
        if error:
            return json_error(error)

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["GET"])
def scores(request, room_code):
    room_code = room_code.upper()

    try:
        room = Room.objects.get(code=room_code)
    except Room.DoesNotExist:
        return json_error("Room not found")

    scores_data = game_logic.calculate_scores(room)

    return JsonResponse({
        'room_code': room.code,
        'state': room.state,
        'round_number': room.round_number,
        'scores': scores_data,
    })
