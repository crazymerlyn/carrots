from django.core.management.base import BaseCommand

from game import game_logic


class Command(BaseCommand):
    help = 'Delete Carrots rooms that have been inactive for longer than --hours.'

    def add_arguments(self, parser):
        parser.add_argument(
            '--hours',
            type=int,
            default=48,
            help='Delete rooms not updated within this many hours (default: 48).',
        )

    def handle(self, *args, **options):
        hours = options['hours']
        deleted = game_logic.cleanup_stale_rooms(max_age_hours=hours)
        self.stdout.write(self.style.SUCCESS(f'Deleted {deleted} stale room(s) older than {hours}h.'))
