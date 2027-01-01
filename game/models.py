import random
import secrets
from django.db import models


ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'


def generate_room_code():
    return ''.join(random.choices(ROOM_CODE_ALPHABET, k=6))


def generate_player_token():
    return secrets.token_urlsafe(24)


SUITS = ['hearts', 'diamonds', 'clubs', 'spades']
VALUES = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']


def create_deck():
    deck = []
    for suit in SUITS:
        for value in VALUES:
            deck.append({'suit': suit, 'value': value})
    random.shuffle(deck)
    return deck


def card_score(card):
    value = card['value']
    suit = card['suit']

    if value in ['J', 'Q']:
        return 10
    if value == 'K':
        if suit in ['hearts', 'diamonds']:
            return -1
        return 10
    if value == 'A':
        return 1
    return int(value)


def card_key(card):
    return f"{card['value']}_of_{card['suit']}"


def card_label(card):
    symbols = {
        'hearts': '♥',
        'diamonds': '♦',
        'clubs': '♣',
        'spades': '♠',
    }
    return f"{card['value']}{symbols.get(card['suit'], '')}"


class Room(models.Model):
    TURN_PHASE_CHOICES = [
        ('draw', 'Waiting to draw'),
        ('action', 'Holding drawn card'),
        ('power', 'Executing card power'),
        ('end_turn', 'Optional cooked claim / end turn'),
    ]

    code = models.CharField(max_length=6, unique=True, default=generate_room_code)
    state = models.CharField(
        max_length=20,
        choices=[
            ('waiting', 'Waiting for players'),
            ('playing', 'Game in progress'),
            ('finished', 'Game over'),
        ],
        default='waiting'
    )
    deck = models.JSONField(default=list)
    discard_pile = models.JSONField(default=list)
    current_turn_index = models.IntegerField(default=0)
    turn_phase = models.CharField(max_length=20, choices=TURN_PHASE_CHOICES, default='draw')
    drawn_source = models.CharField(max_length=10, blank=True, default='')
    pending_power = models.CharField(max_length=2, blank=True, default='')
    match_open = models.BooleanField(default=False)
    round_number = models.IntegerField(default=1)
    action_log = models.JSONField(default=list)
    reactions = models.JSONField(default=list)
    state_version = models.PositiveIntegerField(default=1)
    starting_carrots = models.IntegerField(default=4)
    target_score = models.IntegerField(default=0)
    turn_timer_seconds = models.IntegerField(default=0)
    turn_started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    round_history = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True, db_index=True)

    def save(self, *args, **kwargs):
        if not self.code:
            code = generate_room_code()
            while Room.objects.filter(code=code).exists():
                code = generate_room_code()
            self.code = code
        if not self._state.adding:
            self.state_version = (self.state_version or 0) + 1
            if 'update_fields' in kwargs and kwargs['update_fields'] is not None:
                fields = set(kwargs['update_fields'])
                fields.add('state_version')
                fields.add('updated_at')
                kwargs['update_fields'] = list(fields)
        super().save(*args, **kwargs)

    def get_top_discard(self):
        if self.discard_pile:
            return self.discard_pile[-1]
        return None

    def __str__(self):
        return f"Room {self.code} ({self.state})"


class Player(models.Model):
    AI_DIFFICULTY_CHOICES = [
        ('easy', 'Easy'),
        ('medium', 'Medium'),
        ('hard', 'Hard'),
    ]

    room = models.ForeignKey(Room, on_delete=models.CASCADE, related_name='players')
    name = models.CharField(max_length=50)
    position = models.IntegerField()

    # Legacy fixed-slot columns preserved for zero-downtime Postgres migration.
    carrot_0 = models.JSONField(null=True, blank=True)
    carrot_1 = models.JSONField(null=True, blank=True)
    carrot_2 = models.JSONField(null=True, blank=True)
    carrot_3 = models.JSONField(null=True, blank=True)

    visible_0 = models.BooleanField(default=False)
    visible_1 = models.BooleanField(default=False)
    visible_2 = models.BooleanField(default=False)
    visible_3 = models.BooleanField(default=False)

    carrots = models.JSONField(default=list)
    peekable_slots = models.JSONField(default=list)
    hand = models.JSONField(default=list)
    is_ready = models.BooleanField(default=False)
    has_claimed_cooked = models.BooleanField(default=False)
    token = models.CharField(max_length=64, blank=True, default=generate_player_token)
    wins = models.IntegerField(default=0)
    is_ai = models.BooleanField(default=False)
    ai_difficulty = models.CharField(max_length=10, choices=AI_DIFFICULTY_CHOICES, default='medium')
    ai_memory = models.JSONField(default=dict)
    is_host = models.BooleanField(default=False)
    is_spectator = models.BooleanField(default=False)
    total_score = models.IntegerField(default=0)

    class Meta:
        unique_together = ['room', 'position']

    def get_carrots(self):
        if self.carrots:
            return list(self.carrots)
        legacy = [self.carrot_0, self.carrot_1, self.carrot_2, self.carrot_3]
        if any(c is not None for c in legacy):
            return legacy
        return []

    def get_carrot(self, index):
        carrots = self.get_carrots()
        if 0 <= index < len(carrots):
            return carrots[index]
        return None

    def set_carrot(self, index, card):
        carrots = self.get_carrots()
        while len(carrots) <= index:
            carrots.append(None)
        carrots[index] = card
        self.carrots = carrots
        if 0 <= index < 4:
            setattr(self, f'carrot_{index}', card)

    def add_penalty_carrot(self, card):
        carrots = self.get_carrots()
        carrots.append(card)
        self.carrots = carrots

    def active_carrot_count(self):
        return sum(1 for c in self.get_carrots() if c is not None)

    def get_visible(self, index):
        return index in (self.peekable_slots or [])

    def set_visible(self, index, visible):
        slots = list(self.peekable_slots or [])
        if visible and index not in slots:
            slots.append(index)
        elif not visible and index in slots:
            slots.remove(index)
        self.peekable_slots = slots
        if 0 <= index < 4:
            setattr(self, f'visible_{index}', bool(visible))

    def calculate_score(self):
        score = 0
        for carrot in self.get_carrots():
            if carrot:
                score += card_score(carrot)
        for card in self.hand:
            score += card_score(card)
        return score

    def __str__(self):
        return f"{self.name} in Room {self.room.code}"


class RateLimitBucket(models.Model):
    """Fixed-window per-IP/player rate-limit counter shared across serverless instances."""
    key = models.CharField(max_length=128, unique=True)
    count = models.PositiveIntegerField(default=0)
    expires_at = models.DateTimeField(db_index=True)

    def __str__(self):
        return f"RateLimitBucket({self.key}={self.count})"
