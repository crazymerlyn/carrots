from django.contrib import admin
from django.urls import path, include

from game import views as game_views

urlpatterns = [
    path('admin/', admin.site.urls),
    path('api/', include('game.urls')),
    path('favicon.ico', game_views.favicon_redirect, name='favicon'),
    path('', game_views.index, name='home'),
]
