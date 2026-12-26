from django.urls import path
from . import views

urlpatterns = [
    path('create-room/', views.create_room, name='create_room'),
    path('create-solo-game/', views.create_solo_game, name='create_solo_game'),
    path('join-room/', views.join_room, name='join_room'),
    path('add-bot/', views.add_bot, name='add_bot'),
    path('remove-bot/', views.remove_bot, name='remove_bot'),
    path('ai-step/', views.ai_step, name='ai_step'),
    path('start-game/', views.start_game, name='start_game'),
    path('play-again/', views.play_again, name='play_again'),
    path('game-state/<str:room_code>/', views.game_state, name='game_state'),
    path('acknowledge-peek/', views.acknowledge_peek, name='acknowledge_peek'),
    path('draw-card/', views.draw_card, name='draw_card'),
    path('discard-card/', views.discard_card, name='discard_card'),
    path('replace-carrot/', views.replace_carrot_view, name='replace_carrot'),
    path('claim-cooked/', views.claim_cooked_view, name='claim_cooked'),
    path('end-turn/', views.end_turn_view, name='end_turn'),
    path('skip-power/', views.skip_power_view, name='skip_power'),
    path('use-power/', views.use_power, name='use_power'),
    path('try-match/', views.try_match, name='try_match'),
    path('scores/<str:room_code>/', views.scores, name='scores'),
]
