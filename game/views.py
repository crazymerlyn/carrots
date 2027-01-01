from datetime import timedelta
import io
import json
import os
import random
import re
import secrets

import segno

from django.conf import settings
from django.contrib.staticfiles.storage import staticfiles_storage
from django.db import IntegrityError, transaction
from django.db.models import F
from django.http import HttpResponse, HttpResponseRedirect, JsonResponse
from django.shortcuts import render
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from .models import RateLimitBucket, Room, Player
from . import game_logic
from . import ai_player


def _client_ip(request):
    xff = request.META.get('HTTP_X_FORWARDED_FOR', '')
    if xff:
        return xff.split(',')[0].strip()
    return request.META.get('REMOTE_ADDR', 'unknown')


def _increment_rate_limit_bucket(key, window_seconds):
    now = timezone.now()
    next_expiry = now + timedelta(seconds=window_seconds)
    with transaction.atomic():
        bucket = RateLimitBucket.objects.select_for_update().filter(key=key).first()
        if bucket is None:
            try:
                with transaction.atomic():
                    RateLimitBucket.objects.create(
                        key=key, count=1, expires_at=next_expiry
                    )
                    return 1
            except IntegrityError:
                bucket = RateLimitBucket.objects.select_for_update().get(key=key)

        if bucket.expires_at <= now:
            bucket.count = 1
            bucket.expires_at = next_expiry
            bucket.save(update_fields=['count', 'expires_at'])
            return 1

        RateLimitBucket.objects.filter(pk=bucket.pk).update(count=F('count') + 1)
        bucket.refresh_from_db(fields=['count'])
        return bucket.count


def _check_rate_limit(request, bucket, limit, window_seconds=60):
    if not getattr(settings, 'RATELIMIT_ENABLED', True):
        return None
    key = f"rl:{bucket}:{_client_ip(request)}"[:128]
    count = _increment_rate_limit_bucket(key, window_seconds)
    if count > limit:
        resp = json_error("Too many requests. Please wait a moment and try again.", status=429)
        resp['Retry-After'] = str(window_seconds)
        return resp
    return None


def _parse_json_body(request):
    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None, json_error("Invalid JSON")
    if not isinstance(data, dict):
        return None, json_error("JSON body must be an object")
    return data, None


def _maybe_cleanup_stale_rooms():
    if random.random() < 0.10:
        try:
            game_logic.cleanup_stale_rooms(48)
        except Exception:
            pass


def _parse_room_settings(data, room=None):
    starting_carrots = room.starting_carrots if room else 4
    target_score = room.target_score if room else 0
    turn_timer_seconds = room.turn_timer_seconds if room else 0

    if 'starting_carrots' in data and data['starting_carrots'] is not None:
        val = _parse_int(data['starting_carrots'])
        if val not in game_logic.VALID_STARTING_CARROTS:
            return None, json_error("Starting carrots must be 4 or 6")
        starting_carrots = val

    if 'target_score' in data and data['target_score'] is not None:
        val = _parse_int(data['target_score'])
        if val not in game_logic.VALID_TARGET_SCORES:
            return None, json_error("Target score must be 0, 50, or 100")
        target_score = val

    if 'turn_timer_seconds' in data and data['turn_timer_seconds'] is not None:
        val = _parse_int(data['turn_timer_seconds'])
        if val not in game_logic.VALID_TURN_TIMERS:
            return None, json_error("Turn timer must be 0, 20, 30, or 45 seconds")
        turn_timer_seconds = val

    return {
        'starting_carrots': starting_carrots,
        'target_score': target_score,
        'turn_timer_seconds': turn_timer_seconds,
    }, None


def index(request):
    raw_room = request.GET.get('room', '')
    invite_room_code = re.sub(r'[^A-Z0-9]', '', raw_room.upper())[:6]
    if invite_room_code:
        og_title = f"Join Carrots Table {invite_room_code}"
        og_description = "You're invited to play Carrots — memory, bluffing & quick snaps for 2–8 players!"
    else:
        og_title = "Carrots — Memory & Quick-Snap Card Game"
        og_description = "Memory, bluffing & quick snaps for 2–8 players. Play Solo vs AI or challenge friends!"

    context = {
        'invite_room_code': invite_room_code,
        'og_title': og_title,
        'og_description': og_description,
        'canonical_url': (
            request.build_absolute_uri(f'/?room={invite_room_code}')
            if invite_room_code
            else request.build_absolute_uri('/')
        ),
        'og_image_url': request.build_absolute_uri(staticfiles_storage.url('img/og-preview.png')),
        'debug': settings.DEBUG,
    }
    return render(request, 'index.html', context)


def favicon_redirect(request):
    return HttpResponseRedirect(staticfiles_storage.url('favicon.svg'))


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

    if player.is_ai:
        return None, json_error("Seat has been taken over by AI", status=403)

    if player.token:
        provided = _get_provided_token(request, data) or ''
        if not secrets.compare_digest(player.token, provided):
            return None, json_error("Invalid player token", status=403)

    if lock_room:
        try:
            Room.objects.select_for_update().get(pk=player.room_id)
            player = Player.objects.select_related('room').get(id=player_id)
        except (Room.DoesNotExist, Player.DoesNotExist):
            return None, json_error("Player not found", status=404)
        if player.is_ai:
            return None, json_error("Seat has been taken over by AI", status=403)

    return player, None


@csrf_exempt
@require_http_methods(["POST"])
def create_room(request):
    rl_resp = _check_rate_limit(request, 'create_room', limit=20, window_seconds=60)
    if rl_resp:
        return rl_resp

    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    player_name = str(data.get('name', '')).strip()[:20]
    if not player_name:
        return json_error("Name is required")

    room_settings, err_resp = _parse_room_settings(data)
    if err_resp:
        return err_resp

    _maybe_cleanup_stale_rooms()

    room = Room.objects.create(**room_settings)
    player = Player.objects.create(
        room=room,
        name=player_name,
        position=0,
        is_host=True,
    )

    return JsonResponse({
        'room_code': room.code,
        'player_id': player.id,
        'player_token': player.token,
        'position': player.position,
        'is_host': True,
    })


@csrf_exempt
@require_http_methods(["POST"])
def create_solo_game(request):
    rl_resp = _check_rate_limit(request, 'create_solo', limit=20, window_seconds=60)
    if rl_resp:
        return rl_resp

    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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

    room_settings, err_resp = _parse_room_settings(data)
    if err_resp:
        return err_resp

    _maybe_cleanup_stale_rooms()

    with transaction.atomic():
        room = Room.objects.create(**room_settings)
        host = Player.objects.create(
            room=room,
            name=player_name,
            position=0,
            is_ai=False,
            is_host=True,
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
        'is_host': True,
    })


@csrf_exempt
@require_http_methods(["POST"])
def add_bot(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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

        if not game_logic.is_player_host(room, player):
            return json_error("Only the host can add bots")

        existing_count = room.players.count()
        if existing_count >= 8:
            return json_error("Room is full")

        max_pos = room.players.order_by('-position').values_list('position', flat=True).first()
        next_position = 0 if max_pos is None else max_pos + 1

        seed_score = (
            game_logic.get_latecomer_seed_score(room)
            if (room.round_number or 1) > 1 or bool(room.round_history)
            else 0
        )
        bot = Player.objects.create(
            room=room,
            name=ai_player.pick_bot_name(room),
            position=next_position,
            is_ai=True,
            ai_difficulty=difficulty,
            total_score=seed_score,
        )
        room.save(update_fields=['state_version', 'updated_at'])

    return JsonResponse({
        'bot_id': bot.id,
        'name': bot.name,
        'position': bot.position,
        'ai_difficulty': bot.ai_difficulty,
    })


@csrf_exempt
@require_http_methods(["POST"])
def remove_bot(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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

        if not game_logic.is_player_host(room, player):
            return json_error("Only the host can remove bots")

        try:
            bot = Player.objects.get(id=bot_id, room=room)
        except Player.DoesNotExist:
            return json_error("Bot not found")

        if not bot.is_ai:
            return json_error("Cannot remove a human player")

        bot.delete()
        game_logic._repack_positions(room.players.all())
        room.save(update_fields=['state_version', 'updated_at'])

    return JsonResponse({'status': 'bot removed'})


@csrf_exempt
@require_http_methods(["POST"])
def ai_step(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    raw_expected = data.get('expected_player_id')
    expected_player_id = _parse_int(raw_expected) if raw_expected is not None else None
    expected_phase = data.get('expected_phase')
    if expected_phase is not None:
        expected_phase = str(expected_phase).strip()
    mode = str(data.get('mode', 'step')).strip().lower()

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        if player.is_spectator:
            return json_error("Spectators cannot advance AI turns", status=403)

        if mode == 'reactive_snap':
            result = ai_player.execute_reactive_ai_snap(player.room)
        elif mode == 'turn':
            result = ai_player.execute_ai_turn(
                player.room,
                expected_player_id=expected_player_id,
            )
        else:
            result = ai_player.execute_ai_step(
                player.room,
                expected_player_id=expected_player_id,
                expected_phase=expected_phase,
            )

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["POST"])
def join_room(request):
    rl_resp = _check_rate_limit(request, 'join_room', limit=40, window_seconds=60)
    if rl_resp:
        return rl_resp

    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    room_code = str(data.get('room_code', '')).strip().upper()
    player_name = str(data.get('name', '')).strip()[:20]

    if not room_code or not player_name:
        return json_error("Room code and name are required")

    with transaction.atomic():
        try:
            room = Room.objects.select_for_update().get(code=room_code)
        except Room.DoesNotExist:
            return json_error("Room not found")

        existing_count = room.players.count()
        if existing_count >= 8:
            return json_error("Room is full")

        max_pos = room.players.order_by('-position').values_list('position', flat=True).first()
        next_position = 0 if max_pos is None else max_pos + 1

        is_spectator = (room.state != 'waiting')
        seed_score = (
            game_logic.get_latecomer_seed_score(room)
            if (not is_spectator and ((room.round_number or 1) > 1 or bool(room.round_history)))
            else 0
        )
        player = Player.objects.create(
            room=room,
            name=player_name,
            position=next_position,
            is_host=False,
            is_spectator=is_spectator,
            total_score=seed_score,
        )
        if room.state == 'playing':
            game_logic._append_log(room, 'spectator', f"👀 {player_name} joined as a spectator.")
        room.save()

    return JsonResponse({
        'room_code': room.code,
        'player_id': player.id,
        'player_token': player.token,
        'position': player.position,
        'is_host': False,
        'is_spectator': is_spectator,
    })


@csrf_exempt
@require_http_methods(["POST"])
def leave_room_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        result = game_logic.leave_room(player)

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["POST"])
def kick_player_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    target_id = _parse_int(data.get('target_player_id'))
    if target_id is None:
        return json_error("Target player ID required")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        ok, err = game_logic.kick_player(player, target_id)
        if not ok:
            return json_error(err)

    return JsonResponse({'status': 'kicked'})


@csrf_exempt
@require_http_methods(["POST"])
def takeover_bot_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    target_id = _parse_int(data.get('target_player_id'))
    if target_id is None:
        return json_error("Target player ID required")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        target, err = game_logic.convert_player_to_bot(player, target_id)
        if err:
            return json_error(err)

    return JsonResponse({'status': 'taken over', 'player_id': target.id, 'name': target.name})


@csrf_exempt
@require_http_methods(["POST"])
def update_room_settings(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'waiting':
            return json_error("Settings can only be changed in the waiting room")

        if not game_logic.is_player_host(room, player):
            return json_error("Only the host can change room settings")

        parsed, parse_err = _parse_room_settings(data, room=room)
        if parse_err:
            return parse_err

        room.starting_carrots = parsed['starting_carrots']
        room.target_score = parsed['target_score']
        room.turn_timer_seconds = parsed['turn_timer_seconds']
        room.save()

    return JsonResponse({
        'starting_carrots': room.starting_carrots,
        'target_score': room.target_score,
        'turn_timer_seconds': room.turn_timer_seconds,
    })


@csrf_exempt
@require_http_methods(["POST"])
def timeout_turn_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        result = game_logic.auto_play_timed_out_turn(player.room)

    return JsonResponse(result)


@csrf_exempt
@require_http_methods(["GET", "POST"])
def cron_cleanup_rooms(request):
    expected = os.environ.get('CRON_SECRET', '')
    auth_header = request.headers.get('Authorization', '')
    provided = auth_header[7:].strip() if auth_header.startswith('Bearer ') else ''
    if not expected or not secrets.compare_digest(expected, provided):
        return json_error("Forbidden", status=403)

    deleted = game_logic.cleanup_stale_rooms(48)
    RateLimitBucket.objects.filter(expires_at__lt=timezone.now()).delete()
    return JsonResponse({'deleted_rooms': deleted})


@csrf_exempt
@require_http_methods(["POST"])
def react_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    emoji = str(data.get('emoji', '')).strip()
    if emoji not in game_logic.ALLOWED_REACTIONS:
        return json_error("Invalid reaction")

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        rl_resp = _check_rate_limit(request, f'react:{player.id}', limit=6, window_seconds=10)
        if rl_resp:
            return rl_resp

        entry, error = game_logic.add_reaction(player, emoji)
        if error:
            return json_error(error)

    return JsonResponse({'reaction': entry})


@csrf_exempt
@require_http_methods(["GET"])
def room_qr_svg(request, room_code):
    code = room_code.strip().upper()
    if not re.fullmatch(r'[A-Z0-9]{4,8}', code):
        return json_error("Invalid room code", status=400)

    if not Room.objects.filter(code=code).exists():
        return json_error("Room not found", status=404)

    invite_url = request.build_absolute_uri(f'/?room={code}')
    qr = segno.make(invite_url, error='m')
    buf = io.BytesIO()
    qr.save(buf, kind='svg', scale=5, border=2, dark='#102a1d', light='#fffdf9', xmldecl=False)
    resp = HttpResponse(buf.getvalue(), content_type='image/svg+xml')
    resp['Cache-Control'] = 'public, max-age=86400'
    return resp


@csrf_exempt
@require_http_methods(["POST"])
def start_game(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'waiting':
            return json_error("Game already started")

        if room.players.count() < 2:
            return json_error("Need at least 2 players")

        if not game_logic.is_player_host(room, player):
            return json_error("Only the host can start the game")

        game_logic.start_game(room, increment_round=False)

    return JsonResponse({'status': 'Game started'})


@csrf_exempt
@require_http_methods(["POST"])
def play_again(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        room = player.room
        if room.state != 'finished':
            return json_error("Game is not finished yet")

        if room.players.count() < 2:
            return json_error("Need at least 2 players")

        if not game_logic.is_player_host(room, player):
            return json_error("Only the host can start a new round")

        reset_match = bool(data.get('reset_match')) or game_logic.get_match_summary(room)['match_over']
        game_logic.start_game(room, increment_round=not reset_match, reset_match=reset_match)

    return JsonResponse({
        'status': 'New round started',
        'round_number': room.round_number,
        'reset_match': reset_match,
    })


@csrf_exempt
@require_http_methods(["POST"])
def return_to_waiting_view(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        ok, error = game_logic.return_to_waiting_room(player)
        if not ok:
            return json_error(error)

    return JsonResponse({'status': 'waiting'})


@csrf_exempt
@require_http_methods(["GET"])
def game_state(request, room_code):
    room_code = room_code.upper()

    try:
        room = Room.objects.get(code=room_code)
    except Room.DoesNotExist:
        return json_error("Room not found", status=404)

    authed_player_id = None
    raw_player_id = request.GET.get('player_id')
    if raw_player_id is not None:
        parsed_id = _parse_int(raw_player_id)
        if parsed_id is None:
            return json_error("Invalid player ID", status=400)
        try:
            viewer = Player.objects.get(id=parsed_id, room=room)
        except Player.DoesNotExist:
            return json_error("Player not found", status=404)
        if viewer.is_ai:
            return json_error("Seat has been taken over by AI", status=403)
        if viewer.token:
            provided = _get_provided_token(request) or ''
            if not secrets.compare_digest(viewer.token, provided):
                return json_error("Invalid player token", status=403)
        authed_player_id = viewer.id

    etag = f'W/"r{room.id}-v{room.state_version}-p{authed_player_id or 0}"'
    inm = request.headers.get('If-None-Match', '')
    if inm and any(tag.strip() == etag for tag in inm.split(',')):
        resp = HttpResponse(status=304)
        resp['ETag'] = etag
        resp['Cache-Control'] = 'no-cache'
        return resp

    players_list = list(room.players.all().order_by('position'))
    active_players = [p for p in players_list if not p.is_spectator]
    host_player = game_logic.get_host_player(room)
    cooked_by_id = None
    players_data = []

    for player in players_list:
        if player.has_claimed_cooked and not player.is_spectator:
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
            'total_score': player.total_score or 0,
            'is_ai': player.is_ai,
            'ai_difficulty': player.ai_difficulty if player.is_ai else None,
            'is_host': bool(host_player and player.id == host_player.id),
            'is_spectator': player.is_spectator,
        }
        if is_owner:
            player_data['hand'] = player.hand
        players_data.append(player_data)

    current_player = None
    is_final_turn = False
    if active_players and room.state == 'playing':
        cur_p = active_players[room.current_turn_index % len(active_players)]
        current_player = cur_p.id
        is_final_turn = cur_p.has_claimed_cooked

    response = JsonResponse({
        'room_code': room.code,
        'state': room.state,
        'state_version': room.state_version,
        'round_number': room.round_number,
        'starting_carrots': room.starting_carrots,
        'target_score': room.target_score,
        'turn_timer_seconds': room.turn_timer_seconds,
        'turn_started_at': room.turn_started_at.isoformat() if room.turn_started_at else None,
        'finished_at': room.finished_at.isoformat() if room.finished_at else None,
        'server_time': timezone.now().isoformat(),
        'host_player_id': host_player.id if host_player else None,
        'turn_phase': room.turn_phase,
        'drawn_source': room.drawn_source or None,
        'pending_power': room.pending_power or None,
        'match_open': room.match_open,
        'cooked_by_id': cooked_by_id,
        'is_final_turn': is_final_turn,
        'deck_count': len(room.deck),
        'discard_pile': room.discard_pile[-1] if room.discard_pile else None,
        'discard_count': len(room.discard_pile),
        'recent_discards': list(room.discard_pile[-5:]),
        'current_player_id': current_player,
        'action_log': list(room.action_log or []),
        'reactions': list(room.reactions or []),
        'players': players_data,
    })
    response['ETag'] = etag
    response['Cache-Control'] = 'no-cache'
    return response


@csrf_exempt
@require_http_methods(["POST"])
def acknowledge_peek(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        player, err_resp = _get_authenticated_player(request, data, lock_room=True)
        if err_resp:
            return err_resp

        game_logic.acknowledge_peek(player)
        player.room.save(update_fields=['state_version', 'updated_at'])

    return JsonResponse({'status': 'ok'})


@csrf_exempt
@require_http_methods(["POST"])
def draw_card(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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

        if card is None:
            return JsonResponse({'card': None, 'source': source, 'deck_exhausted': True})

    return JsonResponse({'card': card, 'source': source})


@csrf_exempt
@require_http_methods(["POST"])
def discard_card(request):
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    raw_hand_idx = data.get('hand_card_index')
    if raw_hand_idx is None:
        hand_card_index = 0
    else:
        hand_card_index = _parse_int(raw_hand_idx)
        if hand_card_index is None:
            return json_error("Invalid hand card index")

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

    raw_hand_idx = data.get('hand_card_index')
    if raw_hand_idx is None:
        hand_card_index = 0
    else:
        hand_card_index = _parse_int(raw_hand_idx)
        if hand_card_index is None:
            return json_error("Invalid hand card index")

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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
    data, err_resp = _parse_json_body(request)
    if err_resp:
        return err_resp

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
        return json_error("Room not found", status=404)

    scores_data = game_logic.calculate_scores(room)
    summary = game_logic.get_match_summary(room)

    return JsonResponse({
        'room_code': room.code,
        'state': room.state,
        'state_version': room.state_version,
        'round_number': room.round_number,
        'finished_at': room.finished_at.isoformat() if room.finished_at else None,
        'scores': scores_data,
        'target_score': summary['target_score'],
        'match_over': summary['match_over'],
        'match_winner_ids': summary['match_winner_ids'],
        'round_history': summary['round_history'],
    })
