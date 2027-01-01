from datetime import timedelta
import json
import os
import random
from io import StringIO
from unittest.mock import patch

from django.apps import apps
from django.core.cache import cache
from django.core.management import call_command
from django.test import TestCase, Client, override_settings
from django.utils import timezone
from importlib import import_module

from .models import Room, Player, create_deck, card_score, card_key, card_label, generate_room_code, SUITS, VALUES
from . import game_logic
from . import ai_player


def make_card(value, suit='hearts'):
    return {'value': value, 'suit': suit}


def create_started_game(num_players=2):
    """Create a room with N players, start the game, and return (room, players)."""
    room = Room.objects.create()
    players = []
    for i in range(num_players):
        p = Player.objects.create(room=room, name=f'P{i}', position=i)
        players.append(p)
    game_logic.start_game(room)
    room.refresh_from_db()
    for p in players:
        p.refresh_from_db()
    return room, players


def auth_headers(player):
    return {'HTTP_X_PLAYER_TOKEN': player.token}


# ---------------------------------------------------------------------------
# Pure unit tests
# ---------------------------------------------------------------------------
class TestCardFunctions(TestCase):

    def test_card_score_number_cards(self):
        for v in ['2', '3', '4', '5', '6', '7', '8', '9', '10']:
            self.assertEqual(card_score(make_card(v)), int(v))

    def test_card_score_jack_and_queen(self):
        self.assertEqual(card_score(make_card('J')), 10)
        self.assertEqual(card_score(make_card('Q')), 10)

    def test_card_score_king_black(self):
        self.assertEqual(card_score(make_card('K', 'spades')), 10)
        self.assertEqual(card_score(make_card('K', 'clubs')), 10)

    def test_card_score_king_red(self):
        self.assertEqual(card_score(make_card('K', 'hearts')), -1)
        self.assertEqual(card_score(make_card('K', 'diamonds')), -1)

    def test_card_score_ace(self):
        self.assertEqual(card_score(make_card('A')), 1)

    def test_card_key_and_label(self):
        self.assertEqual(card_key(make_card('7', 'hearts')), '7_of_hearts')
        self.assertEqual(card_label(make_card('K', 'spades')), 'K♠')

    def test_create_deck_52_unique_cards(self):
        deck = create_deck()
        self.assertEqual(len(deck), 52)
        self.assertEqual({c['suit'] for c in deck}, set(SUITS))
        self.assertEqual({c['value'] for c in deck}, set(VALUES))
        self.assertEqual(len({card_key(c) for c in deck}), 52)


# ---------------------------------------------------------------------------
# Game logic unit & integration tests
# ---------------------------------------------------------------------------
class TestStartGame(TestCase):

    def test_deals_4_cards_and_starter_discard(self):
        room, players = create_started_game(3)
        for p in players:
            self.assertEqual(len(p.get_carrots()), 4)
            self.assertEqual(p.active_carrot_count(), 4)
            self.assertEqual(p.hand, [])
            self.assertEqual(sorted(p.peekable_slots), [2, 3])
            self.assertFalse(p.has_claimed_cooked)
        # 52 - (4 * 3) - 1 starter discard = 39
        self.assertEqual(len(room.deck), 39)
        self.assertEqual(len(room.discard_pile), 1)
        self.assertEqual(room.state, 'playing')
        self.assertEqual(room.turn_phase, 'draw')
        self.assertFalse(room.match_open)
        self.assertEqual(room.current_turn_index, 0)

    def test_start_game_cards_unique_across_table(self):
        room, players = create_started_game(4)
        seen = []
        for p in players:
            seen.extend(card_key(c) for c in p.get_carrots())
        seen.extend(card_key(c) for c in room.deck)
        seen.extend(card_key(c) for c in room.discard_pile)
        self.assertEqual(len(seen), 52)
        self.assertEqual(len(set(seen)), 52)

    def test_rematch_increments_round_and_rotates_starter(self):
        room, players = create_started_game(2)
        game_logic.start_game(room, increment_round=True)
        room.refresh_from_db()
        self.assertEqual(room.round_number, 2)
        self.assertEqual(room.current_turn_index, 1)


class TestDrawAndDiscardAndReplace(TestCase):

    def setUp(self):
        self.room, self.players = create_started_game(2)
        self.p0 = self.players[0]
        self.p1 = self.players[1]

    def test_draw_from_deck_clears_peek_and_enters_action_phase(self):
        card, err = game_logic.draw_from_deck(self.p0)
        self.assertIsNone(err)
        self.p0.refresh_from_db()
        self.room.refresh_from_db()
        self.assertEqual(self.p0.hand, [card])
        self.assertEqual(self.p0.peekable_slots, [])
        self.assertEqual(self.room.turn_phase, 'action')
        self.assertEqual(self.room.drawn_source, 'deck')
        self.assertFalse(self.room.match_open)

    def test_draw_not_your_turn(self):
        card, err = game_logic.draw_from_deck(self.p1)
        self.assertIsNone(card)
        self.assertEqual(err, "Not your turn")

    def test_draw_reshuffles_discard_when_deck_empty(self):
        c1 = make_card('2', 'hearts')
        c2 = make_card('3', 'clubs')
        top = make_card('K', 'spades')
        self.room.deck = []
        self.room.discard_pile = [c1, c2, top]
        self.room.save()

        card, err = game_logic.draw_from_deck(self.p0)
        self.assertIsNone(err)
        self.assertIn(card, [c1, c2])
        self.room.refresh_from_db()
        self.assertEqual(self.room.discard_pile, [top])
        self.assertEqual(len(self.room.deck), 1)

    def test_draw_from_discard_blocks_direct_rediscard(self):
        top = self.room.get_top_discard()
        card, err = game_logic.draw_from_discard(self.p0)
        self.assertIsNone(err)
        self.assertEqual(card, top)

        discarded, err = game_logic.discard_from_hand(self.p0)
        self.assertIsNone(discarded)
        self.assertEqual(err, "You can only discard a card drawn from the deck")

    def test_draw_from_discard_fails_if_no_active_carrots(self):
        self.p0.carrots = [None, None, None, None]
        self.p0.save()
        card, err = game_logic.draw_from_discard(self.p0)
        self.assertIsNone(card)
        self.assertEqual(err, "No carrots left to replace with discard card")

    def test_discard_non_power_enters_end_turn_and_opens_match(self):
        self.room.deck = [make_card('4', 'clubs')]
        self.room.save()
        game_logic.draw_from_deck(self.p0)

        card, err = game_logic.discard_from_hand(self.p0)
        self.assertIsNone(err)
        self.assertEqual(card['value'], '4')
        self.room.refresh_from_db()
        self.assertEqual(self.room.turn_phase, 'end_turn')
        self.assertTrue(self.room.match_open)
        self.assertEqual(self.room.pending_power, '')

    def test_replace_carrot_places_face_down_and_triggers_power_on_old_card(self):
        self.p0.set_carrot(2, make_card('8', 'diamonds'))
        self.p0.save()
        self.room.deck = [make_card('2', 'spades')]
        self.room.save()

        game_logic.draw_from_deck(self.p0)
        res, err = game_logic.replace_carrot(self.p0, 0, 2)
        self.assertIsNone(err)
        self.assertEqual(res['old_card']['value'], '8')
        self.assertEqual(res['power_triggered'], '8')

        self.p0.refresh_from_db()
        self.room.refresh_from_db()
        self.assertEqual(self.p0.get_carrot(2), make_card('2', 'spades'))
        self.assertNotIn(2, self.p0.peekable_slots)
        self.assertEqual(self.room.turn_phase, 'power')
        self.assertEqual(self.room.pending_power, '8')
        self.assertTrue(self.room.match_open)

    def test_replace_empty_slot_rejected(self):
        self.p0.set_carrot(0, None)
        self.p0.save()
        self.room.deck = [make_card('4', 'hearts')]
        self.room.save()
        game_logic.draw_from_deck(self.p0)

        res, err = game_logic.replace_carrot(self.p0, 0, 0)
        self.assertIsNone(res)
        self.assertEqual(err, "No carrot at that position")


class TestPowers(TestCase):

    def setUp(self):
        self.room, self.players = create_started_game(2)
        self.p0 = self.players[0]
        self.p1 = self.players[1]

    def _discard_power(self, value):
        self.room.deck = [make_card(value, 'spades')]
        self.room.save()
        self.p0.refresh_from_db()
        game_logic.draw_from_deck(self.p0)
        game_logic.discard_from_hand(self.p0)
        self.room.refresh_from_db()
        self.p0.refresh_from_db()

    def test_power_seven_peeks_privately_without_exposing_to_state(self):
        expected = make_card('A', 'clubs')
        self.p0.set_carrot(0, expected)
        self.p0.save()
        self._discard_power('7')

        carrot, err = game_logic.use_power_seven(self.p0, 0)
        self.assertIsNone(err)
        self.assertEqual(carrot, expected)
        self.p0.refresh_from_db()
        self.room.refresh_from_db()
        self.assertNotIn(0, self.p0.peekable_slots)
        self.assertEqual(self.room.turn_phase, 'end_turn')

    def test_power_eight_peeks_opponent_and_rejects_self(self):
        opp_card = make_card('Q', 'diamonds')
        self.p1.set_carrot(1, opp_card)
        self.p1.save()
        self._discard_power('8')

        _, err = game_logic.use_power_eight(self.p0, self.p0.id, 0)
        self.assertEqual(err, "Cannot target yourself with 8")

        carrot, err = game_logic.use_power_eight(self.p0, self.p1.id, 1)
        self.assertIsNone(err)
        self.assertEqual(carrot, opp_card)

    def test_power_nine_swaps_and_clears_peekable_slots(self):
        c0 = make_card('2', 'hearts')
        c1 = make_card('K', 'hearts')
        self.p0.set_carrot(2, c0)
        self.p1.set_carrot(3, c1)
        self.p0.save()
        self.p1.save()
        self._discard_power('9')

        ok, err = game_logic.use_power_nine(self.p0, self.p0.id, 2, self.p1.id, 3)
        self.assertTrue(ok)
        self.assertIsNone(err)

        self.p0.refresh_from_db()
        self.p1.refresh_from_db()
        self.assertEqual(self.p0.get_carrot(2), c1)
        self.assertEqual(self.p1.get_carrot(3), c0)
        self.assertNotIn(2, self.p0.peekable_slots)
        self.assertNotIn(3, self.p1.peekable_slots)

    def test_power_nine_same_player_two_slots_and_invalid_player(self):
        c0 = make_card('3', 'clubs')
        c1 = make_card('5', 'spades')
        self.p1.set_carrot(0, c0)
        self.p1.set_carrot(1, c1)
        self.p1.save()
        self._discard_power('9')

        # Same exact slot rejected
        ok, err = game_logic.use_power_nine(self.p0, self.p1.id, 0, self.p1.id, 0)
        self.assertFalse(ok)
        self.assertEqual(err, "Select two different carrots to swap")

        # Nonexistent player handled cleanly
        ok, err = game_logic.use_power_nine(self.p0, 99999, 0, 99999, 1)
        self.assertFalse(ok)
        self.assertEqual(err, "Player not found")

        # Valid same-player different-slot swap
        ok, err = game_logic.use_power_nine(self.p0, self.p1.id, 0, self.p1.id, 1)
        self.assertTrue(ok)
        self.assertIsNone(err)
        self.p1.refresh_from_db()
        self.assertEqual(self.p1.get_carrot(0), c1)
        self.assertEqual(self.p1.get_carrot(1), c0)

    def test_power_rejected_without_pending_power_and_skip_works(self):
        _, err = game_logic.use_power_seven(self.p0, 0)
        self.assertIn("not allowed", err.lower())

        self._discard_power('7')
        ok, err = game_logic.skip_power(self.p0)
        self.assertTrue(ok)
        self.assertIsNone(err)
        self.room.refresh_from_db()
        self.assertEqual(self.room.turn_phase, 'end_turn')
        self.assertEqual(self.room.pending_power, '')


class TestMatching(TestCase):

    def setUp(self):
        self.room, self.players = create_started_game(2)
        self.p0 = self.players[0]
        self.p1 = self.players[1]
        self.room.discard_pile = [make_card('5', 'hearts')]
        self.room.match_open = True
        self.room.save()

    def test_match_succeeds_by_rank_and_allows_chained_snaps(self):
        self.p1.set_carrot(1, make_card('5', 'spades'))
        self.p1.set_carrot(2, make_card('5', 'clubs'))
        self.p1.save()
        self.p0.set_carrot(0, make_card('5', 'diamonds'))
        self.p0.save()

        # First snap succeeds and keeps match_open=True
        res, err = game_logic.try_match_carrot(self.p1, 1)
        self.assertIsNone(err)
        self.assertTrue(res['matched'])
        self.assertEqual(res['penalties_added'], 0)

        self.p1.refresh_from_db()
        self.room.refresh_from_db()
        self.assertIsNone(self.p1.get_carrot(1))
        self.assertEqual(self.p1.active_carrot_count(), 3)
        self.assertTrue(self.room.match_open)
        self.assertEqual(self.room.get_top_discard(), make_card('5', 'spades'))

        # Second snap on equivalent 5 succeeds (another player)
        res2, err2 = game_logic.try_match_carrot(self.p0, 0)
        self.assertIsNone(err2)
        self.assertTrue(res2['matched'])
        self.p0.refresh_from_db()
        self.room.refresh_from_db()
        self.assertIsNone(self.p0.get_carrot(0))
        self.assertTrue(self.room.match_open)
        self.assertEqual(self.room.get_top_discard(), make_card('5', 'diamonds'))

        # Third snap on equivalent 5 also succeeds (same player chaining!)
        res3, err3 = game_logic.try_match_carrot(self.p1, 2)
        self.assertIsNone(err3)
        self.assertTrue(res3['matched'])
        self.p1.refresh_from_db()
        self.room.refresh_from_db()
        self.assertIsNone(self.p1.get_carrot(2))
        self.assertTrue(self.room.match_open)
        self.assertEqual(self.room.get_top_discard(), make_card('5', 'clubs'))

    def test_cannot_match_opponent_carrot(self):
        res, err = game_logic.try_match_carrot(self.p0, 0, target_player_id=self.p1.id)
        self.assertIsNone(res)
        self.assertEqual(err, "You can only match your own carrots")

    def test_failed_match_discards_mistake_closes_snap_and_adds_two_penalties(self):
        mistaken = make_card('K', 'clubs')
        self.p1.set_carrot(0, mistaken)
        self.p1.save()
        self.p0.set_carrot(0, make_card('K', 'spades'))
        self.p0.save()

        before_total = (
            len(self.room.deck)
            + len(self.room.discard_pile)
            + self.p0.active_carrot_count()
            + self.p1.active_carrot_count()
        )

        res, err = game_logic.try_match_carrot(self.p1, 0)
        self.assertIsNone(err)
        self.assertFalse(res['matched'])
        self.assertEqual(res['penalties_added'], 2)

        self.p1.refresh_from_db()
        self.room.refresh_from_db()
        # Mistaken K♣ is on discard pile and snapping is now closed
        self.assertEqual(self.room.get_top_discard(), mistaken)
        self.assertFalse(self.room.match_open)
        # Slot 0 holds penalty #1, slot 4 holds penalty #2 (net +1 carrot: 4 -> 5), none in hand, none visible
        self.assertEqual(self.p1.hand, [])
        self.assertEqual(len(self.p1.get_carrots()), 5)
        self.assertEqual(self.p1.active_carrot_count(), 5)
        self.assertIsNotNone(self.p1.get_carrot(0))
        self.assertNotEqual(self.p1.get_carrot(0), mistaken)
        self.assertNotIn(0, self.p1.peekable_slots)
        self.assertNotIn(4, self.p1.peekable_slots)

        # Cannot snap on top of the mistakenly added K♣!
        res2, err2 = game_logic.try_match_carrot(self.p0, 0)
        self.assertIsNone(res2)
        self.assertEqual(err2, "No active discard to match right now")

        after_total = (
            len(self.room.deck)
            + len(self.room.discard_pile)
            + self.p0.active_carrot_count()
            + self.p1.active_carrot_count()
        )
        self.assertEqual(before_total, after_total)


class TestCookedAndScoring(TestCase):

    def setUp(self):
        self.room, self.players = create_started_game(3)
        self.p0, self.p1, self.p2 = self.players

    def test_claim_cooked_in_end_turn_runs_final_round_and_awards_win(self):
        # p0 draws & discards non-power 3
        self.room.deck = [make_card('3', 'clubs')]
        self.room.save()
        game_logic.draw_from_deck(self.p0)
        game_logic.discard_from_hand(self.p0)

        # p0 claims cooked in end_turn -> advances to p1
        ok, err = game_logic.claim_cooked(self.p0)
        self.assertTrue(ok)
        self.assertIsNone(err)
        self.room.refresh_from_db()
        self.assertEqual(self.room.current_turn_index, 1)
        self.assertEqual(self.room.state, 'playing')

        # p1 draws & discards -> auto-advances past end_turn to p2
        self.room.deck = [make_card('4', 'hearts')]
        self.room.save()
        game_logic.draw_from_deck(self.p1)
        game_logic.discard_from_hand(self.p1)
        self.room.refresh_from_db()
        self.assertEqual(self.room.current_turn_index, 2)
        self.assertEqual(self.room.turn_phase, 'draw')

        # Give p2 lowest score before final discard
        self.p0.carrots = [make_card('10', 'hearts'), make_card('10', 'spades'), None, None]
        self.p1.carrots = [make_card('8', 'hearts'), make_card('8', 'spades'), None, None]
        self.p2.carrots = [make_card('K', 'hearts'), make_card('A', 'clubs'), None, None]
        self.p0.save()
        self.p1.save()
        self.p2.save()

        self.room.deck = [make_card('2', 'diamonds'), make_card('6', 'spades')]
        self.room.save()
        self.p2.refresh_from_db()
        game_logic.draw_from_deck(self.p2)
        game_logic.discard_from_hand(self.p2)

        # After p2's turn, p0 (the claimant!) still gets the final turn of the game
        self.room.refresh_from_db()
        self.assertEqual(self.room.state, 'playing')
        self.assertEqual(self.room.current_turn_index, 0)

        self.p0.refresh_from_db()
        game_logic.draw_from_deck(self.p0)
        game_logic.discard_from_hand(self.p0)

        self.room.refresh_from_db()
        self.p2.refresh_from_db()
        self.assertEqual(self.room.state, 'finished')
        self.assertEqual(self.p2.wins, 1)

        scores = game_logic.calculate_scores(self.room)
        self.assertEqual(scores[0]['player_id'], self.p2.id)
        self.assertEqual(scores[0]['score'], 0)
        self.assertTrue(scores[0]['is_winner'])
        self.assertIn('carrots', scores[0])


# ---------------------------------------------------------------------------
# Migration backfill test
# ---------------------------------------------------------------------------
class TestLegacyBackfillMigration(TestCase):

    def test_backfill_populates_carrots_from_legacy_columns(self):
        mig = import_module('game.migrations.0002_player_carrots_player_peekable_slots_player_token_and_more')
        room = Room.objects.create()
        c0 = make_card('A', 'spades')
        c1 = make_card('K', 'diamonds')
        player = Player.objects.create(
            room=room,
            name='Legacy',
            position=0,
            carrot_0=c0,
            carrot_1=c1,
            visible_2=True,
        )
        # Simulate pre-0002 state with empty carrots & peekable_slots
        Player.objects.filter(pk=player.pk).update(carrots=[], peekable_slots=[])

        mig.backfill_player_carrots(apps, None)
        player.refresh_from_db()
        self.assertEqual(player.carrots, [c0, c1, None, None])
        self.assertEqual(player.peekable_slots, [2])


# ---------------------------------------------------------------------------
# HTTP API & privacy / auth tests
# ---------------------------------------------------------------------------
class TestAPIFlowAndPrivacy(TestCase):

    def setUp(self):
        self.client = Client()
        resp = self.client.post(
            '/api/create-room/',
            data=json.dumps({'name': 'Alice'}),
            content_type='application/json',
        )
        self.assertEqual(resp.status_code, 200)
        self.alice = resp.json()
        self.room_code = self.alice['room_code']

        resp = self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'Bob', 'room_code': self.room_code}),
            content_type='application/json',
        )
        self.assertEqual(resp.status_code, 200)
        self.bob = resp.json()

    def test_token_required_for_authenticated_actions(self):
        resp = self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
        )
        self.assertEqual(resp.status_code, 403)

    def test_privacy_hides_bottom_2_and_hand_from_opponents(self):
        self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )

        # Bob fetches state
        resp = self.client.get(
            f"/api/game-state/{self.room_code}/?player_id={self.bob['player_id']}",
            HTTP_X_PLAYER_TOKEN=self.bob['player_token'],
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        alice_view = next(p for p in data['players'] if p['id'] == self.alice['player_id'])
        bob_view = next(p for p in data['players'] if p['id'] == self.bob['player_id'])

        # Bob sees ONLY his own bottom 2 peeks, NEVER Alice's
        self.assertTrue(all(c['card'] is None for c in alice_view['carrots']))
        self.assertIsNone(bob_view['carrots'][0]['card'])
        self.assertIsNone(bob_view['carrots'][1]['card'])
        self.assertIsNotNone(bob_view['carrots'][2]['card'])
        self.assertIsNotNone(bob_view['carrots'][3]['card'])
        self.assertNotIn('hand', alice_view)
        self.assertIn('hand', bob_view)

    def test_end_to_end_round_and_play_again(self):
        self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )

        room = Room.objects.get(code=self.room_code)
        alice_p = Player.objects.get(id=self.alice['player_id'])
        bob_p = Player.objects.get(id=self.bob['player_id'])

        alice_p.carrots = [make_card('9', 'hearts'), make_card('2', 'clubs'), make_card('A', 'spades'), make_card('4', 'diamonds')]
        alice_p.save()
        bob_p.carrots = [make_card('5', 'spades'), make_card('6', 'clubs'), make_card('3', 'hearts'), make_card('K', 'hearts')]
        bob_p.save()
        room.deck = [make_card('4', 'spades'), make_card('5', 'diamonds'), make_card('2', 'hearts')]
        room.discard_pile = [make_card('Q', 'clubs')]
        room.save()

        # Alice draws 2♥ from deck, replaces carrot #0 (which is 9♥ -> triggers Power 9!)
        self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': self.alice['player_id'], 'source': 'deck'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        r = self.client.post(
            '/api/replace-carrot/',
            data=json.dumps({'player_id': self.alice['player_id'], 'carrot_index': 0}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()['power_triggered'], '9')

        # Alice uses Power 9 to swap Alice #1 (2♣) with Bob #3 (K♥)
        r = self.client.post(
            '/api/use-power/',
            data=json.dumps({
                'player_id': self.alice['player_id'],
                'power': '9',
                'carrot1_player_id': self.alice['player_id'],
                'carrot1_index': 1,
                'carrot2_player_id': self.bob['player_id'],
                'carrot2_index': 3,
            }),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)

        # Alice claims cooked in end_turn
        r = self.client.post(
            '/api/claim-cooked/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)

        # Bob draws 5♦ and discards it -> match opens on 5!
        self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': self.bob['player_id'], 'source': 'deck'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.bob['player_token'],
        )
        r = self.client.post(
            '/api/discard-card/',
            data=json.dumps({'player_id': self.bob['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.bob['player_token'],
        )
        self.assertEqual(r.status_code, 200)

        # After Bob's turn, Alice (who claimed cooked) gets her final turn!
        mid_state = self.client.get(f'/api/game-state/{self.room_code}/').json()
        self.assertEqual(mid_state['state'], 'playing')
        self.assertEqual(mid_state['current_player_id'], self.alice['player_id'])
        self.assertTrue(mid_state['is_final_turn'])

        # Alice takes her final turn: draws 4♠ and discards it -> game finishes
        self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': self.alice['player_id'], 'source': 'deck'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        r = self.client.post(
            '/api/discard-card/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)

        # Game finished after Alice's final turn
        scores_resp = self.client.get(f'/api/scores/{self.room_code}/')
        self.assertEqual(scores_resp.status_code, 200)
        scores_data = scores_resp.json()
        self.assertEqual(scores_data['state'], 'finished')
        # Alice has 2♥ + K♥ (-1) + A♠ + 4♦ = 6; Bob has 5♠ + 6♣ + 3♥ + 2♣ = 16
        self.assertEqual(scores_data['scores'][0]['player_id'], self.alice['player_id'])
        self.assertEqual(scores_data['scores'][0]['score'], 6)

        # Host triggers play-again -> Round 2 starts
        r = self.client.post(
            '/api/play-again/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()['round_number'], 2)

    def test_acknowledge_peek_skip_power_end_turn_and_try_match_views(self):
        self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )

        # Mid-game /api/scores/ must NOT leak hidden carrots or scores
        mid_scores = self.client.get(f'/api/scores/{self.room_code}/').json()
        self.assertEqual(mid_scores['state'], 'playing')
        self.assertIsNone(mid_scores['scores'][0]['score'])
        self.assertNotIn('carrots', mid_scores['scores'][0])
        self.assertNotIn('is_winner', mid_scores['scores'][0])

        # Alice acknowledges initial peek -> her bottom 2 become hidden
        r = self.client.post(
            '/api/acknowledge-peek/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.status_code, 200)
        state = self.client.get(
            f"/api/game-state/{self.room_code}/?player_id={self.alice['player_id']}",
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        ).json()
        alice_view = next(p for p in state['players'] if p['id'] == self.alice['player_id'])
        self.assertTrue(all(not c['peeking'] and c['card'] is None for c in alice_view['carrots']))

        # Deterministic setup: Alice draws 7♠, discards it, skips power, ends turn
        room = Room.objects.get(code=self.room_code)
        room.deck = [make_card('7', 'spades')]
        room.save()
        bob_p = Player.objects.get(id=self.bob['player_id'])
        bob_p.carrots = [make_card('7', 'hearts'), make_card('2', 'clubs'), make_card('3', 'clubs'), make_card('4', 'clubs')]
        bob_p.save()

        self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': self.alice['player_id'], 'source': 'deck'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        r = self.client.post(
            '/api/discard-card/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(r.json()['power_triggered'], '7')

        # Bob snaps a matching 7♥ via /api/try-match/
        m = self.client.post(
            '/api/try-match/',
            data=json.dumps({'player_id': self.bob['player_id'], 'carrot_index': 0}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.bob['player_token'],
        )
        self.assertEqual(m.status_code, 200)
        self.assertTrue(m.json()['matched'])

        # Alice skips power 7 and ends turn
        s = self.client.post(
            '/api/skip-power/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(s.status_code, 200)
        e = self.client.post(
            '/api/end-turn/',
            data=json.dumps({'player_id': self.alice['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=self.alice['player_token'],
        )
        self.assertEqual(e.status_code, 200)

        state = self.client.get(f'/api/game-state/{self.room_code}/').json()
        self.assertEqual(state['current_player_id'], self.bob['player_id'])
        self.assertEqual(state['turn_phase'], 'draw')

    def test_http_method_enforcement(self):
        resp = self.client.get('/api/create-room/')
        self.assertEqual(resp.status_code, 405)
        resp = self.client.post(f'/api/scores/{self.room_code}/')
        self.assertEqual(resp.status_code, 405)


class TestValidationAndTies(TestCase):

    def setUp(self):
        self.client = Client()

    def test_create_and_join_validation(self):
        # Empty name & invalid JSON
        self.assertEqual(
            self.client.post('/api/create-room/', data='not-json', content_type='application/json').status_code,
            400,
        )
        self.assertEqual(
            self.client.post('/api/create-room/', data=json.dumps({'name': '   '}), content_type='application/json').status_code,
            400,
        )

        # Room not found
        r = self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'Bob', 'room_code': 'NOPE99'}),
            content_type='application/json',
        )
        self.assertEqual(r.status_code, 400)

        # Create room, cannot start with 1 player
        host = self.client.post(
            '/api/create-room/',
            data=json.dumps({'name': 'Host'}),
            content_type='application/json',
        ).json()
        r = self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': host['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        self.assertEqual(r.status_code, 400)

        # Fill room to 8 players, 9th rejected
        players = [host]
        for i in range(1, 8):
            p = self.client.post(
                '/api/join-room/',
                data=json.dumps({'name': f'P{i}', 'room_code': host['room_code']}),
                content_type='application/json',
            )
            self.assertEqual(p.status_code, 200)
            players.append(p.json())

        r9 = self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'P8', 'room_code': host['room_code']}),
            content_type='application/json',
        )
        self.assertEqual(r9.status_code, 400)

        # Non-host cannot start
        r_nonhost = self.client.post(
            '/api/start-game/',
            data=json.dumps({'player_id': players[1]['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=players[1]['player_token'],
        )
        self.assertEqual(r_nonhost.status_code, 400)

        # Host starts -> joining already started room rejected
        self.assertEqual(
            self.client.post(
                '/api/start-game/',
                data=json.dumps({'player_id': host['player_id']}),
                content_type='application/json',
                HTTP_X_PLAYER_TOKEN=host['player_token'],
            ).status_code,
            200,
        )
        r_late = self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'Late', 'room_code': host['room_code']}),
            content_type='application/json',
        )
        self.assertEqual(r_late.status_code, 400)

        # Non-int carrot_index returns 400 (not 500)
        self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': host['player_id'], 'source': 'deck'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        r_bad = self.client.post(
            '/api/replace-carrot/',
            data=json.dumps({'player_id': host['player_id'], 'carrot_index': 'abc'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        self.assertEqual(r_bad.status_code, 400)

        # play-again rejected while playing
        r_pa = self.client.post(
            '/api/play-again/',
            data=json.dumps({'player_id': host['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        self.assertEqual(r_pa.status_code, 400)

    def test_tie_awards_both_winners_and_non_host_play_again_blocked(self):
        room, players = create_started_game(2)
        p0, p1 = players
        p0.carrots = [make_card('2', 'hearts'), make_card('3', 'clubs'), None, None]
        p1.carrots = [make_card('2', 'spades'), make_card('3', 'diamonds'), None, None]
        p0.has_claimed_cooked = True
        p0.save()
        p1.save()
        room.current_turn_index = 1
        room.save()

        # Advancing from p1 to p0 gives p0 (the claimant) their final turn
        game_logic.get_next_turn(room)
        room.refresh_from_db()
        self.assertEqual(room.state, 'playing')
        self.assertEqual(room.current_turn_index, 0)

        # Advancing from p0 after their final turn ends the game with a 5-5 tie
        game_logic.get_next_turn(room)
        room.refresh_from_db()
        p0.refresh_from_db()
        p1.refresh_from_db()
        self.assertEqual(room.state, 'finished')
        self.assertEqual(p0.wins, 1)
        self.assertEqual(p1.wins, 1)

        scores = game_logic.calculate_scores(room)
        self.assertTrue(scores[0]['is_winner'])
        self.assertTrue(scores[1]['is_winner'])

        # Non-host play-again returns 400
        r = self.client.post(
            '/api/play-again/',
            data=json.dumps({'player_id': p1.id}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p1.token,
        )
        self.assertEqual(r.status_code, 400)


class TestSoloAndAI(TestCase):

    def setUp(self):
        self.client = Client()

    def test_create_solo_game_and_privacy(self):
        # Validation checks
        self.assertEqual(
            self.client.post('/api/create-solo-game/', data=json.dumps({'name': '', 'num_bots': 2}), content_type='application/json').status_code,
            400,
        )
        self.assertEqual(
            self.client.post('/api/create-solo-game/', data=json.dumps({'name': 'Merlyn', 'num_bots': 8}), content_type='application/json').status_code,
            400,
        )
        self.assertEqual(
            self.client.post('/api/create-solo-game/', data=json.dumps({'name': 'Merlyn', 'num_bots': 2, 'difficulty': 'impossible'}), content_type='application/json').status_code,
            400,
        )

        r = self.client.post(
            '/api/create-solo-game/',
            data=json.dumps({'name': 'Merlyn', 'num_bots': 3, 'difficulty': 'hard'}),
            content_type='application/json',
        )
        self.assertEqual(r.status_code, 200)
        info = r.json()
        state = self.client.get(
            f"/api/game-state/{info['room_code']}/?player_id={info['player_id']}",
            HTTP_X_PLAYER_TOKEN=info['player_token'],
        ).json()

        self.assertEqual(state['state'], 'playing')
        self.assertEqual(len(state['players']), 4)
        bots = [p for p in state['players'] if p['is_ai']]
        self.assertEqual(len(bots), 3)
        for b in bots:
            self.assertEqual(b['ai_difficulty'], 'hard')
            self.assertNotIn('ai_memory', b)
            self.assertTrue(all(c['card'] is None for c in b['carrots']))

        # AI memory initialized ONLY with bottom 2 slots (2 & 3)
        bot_model = Player.objects.get(id=bots[0]['id'])
        self.assertEqual(sorted(bot_model.ai_memory['own'].keys()), ['2', '3'])

    def test_add_and_remove_bot_with_position_repacking(self):
        host = self.client.post(
            '/api/create-room/',
            data=json.dumps({'name': 'Host'}),
            content_type='application/json',
        ).json()
        p2 = self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'Human2', 'room_code': host['room_code']}),
            content_type='application/json',
        ).json()

        # Non-host cannot add bot
        r_forbid = self.client.post(
            '/api/add-bot/',
            data=json.dumps({'player_id': p2['player_id'], 'difficulty': 'easy'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p2['player_token'],
        )
        self.assertEqual(r_forbid.status_code, 400)

        # Host adds 2 bots -> positions 2 and 3
        b1 = self.client.post(
            '/api/add-bot/',
            data=json.dumps({'player_id': host['player_id'], 'difficulty': 'easy'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        ).json()
        b2 = self.client.post(
            '/api/add-bot/',
            data=json.dumps({'player_id': host['player_id'], 'difficulty': 'hard'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        ).json()

        # Cannot remove human player
        r_human = self.client.post(
            '/api/remove-bot/',
            data=json.dumps({'player_id': host['player_id'], 'bot_player_id': p2['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        self.assertEqual(r_human.status_code, 400)

        # Remove first bot -> remaining positions repack cleanly to 0, 1, 2
        r_rem = self.client.post(
            '/api/remove-bot/',
            data=json.dumps({'player_id': host['player_id'], 'bot_player_id': b1['bot_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host['player_token'],
        )
        self.assertEqual(r_rem.status_code, 200)
        positions = list(
            Room.objects.get(code=host['room_code']).players.order_by('position').values_list('id', 'position')
        )
        self.assertEqual(positions, [(host['player_id'], 0), (p2['player_id'], 1), (b2['bot_id'], 2)])

    def test_ai_memory_updates_across_powers_and_swaps(self):
        room = Room.objects.create()
        human = Player.objects.create(room=room, name='Human', position=0)
        bot = Player.objects.create(room=room, name='Pip', position=1, is_ai=True, ai_difficulty='hard')
        game_logic.start_game(room)
        room.refresh_from_db()
        human.refresh_from_db()
        bot.refresh_from_db()

        # Human replaces slot 0 from discard -> hard AI observes public card
        room.current_turn_index = 0
        room.turn_phase = 'draw'
        room.discard_pile = [make_card('A', 'spades')]
        room.save()
        game_logic.draw_from_discard(human)
        game_logic.replace_carrot(human, 0, 0)
        bot.refresh_from_db()
        self.assertEqual(bot.ai_memory['others'][str(human.id)]['0'], make_card('A', 'spades'))

        # Power 9 swap moves bot's memory of human#0 and bot#2 cleanly
        room.refresh_from_db()
        room.turn_phase = 'power'
        room.pending_power = '9'
        room.save()
        human.refresh_from_db()
        bot_card_2 = bot.get_carrot(2)
        game_logic.use_power_nine(human, human.id, 0, bot.id, 2)
        bot.refresh_from_db()
        self.assertEqual(bot.ai_memory['own']['2'], make_card('A', 'spades'))
        self.assertEqual(bot.ai_memory['others'][str(human.id)]['0'], bot_card_2)

    def test_ai_takes_red_king_from_discard_and_replaces_high_card(self):
        room = Room.objects.create()
        human = Player.objects.create(room=room, name='Human', position=0)
        bot = Player.objects.create(room=room, name='Pip', position=1, is_ai=True, ai_difficulty='medium')
        game_logic.start_game(room)

        bot.carrots = [make_card('4', 'clubs'), make_card('5', 'clubs'), make_card('Q', 'spades'), make_card('6', 'hearts')]
        bot.ai_memory = {'own': {'2': make_card('Q', 'spades'), '3': make_card('6', 'hearts')}, 'others': {}}
        bot.save()

        room.current_turn_index = 1
        room.turn_phase = 'draw'
        room.discard_pile = [make_card('K', 'hearts')]
        room.match_open = False
        room.save()

        res = ai_player.execute_ai_turn(room, expected_player_id=bot.id)
        self.assertTrue(res['acted'])
        bot.refresh_from_db()
        room.refresh_from_db()
        # Bot should have replaced Q♠ at slot 2 with K♥ (-1) and discarded Q♠
        self.assertEqual(bot.get_carrot(2), make_card('K', 'hearts'))
        self.assertEqual(room.get_top_discard(), make_card('Q', 'spades'))
        self.assertEqual(bot.ai_memory['own']['2'], make_card('K', 'hearts'))

    def test_ai_snap_and_cooked_and_idempotent_ai_step(self):
        import random
        room = Room.objects.create()
        human = Player.objects.create(room=room, name='Human', position=0)
        bot = Player.objects.create(room=room, name='Pip', position=1, is_ai=True, ai_difficulty='hard')
        game_logic.start_game(room)

        # Give bot low known cards + matching 5♣ in slot 2
        bot.carrots = [make_card('A', 'hearts'), make_card('A', 'diamonds'), make_card('5', 'clubs'), make_card('K', 'hearts')]
        bot.ai_memory = {
            'own': {
                '0': make_card('A', 'hearts'),
                '1': make_card('A', 'diamonds'),
                '2': make_card('5', 'clubs'),
                '3': make_card('K', 'hearts'),
            },
            'others': {},
        }
        bot.save()

        room.current_turn_index = 1
        room.turn_phase = 'draw'
        room.discard_pile = [make_card('5', 'spades')]
        room.match_open = True
        room.deck = [make_card('J', 'clubs')]
        room.save()

        res = ai_player.execute_ai_turn(room, expected_player_id=bot.id, rng=random.Random(1))
        self.assertTrue(res['acted'])
        bot.refresh_from_db()
        room.refresh_from_db()
        # Bot snapped 5♣ from slot 2, leaving 1+1+(-1)=1 pt -> should claim cooked!
        self.assertIsNone(bot.get_carrot(2))
        self.assertTrue(bot.has_claimed_cooked)
        self.assertEqual(room.current_turn_index, 0)

        # Calling /api/ai-step/ on human turn or stale expected_player_id is a clean no-op
        r_noop = self.client.post(
            '/api/ai-step/',
            data=json.dumps({'player_id': human.id, 'expected_player_id': bot.id}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=human.token,
        )
        self.assertEqual(r_noop.status_code, 200)
        self.assertFalse(r_noop.json()['acted'])

    def test_full_solo_game_to_finish_and_ai_starts_round_two(self):
        r = self.client.post(
            '/api/create-solo-game/',
            data=json.dumps({'name': 'Solo', 'num_bots': 2, 'difficulty': 'medium'}),
            content_type='application/json',
        )
        self.assertEqual(r.status_code, 200)
        info = r.json()
        headers = {'HTTP_X_PLAYER_TOKEN': info['player_token']}

        # Play up to 60 turns until someone claims cooked and game finishes
        for _ in range(60):
            state = self.client.get(
                f"/api/game-state/{info['room_code']}/?player_id={info['player_id']}",
                **headers,
            ).json()
            if state['state'] == 'finished':
                break

            cur_id = state['current_player_id']
            if cur_id == info['player_id']:
                # Human draws from deck & discards (or skips power), then claims cooked after turn 1
                self.client.post('/api/draw-card/', data=json.dumps({'player_id': info['player_id'], 'source': 'deck'}), content_type='application/json', **headers)
                d = self.client.post('/api/discard-card/', data=json.dumps({'player_id': info['player_id']}), content_type='application/json', **headers).json()
                if d.get('power_triggered'):
                    self.client.post('/api/skip-power/', data=json.dumps({'player_id': info['player_id']}), content_type='application/json', **headers)
                post_state = self.client.get(f"/api/game-state/{info['room_code']}/?player_id={info['player_id']}", **headers).json()
                if post_state['turn_phase'] == 'end_turn':
                    if not post_state['cooked_by_id']:
                        self.client.post('/api/claim-cooked/', data=json.dumps({'player_id': info['player_id']}), content_type='application/json', **headers)
                    else:
                        self.client.post('/api/end-turn/', data=json.dumps({'player_id': info['player_id']}), content_type='application/json', **headers)
            else:
                step = self.client.post(
                    '/api/ai-step/',
                    data=json.dumps({'player_id': info['player_id'], 'expected_player_id': cur_id}),
                    content_type='application/json',
                    **headers,
                )
                self.assertEqual(step.status_code, 200)
                self.assertTrue(step.json()['acted'])

        final_state = self.client.get(f"/api/game-state/{info['room_code']}/", **headers).json()
        self.assertEqual(final_state['state'], 'finished')

        # Play again -> Round 2 starts with Bot 1 (position 1) going first!
        r2 = self.client.post(
            '/api/play-again/',
            data=json.dumps({'player_id': info['player_id']}),
            content_type='application/json',
            **headers,
        )
        self.assertEqual(r2.status_code, 200)
        s2 = self.client.get(f"/api/game-state/{info['room_code']}/", **headers).json()
        self.assertEqual(s2['round_number'], 2)
        cur2 = next(p for p in s2['players'] if p['id'] == s2['current_player_id'])
        self.assertTrue(cur2['is_ai'])


class TestImprovementsAndLifecycle(TestCase):

    def setUp(self):
        cache.clear()
        self.client = Client()

    def test_unambiguous_room_codes_exclude_confusable_chars(self):
        for _ in range(200):
            code = generate_room_code()
            self.assertEqual(len(code), 6)
            for bad in ('0', 'O', '1', 'I'):
                self.assertNotIn(bad, code)

    def test_state_version_and_etag_304_invalidation(self):
        host = self.client.post(
            '/api/create-room/',
            data=json.dumps({'name': 'Alice'}),
            content_type='application/json',
        ).json()
        code = host['room_code']
        headers = auth_headers(Player.objects.get(id=host['player_id']))

        r1 = self.client.get(f"/api/game-state/{code}/?player_id={host['player_id']}", **headers)
        self.assertEqual(r1.status_code, 200)
        etag1 = r1['ETag']
        v1 = r1.json()['state_version']

        # Re-querying with matching ETag returns 304 Not Modified
        r_304 = self.client.get(
            f"/api/game-state/{code}/?player_id={host['player_id']}",
            HTTP_IF_NONE_MATCH=etag1,
            **headers,
        )
        self.assertEqual(r_304.status_code, 304)

        # Mutating room via join bumps state_version and invalidates old ETag
        self.client.post(
            '/api/join-room/',
            data=json.dumps({'name': 'Bob', 'room_code': code}),
            content_type='application/json',
        )
        r2 = self.client.get(
            f"/api/game-state/{code}/?player_id={host['player_id']}",
            HTTP_IF_NONE_MATCH=etag1,
            **headers,
        )
        self.assertEqual(r2.status_code, 200)
        self.assertGreater(r2.json()['state_version'], v1)
        self.assertNotEqual(r2['ETag'], etag1)

    def test_step_by_step_ai_execution_and_single_snap(self):
        room = Room.objects.create()
        human = Player.objects.create(room=room, name='Human', position=0, is_host=True)
        bot = Player.objects.create(room=room, name='Pip', position=1, is_ai=True, ai_difficulty='hard')
        game_logic.start_game(room)

        bot.carrots = [make_card('5', 'clubs'), make_card('8', 'diamonds'), make_card('2', 'hearts'), make_card('3', 'spades')]
        bot.ai_memory = {
            'own': {
                '0': make_card('5', 'clubs'),
                '1': make_card('8', 'diamonds'),
                '2': make_card('2', 'hearts'),
                '3': make_card('3', 'spades'),
            },
            'others': {},
        }
        bot.save()

        room.current_turn_index = 1
        room.turn_phase = 'draw'
        room.match_open = True
        room.discard_pile = [make_card('5', 'spades')]
        room.deck = [make_card('9', 'clubs')]
        room.save()

        rng = random.Random(1)
        # Step 1: AI snaps ONE card and leaves match_open=True so humans can still chain
        s1 = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='draw', rng=rng)
        self.assertTrue(s1['acted'])
        self.assertEqual(s1['step'], 'snap')
        room.refresh_from_db()
        self.assertTrue(room.match_open)
        self.assertEqual(room.turn_phase, 'draw')

        # Wrong expected_phase cleanly no-ops
        noop = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='power', rng=rng)
        self.assertFalse(noop['acted'])
        self.assertEqual(noop['reason'], 'phase_changed')

        # Step 2: draw
        s2 = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='draw', rng=rng)
        self.assertTrue(s2['acted'])
        self.assertEqual(s2['step'], 'draw')
        room.refresh_from_db()
        self.assertEqual(room.turn_phase, 'action')

        # Step 3: action (discards 9♣ -> enters power phase)
        s3 = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='action', rng=rng)
        self.assertTrue(s3['acted'])
        self.assertEqual(s3['step'], 'action')
        room.refresh_from_db()
        self.assertEqual(room.turn_phase, 'power')

        # Step 4: power
        s4 = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='power', rng=rng)
        self.assertTrue(s4['acted'])
        self.assertEqual(s4['step'], 'power')
        room.refresh_from_db()
        self.assertEqual(room.turn_phase, 'end_turn')

        # Step 5: end_turn -> advances back to human
        s5 = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='end_turn', rng=rng)
        self.assertTrue(s5['acted'])
        self.assertEqual(s5['step'], 'end_turn')
        room.refresh_from_db()
        self.assertEqual(room.current_turn_index, 0)
        self.assertEqual(room.turn_phase, 'draw')

    def test_leave_room_host_transfer_bot_takeover_and_room_cleanup(self):
        h = self.client.post('/api/create-room/', data=json.dumps({'name': 'Alice'}), content_type='application/json').json()
        p2 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Bob', 'room_code': h['room_code']}), content_type='application/json').json()
        code = h['room_code']

        # In waiting room, host Alice leaves -> Bob becomes host & position 0
        r = self.client.post(
            '/api/leave-room/',
            data=json.dumps({'player_id': h['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=h['player_token'],
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()['status'], 'left')

        bob_state = self.client.get(
            f"/api/game-state/{code}/?player_id={p2['player_id']}",
            HTTP_X_PLAYER_TOKEN=p2['player_token'],
        ).json()
        self.assertEqual(bob_state['host_player_id'], p2['player_id'])
        self.assertTrue(bob_state['players'][0]['is_host'])

        # Add Cara & start game; then Bob (host) leaves mid-game -> converted to Bot & Cara becomes host
        p3 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Cara', 'room_code': code}), content_type='application/json').json()
        self.client.post('/api/start-game/', data=json.dumps({'player_id': p2['player_id']}), content_type='application/json', HTTP_X_PLAYER_TOKEN=p2['player_token'])

        r_mid = self.client.post(
            '/api/leave-room/',
            data=json.dumps({'player_id': p2['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p2['player_token'],
        )
        self.assertEqual(r_mid.status_code, 200)
        self.assertEqual(r_mid.json()['status'], 'converted_to_bot')
        self.assertEqual(r_mid.json()['new_host_id'], p3['player_id'])

        # Now Cara (last human) leaves -> entire room closes (404)
        r_last = self.client.post(
            '/api/leave-room/',
            data=json.dumps({'player_id': p3['player_id']}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p3['player_token'],
        )
        self.assertEqual(r_last.status_code, 200)
        self.assertEqual(r_last.json()['status'], 'room_closed')
        self.assertEqual(self.client.get(f'/api/game-state/{code}/').status_code, 404)

    def test_kick_takeover_and_late_spectator_promotion(self):
        h = self.client.post('/api/create-room/', data=json.dumps({'name': 'Alice'}), content_type='application/json').json()
        p2 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Bob', 'room_code': h['room_code']}), content_type='application/json').json()
        p3 = self.client.post('/api/join-room/', data=json.dumps({'name': 'KickMe', 'room_code': h['room_code']}), content_type='application/json').json()
        h_hdr = {'HTTP_X_PLAYER_TOKEN': h['player_token']}
        p2_hdr = {'HTTP_X_PLAYER_TOKEN': p2['player_token']}
        code = h['room_code']

        # Non-host cannot kick
        self.assertEqual(
            self.client.post('/api/kick-player/', data=json.dumps({'player_id': p2['player_id'], 'target_player_id': p3['player_id']}), content_type='application/json', **p2_hdr).status_code,
            400,
        )
        # Host kicks KickMe in waiting room
        self.assertEqual(
            self.client.post('/api/kick-player/', data=json.dumps({'player_id': h['player_id'], 'target_player_id': p3['player_id']}), content_type='application/json', **h_hdr).status_code,
            200,
        )
        self.assertEqual(self.client.get(f"/api/game-state/{code}/?player_id={p3['player_id']}", HTTP_X_PLAYER_TOKEN=p3['player_token']).status_code, 404)

        # Start game with Alice and Bob -> Sam joins late as spectator
        self.client.post('/api/start-game/', data=json.dumps({'player_id': h['player_id']}), content_type='application/json', **h_hdr)
        spec = self.client.post('/api/join-room/', data=json.dumps({'name': 'Sam', 'room_code': code}), content_type='application/json').json()
        self.assertTrue(spec['is_spectator'])

        # Spectator cannot draw or match
        self.assertEqual(
            self.client.post('/api/draw-card/', data=json.dumps({'player_id': spec['player_id'], 'source': 'deck'}), content_type='application/json', HTTP_X_PLAYER_TOKEN=spec['player_token']).status_code,
            400,
        )

        # Host converts Bob to a bot mid-game via /api/takeover-bot/
        r_take = self.client.post('/api/takeover-bot/', data=json.dumps({'player_id': h['player_id'], 'target_player_id': p2['player_id']}), content_type='application/json', **h_hdr)
        self.assertEqual(r_take.status_code, 200)
        self.assertIn('(Bot)', r_take.json()['name'])

        # Taken-over human is rejected with 403 on both game-state and turn actions
        self.assertEqual(
            self.client.get(f"/api/game-state/{code}/?player_id={p2['player_id']}", **p2_hdr).status_code,
            403,
        )
        self.assertEqual(
            self.client.post('/api/draw-card/', data=json.dumps({'player_id': p2['player_id'], 'source': 'deck'}), content_type='application/json', **p2_hdr).status_code,
            403,
        )

        # Adding two spectators mid-game, kicking the first, and adding a third avoids position collision
        sp1 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Spec1', 'room_code': code}), content_type='application/json').json()
        sp2 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Spec2', 'room_code': code}), content_type='application/json').json()
        self.assertEqual(
            self.client.post('/api/kick-player/', data=json.dumps({'player_id': h['player_id'], 'target_player_id': sp1['player_id']}), content_type='application/json', **h_hdr).status_code,
            200,
        )
        sp3 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Spec3', 'room_code': code}), content_type='application/json')
        self.assertEqual(sp3.status_code, 200)
        self.assertTrue(sp3.json()['is_spectator'])
        # Clean up extra spectators to keep remaining Round 2 assertion focused on Sam
        Player.objects.filter(id__in=[sp2['player_id'], sp3.json()['player_id']]).delete()

        # Finish round & start Round 2 -> Sam is promoted into active play!
        room = Room.objects.get(code=code)
        room.state = 'finished'
        room.save()
        self.client.post('/api/play-again/', data=json.dumps({'player_id': h['player_id']}), content_type='application/json', **h_hdr)
        spec_p = Player.objects.get(id=spec['player_id'])
        self.assertFalse(spec_p.is_spectator)
        self.assertEqual(spec_p.active_carrot_count(), 4)

    def test_six_carrots_target_score_match_and_settings(self):
        h = self.client.post('/api/create-room/', data=json.dumps({'name': 'Alice'}), content_type='application/json').json()
        p2 = self.client.post('/api/join-room/', data=json.dumps({'name': 'Bob', 'room_code': h['room_code']}), content_type='application/json').json()
        h_hdr = {'HTTP_X_PLAYER_TOKEN': h['player_token']}

        r_set = self.client.post(
            '/api/update-room-settings/',
            data=json.dumps({'player_id': h['player_id'], 'starting_carrots': 6, 'target_score': 50, 'turn_timer_seconds': 30}),
            content_type='application/json',
            **h_hdr,
        )
        self.assertEqual(r_set.status_code, 200)
        self.assertEqual(r_set.json()['starting_carrots'], 6)

        self.client.post('/api/start-game/', data=json.dumps({'player_id': h['player_id']}), content_type='application/json', **h_hdr)
        room = Room.objects.get(code=h['room_code'])
        alice_p = Player.objects.get(id=h['player_id'])
        bob_p = Player.objects.get(id=p2['player_id'])
        self.assertEqual(alice_p.active_carrot_count(), 6)
        self.assertEqual(alice_p.peekable_slots, [4, 5])

        # Force high score on Bob >= target_score=50 when round finishes
        alice_p.carrots = [make_card('A', 'hearts'), make_card('2', 'clubs')]
        bob_p.carrots = [make_card('10', 'hearts'), make_card('10', 'spades'), make_card('10', 'clubs'), make_card('10', 'diamonds'), make_card('Q', 'hearts')]
        alice_p.has_claimed_cooked = True
        alice_p.save()
        bob_p.save()
        room.current_turn_index = 0
        room.save()
        game_logic.get_next_turn(room)

        sc = self.client.get(f"/api/scores/{h['room_code']}/").json()
        self.assertTrue(sc['match_over'])
        self.assertEqual(sc['match_winner_ids'], [alice_p.id])
        self.assertEqual(len(sc['round_history']), 1)

        # Play again auto-resets the match since match_over is True
        pa = self.client.post('/api/play-again/', data=json.dumps({'player_id': h['player_id']}), content_type='application/json', **h_hdr).json()
        self.assertTrue(pa['reset_match'])
        self.assertEqual(pa['round_number'], 1)
        alice_p.refresh_from_db()
        self.assertEqual(alice_p.total_score, 0)

    def test_turn_timer_timeout_auto_plays(self):
        solo = self.client.post(
            '/api/create-solo-game/',
            data=json.dumps({'name': 'Alice', 'num_bots': 1, 'turn_timer_seconds': 20}),
            content_type='application/json',
        ).json()
        headers = {'HTTP_X_PLAYER_TOKEN': solo['player_token']}

        # Before deadline -> no-op
        r_early = self.client.post('/api/timeout-turn/', data=json.dumps({'player_id': solo['player_id']}), content_type='application/json', **headers)
        self.assertFalse(r_early.json()['timed_out'])

        # Simulate elapsed timer -> auto-plays full turn and advances turn index
        room = Room.objects.get(code=solo['room_code'])
        room.turn_started_at = timezone.now() - timedelta(seconds=25)
        room.save()
        r_to = self.client.post('/api/timeout-turn/', data=json.dumps({'player_id': solo['player_id']}), content_type='application/json', **headers)
        self.assertTrue(r_to.json()['timed_out'])
        room.refresh_from_db()
        self.assertEqual(room.current_turn_index, 1)

    def test_cleanup_rooms_command_and_cron_auth_and_rate_limit_and_og(self):
        old_room = Room.objects.create()
        Room.objects.filter(pk=old_room.pk).update(updated_at=timezone.now() - timedelta(hours=72))
        fresh_room = Room.objects.create()

        # Management command deletes only old room
        out = StringIO()
        call_command('cleanup_rooms', '--hours=48', stdout=out)
        self.assertIn('Deleted 1 stale room', out.getvalue())
        self.assertFalse(Room.objects.filter(pk=old_room.pk).exists())
        self.assertTrue(Room.objects.filter(pk=fresh_room.pk).exists())

        # Cron endpoint requires valid CRON_SECRET bearer token (GET and POST supported)
        Room.objects.filter(pk=fresh_room.pk).update(updated_at=timezone.now() - timedelta(hours=72))
        self.assertEqual(self.client.post('/api/cron/cleanup-rooms/').status_code, 403)
        self.assertEqual(self.client.get('/api/cron/cleanup-rooms/').status_code, 403)
        with patch.dict(os.environ, {'CRON_SECRET': 'secret-123'}):
            self.assertEqual(
                self.client.get('/api/cron/cleanup-rooms/', HTTP_AUTHORIZATION='Bearer wrong').status_code,
                403,
            )
            ok = self.client.get('/api/cron/cleanup-rooms/', HTTP_AUTHORIZATION='Bearer secret-123')
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.json()['deleted_rooms'], 1)

        # Rate limit 429 check
        with override_settings(RATELIMIT_ENABLED=True):
            cache.clear()
            for _ in range(20):
                self.assertEqual(
                    self.client.post('/api/create-room/', data=json.dumps({'name': 'Spam'}), content_type='application/json').status_code,
                    200,
                )
            r_429 = self.client.post('/api/create-room/', data=json.dumps({'name': 'Spam'}), content_type='application/json')
            self.assertEqual(r_429.status_code, 429)
            self.assertIn('Retry-After', r_429)
            cache.clear()

        # OG invite tags & favicon redirect
        home = self.client.get('/')
        self.assertEqual(home.status_code, 200)
        self.assertIn('og:title', home.content.decode())
        invite = self.client.get('/?room=ab34xy')
        self.assertEqual(invite.status_code, 200)
        self.assertIn('Join Carrots Table AB34XY', invite.content.decode())
        fav = self.client.get('/favicon.ico')
        self.assertEqual(fav.status_code, 302)
        self.assertIn('favicon.svg', fav['Location'])

    def test_reactions_qr_recent_discards_and_deck_exhaustion(self):
        solo = self.client.post(
            '/api/create-solo-game/',
            data=json.dumps({'name': 'Alice', 'num_bots': 1}),
            content_type='application/json',
        ).json()
        code = solo['room_code']
        headers = {'HTTP_X_PLAYER_TOKEN': solo['player_token']}

        # QR endpoint: 200 SVG, 404 unknown, 400 malformed
        qr_ok = self.client.get(f'/api/room-qr/{code}.svg')
        self.assertEqual(qr_ok.status_code, 200)
        self.assertEqual(qr_ok['Content-Type'], 'image/svg+xml')
        self.assertIn('<svg', qr_ok.content.decode())
        self.assertEqual(self.client.get('/api/room-qr/ZZZZ99.svg').status_code, 404)
        self.assertEqual(self.client.get('/api/room-qr/BAD-CODE.svg').status_code, 400)

        # Reactions allowlist, 8-item cap, rate limit, & state payload
        r_bad = self.client.post(
            '/api/react/',
            data=json.dumps({'player_id': solo['player_id'], 'emoji': 'nope'}),
            content_type='application/json',
            **headers,
        )
        self.assertEqual(r_bad.status_code, 400)

        for idx in range(10):
            emoji = game_logic.ALLOWED_REACTIONS[idx % len(game_logic.ALLOWED_REACTIONS)]
            r_ok = self.client.post(
                '/api/react/',
                data=json.dumps({'player_id': solo['player_id'], 'emoji': emoji}),
                content_type='application/json',
                **headers,
            )
            self.assertEqual(r_ok.status_code, 200)

        with override_settings(RATELIMIT_ENABLED=True):
            cache.clear()
            for _ in range(6):
                self.assertEqual(
                    self.client.post('/api/react/', data=json.dumps({'player_id': solo['player_id'], 'emoji': '🥕'}), content_type='application/json', **headers).status_code,
                    200,
                )
            self.assertEqual(
                self.client.post('/api/react/', data=json.dumps({'player_id': solo['player_id'], 'emoji': '🥕'}), content_type='application/json', **headers).status_code,
                429,
            )
            cache.clear()

        room = Room.objects.get(code=code)
        room.discard_pile = [make_card(v, 'hearts') for v in ('2', '3', '4', '5', '6', '7')]
        room.save()

        st = self.client.get(f"/api/game-state/{code}/?player_id={solo['player_id']}", **headers).json()
        self.assertEqual(len(st['reactions']), 8)
        self.assertEqual(len(st['recent_discards']), 5)
        self.assertEqual([c['value'] for c in st['recent_discards']], ['3', '4', '5', '6', '7'])

        # Deck exhaustion finishes round cleanly without error
        room.deck = []
        room.discard_pile = [make_card('Q', 'clubs')]
        room.current_turn_index = 0
        room.turn_phase = 'draw'
        room.save()

        r_exh = self.client.post(
            '/api/draw-card/',
            data=json.dumps({'player_id': solo['player_id'], 'source': 'deck'}),
            content_type='application/json',
            **headers,
        )
        self.assertEqual(r_exh.status_code, 200)
        self.assertTrue(r_exh.json().get('deck_exhausted'))
        room.refresh_from_db()
        self.assertEqual(room.state, 'finished')

    def test_memory_decay_hard_sabotage_and_reactive_ai_snap(self):
        room = Room.objects.create()
        human = Player.objects.create(room=room, name='Alice', position=0, is_host=True)
        easy_bot = Player.objects.create(room=room, name='EasyBot', position=1, is_ai=True, ai_difficulty='easy')
        hard_bot = Player.objects.create(room=room, name='HardBot', position=2, is_ai=True, ai_difficulty='hard')
        game_logic.start_game(room)

        # Easy bot forgets one slot when random() < forget_chance
        easy_bot.ai_memory = {'own': {'0': make_card('2'), '1': make_card('3'), '2': make_card('4')}, 'others': {}}
        easy_bot.save()
        with patch.object(random.Random, 'random', return_value=0.0):
            forgot = ai_player._maybe_forget_memory(easy_bot, ai_player._get_cfg(easy_bot), rng=random.Random(1))
        self.assertTrue(forgot)
        self.assertEqual(len(easy_bot.ai_memory['own']), 2)

        # Hard bot NEVER forgets memory
        hard_bot.ai_memory = {'own': {'0': make_card('K', 'clubs'), '2': make_card('4')}, 'others': {str(human.id): {'1': make_card('K', 'hearts')}}}
        hard_bot.save()
        self.assertFalse(ai_player._maybe_forget_memory(hard_bot, ai_player._get_cfg(hard_bot), rng=random.Random(1)))

        # Hard bot Power 9 prioritizes sabotaging player who claimed Cooked
        human.carrots = [make_card('9', 'hearts'), make_card('K', 'hearts'), make_card('5', 'clubs'), make_card('6', 'spades')]
        human.has_claimed_cooked = True
        human.save()
        hard_bot.carrots = [make_card('K', 'clubs'), make_card('5', 'diamonds'), make_card('4', 'hearts'), make_card('3', 'spades')]
        hard_bot.save()
        room.current_turn_index = 2
        room.turn_phase = 'power'
        room.pending_power = '9'
        room.save()

        res = ai_player.execute_ai_step(room, expected_player_id=hard_bot.id, expected_phase='power', rng=random.Random(1))
        self.assertTrue(res['acted'])
        hard_bot.refresh_from_db()
        human.refresh_from_db()
        self.assertEqual(hard_bot.get_carrot(0), make_card('K', 'hearts'))
        self.assertEqual(human.get_carrot(1), make_card('K', 'clubs'))

        # Reactive snap via /api/ai-step/ mode='reactive_snap' during human's phase
        room.state = 'playing'
        room.current_turn_index = 0
        room.turn_phase = 'end_turn'
        room.match_open = True
        room.discard_pile = [make_card('4', 'clubs')]
        room.save()

        from unittest import mock
        with mock.patch('game.ai_player.random.random', return_value=0.0):
            r_react = self.client.post(
                '/api/ai-step/',
                data=json.dumps({'player_id': human.id, 'mode': 'reactive_snap'}),
                content_type='application/json',
                HTTP_X_PLAYER_TOKEN=human.token,
            )
        self.assertEqual(r_react.status_code, 200)
        self.assertTrue(r_react.json()['acted'])
        self.assertEqual(r_react.json()['step'], 'reactive_snap')
        hard_bot.refresh_from_db()
        self.assertIsNone(hard_bot.get_carrot(2))


# ---------------------------------------------------------------------------
# Iteration 1 playtest fixes
# ---------------------------------------------------------------------------
class TestIteration1Fixes(TestCase):

    def test_ai_never_snaps_red_king(self):
        room, players = create_started_game(2)
        bot = players[1]
        bot.is_ai = True
        bot.ai_difficulty = 'hard'
        bot.carrots = [make_card('K', 'hearts'), make_card('5', 'clubs'), make_card('6', 'spades'), make_card('7', 'diamonds')]
        bot.ai_memory = {'own': {'0': make_card('K', 'hearts')}, 'others': {}}
        bot.save()
        room.match_open = True
        room.discard_pile = [make_card('K', 'spades')]
        room.save()

        snaps = ai_player.maybe_ai_snap(room, rng=random.Random(1))
        self.assertIsNone(snaps)
        bot.refresh_from_db()
        self.assertEqual(bot.get_carrot(0), make_card('K', 'hearts'))

    def test_ai_replaces_unknown_before_known_low_card(self):
        room, players = create_started_game(2)
        bot = players[1]
        bot.is_ai = True
        bot.ai_difficulty = 'hard'
        bot.carrots = [make_card('10', 'spades'), make_card('Q', 'clubs'), make_card('3', 'hearts'), make_card('2', 'diamonds')]
        bot.ai_memory = {'own': {'2': make_card('3', 'hearts'), '3': make_card('2', 'diamonds')}, 'others': {}}
        bot.hand = [make_card('K', 'hearts')]
        bot.save()
        room.current_turn_index = 1
        room.turn_phase = 'action'
        room.drawn_source = 'deck'
        room.save()

        ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='action', rng=random.Random(1))
        bot.refresh_from_db()
        self.assertEqual(bot.get_carrot(0), make_card('K', 'hearts'))
        self.assertEqual(bot.get_carrot(2), make_card('3', 'hearts'))
        self.assertEqual(bot.get_carrot(3), make_card('2', 'diamonds'))

    def test_hard_ai_power_9_never_takes_cooked_known_10(self):
        room, players = create_started_game(2)
        human, bot = players
        human.has_claimed_cooked = True
        human.carrots = [make_card('10', 'spades'), make_card('4', 'hearts'), make_card('5', 'clubs'), make_card('6', 'diamonds')]
        human.save()
        bot.is_ai = True
        bot.ai_difficulty = 'hard'
        bot.carrots = [make_card('8', 'clubs'), make_card('3', 'hearts'), make_card('2', 'diamonds'), make_card('A', 'spades')]
        bot.ai_memory = {
            'own': {'0': make_card('8', 'clubs'), '1': make_card('3', 'hearts'), '2': make_card('2', 'diamonds'), '3': make_card('A', 'spades')},
            'others': {str(human.id): {'0': make_card('10', 'spades')}},
        }
        bot.save()
        room.current_turn_index = 1
        room.turn_phase = 'power'
        room.pending_power = '9'
        room.save()

        ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='power', rng=random.Random(1))
        bot.refresh_from_db()
        human.refresh_from_db()
        self.assertEqual(human.get_carrot(0), make_card('10', 'spades'))
        self.assertEqual(bot.get_carrot(0), make_card('4', 'hearts'))

    def test_ai_self_snaps_during_end_turn(self):
        room, players = create_started_game(2)
        bot = players[1]
        bot.is_ai = True
        bot.ai_difficulty = 'hard'
        bot.carrots = [make_card('4', 'spades'), make_card('2', 'hearts'), make_card('A', 'clubs'), make_card('3', 'diamonds')]
        bot.ai_memory = {'own': {'0': make_card('4', 'spades'), '1': make_card('2', 'hearts'), '2': make_card('A', 'clubs'), '3': make_card('3', 'diamonds')}, 'others': {}}
        bot.save()
        room.current_turn_index = 1
        room.turn_phase = 'end_turn'
        room.match_open = True
        room.discard_pile = [make_card('4', 'clubs')]
        room.save()

        res = ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='end_turn', rng=random.Random(0))
        self.assertTrue(res['acted'])
        self.assertEqual(res['step'], 'snap')
        bot.refresh_from_db()
        self.assertIsNone(bot.get_carrot(0))

    def test_ai_six_carrot_cooked_threshold_scaled(self):
        room = Room.objects.create(starting_carrots=6)
        p0 = Player.objects.create(room=room, name='H', position=0)
        bot = Player.objects.create(room=room, name='B', position=1, is_ai=True, ai_difficulty='hard')
        game_logic.start_game(room)
        bot.carrots = [make_card('A', 'hearts'), make_card('A', 'diamonds'), make_card('2', 'clubs'), make_card('2', 'spades'), make_card('A', 'clubs'), make_card('2', 'diamonds')]
        bot.ai_memory = {'own': {str(i): c for i, c in enumerate(bot.carrots)}, 'others': {}}
        bot.save()
        room.current_turn_index = 1
        room.turn_phase = 'end_turn'
        room.save()

        ai_player.execute_ai_step(room, expected_player_id=bot.id, expected_phase='end_turn', rng=random.Random(1))
        bot.refresh_from_db()
        self.assertTrue(bot.has_claimed_cooked)

    def test_wrong_snap_with_empty_deck_does_not_upgrade_hand(self):
        room, players = create_started_game(2)
        p0 = players[0]
        p0.carrots = [make_card('Q', 'spades'), make_card('2', 'hearts'), make_card('3', 'clubs'), make_card('4', 'diamonds')]
        p0.save()
        room.deck = []
        room.discard_pile = [make_card('5', 'hearts')]
        room.match_open = True
        room.save()

        res, err = game_logic.try_match_carrot(p0, 0)
        self.assertIsNone(err)
        self.assertFalse(res['matched'])
        self.assertEqual(res['penalties_added'], 0)
        p0.refresh_from_db()
        room.refresh_from_db()
        self.assertEqual(p0.get_carrot(0), make_card('Q', 'spades'))
        self.assertFalse(room.match_open)

    def test_latecomer_seeded_with_median_score_and_match_sort(self):
        room = Room.objects.create(target_score=50, round_number=1)
        p0 = Player.objects.create(room=room, name='A', position=0, is_host=True, total_score=20)
        p1 = Player.objects.create(room=room, name='B', position=1, total_score=34)
        spec = Player.objects.create(room=room, name='Late', position=2, is_spectator=True, total_score=0)
        game_logic.start_game(room, increment_round=True)
        spec.refresh_from_db()
        self.assertEqual(spec.total_score, 34)
        self.assertFalse(spec.is_spectator)

        # Match complete sorting puts lowest total_score first even if round score is higher
        p0.carrots = [make_card('K', 'spades')]
        p0.total_score = 40
        p0.save()
        p1.carrots = [make_card('A', 'hearts')]
        p1.total_score = 55
        p1.save()
        spec.carrots = [make_card('2', 'hearts')]
        spec.total_score = 60
        spec.save()
        room.state = 'finished'
        room.save()
        scores = game_logic.calculate_scores(room)
        self.assertEqual(scores[0]['player_id'], p0.id)
        self.assertTrue(scores[0]['is_match_winner'])

    def test_return_to_waiting_room_endpoint_and_api_hardening(self):
        room, players = create_started_game(2)
        host, guest = players
        host.is_host = True
        host.save()
        spec = Player.objects.create(room=room, name='Spec', position=2, is_spectator=True)

        # Spectator blocked from /api/ai-step/
        r_spec = self.client.post(
            '/api/ai-step/',
            data=json.dumps({'player_id': spec.id}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=spec.token,
        )
        self.assertEqual(r_spec.status_code, 403)

        # Invalid ?player_id=NaN returns 400
        r_bad_pid = self.client.get(f'/api/game-state/{room.code}/?player_id=NaN')
        self.assertEqual(r_bad_pid.status_code, 400)

        # Negative hand_card_index rejected in discard_from_hand
        room.turn_phase = 'action'
        room.drawn_source = 'deck'
        room.save()
        host.hand = [make_card('5', 'hearts')]
        host.save()
        _, err = game_logic.discard_from_hand(host, -5)
        self.assertEqual(err, 'Invalid hand card index')

        # Canonical URL preserves ?room=
        r_idx = self.client.get('/?room=AB34XY')
        self.assertContains(r_idx, '/?room=AB34XY')

        # Return to waiting room (host only, finished state)
        room.state = 'finished'
        room.round_history = [{'round': 1, 'scores': []}]
        room.save()
        r_nonhost = self.client.post(
            '/api/return-to-waiting/',
            data=json.dumps({'player_id': guest.id}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=guest.token,
        )
        self.assertEqual(r_nonhost.status_code, 400)
        r_host = self.client.post(
            '/api/return-to-waiting/',
            data=json.dumps({'player_id': host.id}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host.token,
        )
        self.assertEqual(r_host.status_code, 200)
        room.refresh_from_db()
        spec.refresh_from_db()
        self.assertEqual(room.state, 'waiting')
        self.assertEqual(room.round_number, 2)
        self.assertFalse(spec.is_spectator)

    def test_invalid_reaction_rejected_before_rate_limit(self):
        room, players = create_started_game(2)
        p0 = players[0]
        for _ in range(8):
            r = self.client.post(
                '/api/react/',
                data=json.dumps({'player_id': p0.id, 'emoji': 'NOPE'}),
                content_type='application/json',
                HTTP_X_PLAYER_TOKEN=p0.token,
            )
            self.assertEqual(r.status_code, 400)


class TestIteration2Fixes(TestCase):

    def setUp(self):
        cache.clear()
        self.client = Client()

    def test_wrong_snap_with_one_unseen_card_adds_penalty_without_upgrade(self):
        room, players = create_started_game(2)
        p0 = players[0]
        p0.carrots = [make_card('Q', 'spades'), make_card('2', 'hearts'), make_card('3', 'clubs'), make_card('4', 'diamonds')]
        p0.save()
        room.deck = [make_card('A', 'hearts')]
        room.discard_pile = [make_card('5', 'hearts')]
        room.match_open = True
        room.save()

        res, err = game_logic.try_match_carrot(p0, 0)
        self.assertIsNone(err)
        self.assertFalse(res['matched'])
        self.assertEqual(res['penalties_added'], 1)
        p0.refresh_from_db()
        room.refresh_from_db()
        self.assertEqual(p0.get_carrot(0), make_card('Q', 'spades'))
        self.assertEqual(len(p0.carrots), 5)
        self.assertEqual(p0.get_carrot(4), make_card('A', 'hearts'))
        self.assertFalse(room.match_open)

    def test_return_to_waiting_room_after_match_over_resets_match_state(self):
        room = Room.objects.create(target_score=50, round_number=2, state='finished')
        host = Player.objects.create(room=room, name='Host', position=0, is_host=True, total_score=55, wins=1)
        guest = Player.objects.create(room=room, name='Guest', position=1, total_score=40, wins=1)
        spec = Player.objects.create(room=room, name='Spec', position=2, is_spectator=True, total_score=0)
        room.round_history = [{'round': 1, 'scores': []}, {'round': 2, 'scores': []}]
        room.save()

        ok, err = game_logic.return_to_waiting_room(host)
        self.assertTrue(ok)
        self.assertIsNone(err)
        room.refresh_from_db()
        host.refresh_from_db()
        guest.refresh_from_db()
        spec.refresh_from_db()
        self.assertEqual(room.state, 'waiting')
        self.assertEqual(room.round_number, 1)
        self.assertEqual(room.round_history, [])
        self.assertEqual(host.total_score, 0)
        self.assertEqual(host.wins, 0)
        self.assertEqual(guest.total_score, 0)
        self.assertEqual(guest.wins, 0)
        self.assertFalse(spec.is_spectator)

    def test_return_to_waiting_room_mid_match_preserves_scores_and_seeds_latecomer(self):
        room = Room.objects.create(target_score=50, round_number=1, state='finished')
        host = Player.objects.create(room=room, name='Host', position=0, is_host=True, total_score=20, wins=1)
        Player.objects.create(room=room, name='Guest', position=1, total_score=34, wins=0)
        spec = Player.objects.create(room=room, name='Late', position=2, is_spectator=True, total_score=0)
        room.round_history = [{'round': 1, 'scores': []}]
        room.save()

        ok, err = game_logic.return_to_waiting_room(host)
        self.assertTrue(ok)
        self.assertIsNone(err)
        room.refresh_from_db()
        spec.refresh_from_db()
        self.assertEqual(room.round_number, 2)
        self.assertEqual(len(room.round_history), 1)
        self.assertEqual(spec.total_score, 34)
        self.assertFalse(spec.is_spectator)

    def test_bool_hand_card_index_rejected_and_scores_exposes_state_version(self):
        room, players = create_started_game(2)
        p0 = players[0]
        room.turn_phase = 'action'
        room.drawn_source = 'deck'
        room.save()
        p0.hand = [make_card('5', 'hearts')]
        p0.save()

        r_disc = self.client.post(
            '/api/discard-card/',
            data=json.dumps({'player_id': p0.id, 'hand_card_index': True}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p0.token,
        )
        self.assertEqual(r_disc.status_code, 400)

        r_rep = self.client.post(
            '/api/replace-carrot/',
            data=json.dumps({'player_id': p0.id, 'hand_card_index': True, 'carrot_index': 0}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=p0.token,
        )
        self.assertEqual(r_rep.status_code, 400)

        r_scores = self.client.get(f'/api/scores/{room.code}/')
        self.assertEqual(r_scores.status_code, 200)
        self.assertIn('state_version', r_scores.json())
        self.assertEqual(r_scores.json()['state_version'], room.state_version)


class TestVerifiedBugRegressions(TestCase):

    @override_settings(RATELIMIT_ENABLED=True)
    def test_db_backed_rate_limit_bucket_enforces_and_resets(self):
        from .models import RateLimitBucket

        RateLimitBucket.objects.all().delete()
        from . import views
        from django.test import RequestFactory

        rf = RequestFactory()
        req = rf.post('/api/create-room/', REMOTE_ADDR='203.0.113.42')
        self.assertIsNone(views._check_rate_limit(req, 'test_bucket', limit=2, window_seconds=60))
        self.assertIsNone(views._check_rate_limit(req, 'test_bucket', limit=2, window_seconds=60))
        resp = views._check_rate_limit(req, 'test_bucket', limit=2, window_seconds=60)
        self.assertIsNotNone(resp)
        self.assertEqual(resp.status_code, 429)
        self.assertEqual(resp['Retry-After'], '60')

        bucket = RateLimitBucket.objects.get(key='rl:test_bucket:203.0.113.42')
        self.assertEqual(bucket.count, 3)

        # Once expired, counter resets to 1
        bucket.expires_at = timezone.now() - timedelta(seconds=1)
        bucket.save(update_fields=['expires_at'])
        self.assertIsNone(views._check_rate_limit(req, 'test_bucket', limit=2, window_seconds=60))
        bucket.refresh_from_db()
        self.assertEqual(bucket.count, 1)

    def test_non_dict_json_rejected_with_400(self):
        for payload in ('null', '[]', '"hello"', '123', 'true'):
            resp = self.client.post(
                '/api/create-room/',
                data=payload,
                content_type='application/json',
            )
            self.assertEqual(resp.status_code, 400, f'Expected 400 for {payload}')
            resp_join = self.client.post(
                '/api/join-room/',
                data=payload,
                content_type='application/json',
            )
            self.assertEqual(resp_join.status_code, 400, f'Expected 400 for {payload}')

    def test_locked_player_refetch_missing_returns_404(self):
        from . import views
        from django.test import RequestFactory

        room, players = create_started_game(2)
        p0 = players[0]
        rf = RequestFactory()
        req = rf.post('/api/draw-card/', HTTP_X_PLAYER_TOKEN=p0.token)
        calls = {'n': 0}
        real_get = Player.objects.select_related('room').get

        def flaky_get(*args, **kwargs):
            calls['n'] += 1
            if calls['n'] == 2:
                raise Player.DoesNotExist()
            return real_get(*args, **kwargs)

        with patch('game.views.Player.objects.select_related') as mock_sr:
            mock_sr.return_value.get.side_effect = flaky_get
            player, err = views._get_authenticated_player(req, {'player_id': p0.id}, lock_room=True)

        self.assertIsNone(player)
        self.assertIsNotNone(err)
        self.assertEqual(err.status_code, 404)

    def test_vercel_requires_secret_key(self):
        import subprocess
        import sys

        env = os.environ.copy()
        env['VERCEL'] = '1'
        env.pop('DJANGO_SECRET_KEY', None)
        proc = subprocess.run(
            [sys.executable, '-c', 'import carrots_game.settings'],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('ImproperlyConfigured', proc.stderr)

    def test_finished_at_set_once_and_serialized(self):
        room, players = create_started_game(2)
        self.assertIsNone(room.finished_at)
        game_logic.finish_round_now(room)
        room.refresh_from_db()
        first_finished = room.finished_at
        self.assertIsNotNone(first_finished)

        # Calling save or finish_round_now again preserves original finished_at
        room.save()
        game_logic.finish_round_now(room)
        room.refresh_from_db()
        self.assertEqual(room.finished_at, first_finished)

        r_scores = self.client.get(f'/api/scores/{room.code}/').json()
        r_state = self.client.get(f'/api/game-state/{room.code}/').json()
        self.assertEqual(r_scores['finished_at'], first_finished.isoformat())
        self.assertEqual(r_state['finished_at'], first_finished.isoformat())

        game_logic.start_game(room, increment_round=True)
        room.refresh_from_db()
        self.assertIsNone(room.finished_at)

    def test_match_miss_reports_kept_face_down_and_penalties(self):
        # 0 unseen
        room, players = create_started_game(2)
        p0 = players[0]
        p0.carrots = [make_card('2', 'hearts')]
        p0.save()
        room.deck = []
        room.discard_pile = [make_card('K', 'spades')]
        room.match_open = True
        room.save()
        res0, err0 = game_logic.try_match_carrot(p0, 0)
        self.assertIsNone(err0)
        self.assertTrue(res0['kept_face_down'])
        self.assertEqual(res0['penalties_added'], 0)
        p0.room.refresh_from_db()
        self.assertTrue(p0.room.action_log[-1]['kept_face_down'])
        self.assertEqual(p0.room.action_log[-1]['penalties_added'], 0)

        # 1 unseen
        room = p0.room
        room.deck = [make_card('3', 'clubs')]
        room.discard_pile = [make_card('K', 'spades')]
        room.match_open = True
        room.save()
        p0.refresh_from_db()
        res1, err1 = game_logic.try_match_carrot(p0, 0)
        self.assertIsNone(err1)
        self.assertTrue(res1['kept_face_down'])
        self.assertEqual(res1['penalties_added'], 1)
        p0.room.refresh_from_db()
        self.assertTrue(p0.room.action_log[-1]['kept_face_down'])
        self.assertEqual(p0.room.action_log[-1]['penalties_added'], 1)

        # >= 2 unseen
        room = p0.room
        room.deck = [make_card('4', 'diamonds'), make_card('5', 'hearts')]
        room.discard_pile = [make_card('K', 'spades')]
        room.match_open = True
        room.save()
        p0.refresh_from_db()
        res2, err2 = game_logic.try_match_carrot(p0, 0)
        self.assertIsNone(err2)
        self.assertFalse(res2['kept_face_down'])
        self.assertEqual(res2['penalties_added'], 2)
        p0.room.refresh_from_db()
        self.assertFalse(p0.room.action_log[-1]['kept_face_down'])
        self.assertEqual(p0.room.action_log[-1]['penalties_added'], 2)

    def test_waiting_room_latecomer_human_and_bot_seeded(self):
        room = Room.objects.create(target_score=50, round_number=2, state='waiting')
        room.round_history = [{'round': 1, 'scores': []}]
        room.save()
        host = Player.objects.create(room=room, name='Host', position=0, is_host=True, total_score=20)
        Player.objects.create(room=room, name='Guest', position=1, total_score=36)

        r_join = self.client.post(
            '/api/join-room/',
            data=json.dumps({'room_code': room.code, 'name': 'LateHuman'}),
            content_type='application/json',
        )
        self.assertEqual(r_join.status_code, 200)
        late_human = Player.objects.get(id=r_join.json()['player_id'])
        self.assertEqual(late_human.total_score, 36)

        r_bot = self.client.post(
            '/api/add-bot/',
            data=json.dumps({'player_id': host.id, 'difficulty': 'medium'}),
            content_type='application/json',
            HTTP_X_PLAYER_TOKEN=host.token,
        )
        self.assertEqual(r_bot.status_code, 200)
        late_bot = Player.objects.get(id=r_bot.json()['bot_id'])
        self.assertEqual(late_bot.total_score, 36)
