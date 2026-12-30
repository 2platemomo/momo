import { useMemo, useState } from 'react';
import { Download, ExternalLink, Gamepad2, Github } from 'lucide-react';
import { MOMO_GAMES } from '../data/games';
import { openExternalUrl } from '../lib/api';

type SeriesFilter = 'all' | 'puzzle' | 'arcade';

export function GamesView() {
  const [series, setSeries] = useState<SeriesFilter>('all');

  const visibleGames = useMemo(
    () => (series === 'all' ? MOMO_GAMES : MOMO_GAMES.filter((g) => g.series === series)),
    [series]
  );

  return (
    <section aria-labelledby="games-heading" className="space-y-6 pt-2">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <p className="mono-label" style={{ color: 'var(--accent)' }}>
            02 / 2platemomo Games
          </p>
          <h1
            id="games-heading"
            className="font-display"
            style={{ fontSize: 'clamp(2rem, 3.8vw, 2.85rem)', lineHeight: 1.05 }}
          >
            Play free in browser or Android
          </h1>
          <p className="text-sm" style={{ color: 'var(--ink-muted)', maxWidth: '62ch' }}>
            10 public games from 2platemomo — instant web builds and v1.0.0 Android APKs with source repositories.
          </p>
        </div>

        <div className="flex items-center gap-2" role="group" aria-label="Filter games by series">
          {(
            [
              { id: 'all', label: `All (${MOMO_GAMES.length})` },
              { id: 'puzzle', label: 'Puzzle (4)' },
              { id: 'arcade', label: 'Arcade (6)' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              className="pill-btn"
              aria-pressed={series === item.id}
              onClick={() => setSeries(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div
        className="grid gap-4"
        style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}
      >
        {visibleGames.map((game) => (
          <article key={game.id} className="surface-panel p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="status-chip" data-tone={game.series === 'arcade' ? 'accent' : 'neutral'}>
                  {game.series === 'arcade' ? '4K Arcade' : 'Puzzle'}
                </span>
                <span className="font-mono text-xs tabular" style={{ color: 'var(--ink-muted)' }}>
                  {game.orientation} · {game.sizeMb.toFixed(1)} MB
                </span>
              </div>
              <h2 className="font-semibold text-base flex items-center gap-2">
                <Gamepad2 size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} aria-hidden="true" />
                <span>{game.name}</span>
              </h2>
              <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>
                {game.tagline}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                className="btn-primary"
                style={{ minHeight: '36px', padding: '0 13px', fontSize: '13px' }}
                onClick={() => void openExternalUrl(game.webUrl)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>Play</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void openExternalUrl(game.apkReleaseUrl)}
              >
                <Download size={14} aria-hidden="true" />
                <span>APK</span>
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => void openExternalUrl(game.itchUrl)}
              >
                itch.io
              </button>
              <button
                type="button"
                className="btn-icon"
                onClick={() => void openExternalUrl(game.repoUrl)}
                aria-label={`Open ${game.name} source on GitHub`}
                title="GitHub source"
              >
                <Github size={14} aria-hidden="true" />
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
