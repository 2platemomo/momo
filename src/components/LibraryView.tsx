import { useMemo, useState } from 'react';
import {
  Film,
  FolderOpen,
  Music,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { canOpenFiles, isTauriRuntime, openPath, revealInFolder } from '../lib/api';
import { formatBytes, formatRelativeDate } from '../lib/format';
import type { DownloadRequest, DownloadTask } from '../types';

interface LibraryViewProps {
  history: DownloadTask[];
  onRedownload: (request: DownloadRequest) => Promise<void>;
  onRemoveItem: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
}

type KindFilter = 'all' | 'video' | 'audio';

export function LibraryView({
  history,
  onRedownload,
  onRemoveItem,
  onClearAll,
}: LibraryViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<KindFilter>('all');
  const inDesktop = isTauriRuntime();
  const canOpenLocal = canOpenFiles();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((item) => {
      if (filter !== 'all' && item.kind !== filter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.platform.toLowerCase().includes(q) ||
        (item.uploader?.toLowerCase().includes(q) ?? false) ||
        item.formatLabel.toLowerCase().includes(q)
      );
    });
  }, [history, query, filter]);

  return (
    <section aria-labelledby="library-heading" className="space-y-6 pt-2">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <p className="mono-label" style={{ color: 'var(--accent)' }}>
            02 / Local Library
          </p>
          <h1
            id="library-heading"
            className="font-display"
            style={{ fontSize: 'clamp(2rem, 3.8vw, 2.85rem)', lineHeight: 1.05 }}
          >
            Downloaded media
          </h1>
        </div>

        {history.length > 0 && (
          <button type="button" className="btn-secondary" onClick={() => void onClearAll()}>
            <Trash2 size={14} aria-hidden="true" />
            <span>Clear history</span>
          </button>
        )}
      </div>

      {history.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: '420px' }}>
            <Search
              size={15}
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: '12px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--ink-muted)',
              }}
            />
            <label htmlFor="library-search" className="sr-only">
              Search downloaded media
            </label>
            <input
              id="library-search"
              type="search"
              className="field-input"
              style={{ paddingLeft: '36px' }}
              placeholder="Search title, creator, or platform…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-2" role="group" aria-label="Filter by media type">
            {(['all', 'video', 'audio'] as KindFilter[]).map((item) => (
              <button
                key={item}
                type="button"
                className="pill-btn capitalize"
                aria-pressed={filter === item}
                onClick={() => setFilter(item)}
              >
                {item === 'video' && <Film size={13} aria-hidden="true" />}
                {item === 'audio' && <Music size={13} aria-hidden="true" />}
                <span>{item}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {history.length === 0 ? (
        <div className="surface-panel px-6 py-12 text-center" style={{ borderStyle: 'dashed', boxShadow: 'none' }}>
          <p className="font-medium">Your library is empty</p>
          <p className="text-sm mt-1" style={{ color: 'var(--ink-muted)' }}>
            Completed downloads will appear here with quick open and redownload actions.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="surface-panel px-6 py-10 text-center space-y-3" style={{ borderStyle: 'dashed', boxShadow: 'none' }}>
          <p className="font-medium">No matching items</p>
          <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>
            {query.trim()
              ? `Nothing matched “${query.trim()}”${filter !== 'all' ? ` in ${filter}` : ''}.`
              : `No ${filter} downloads saved yet.`}
          </p>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Reset filters
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filtered.map((item) => (
            <article
              key={item.id}
              className="surface-panel p-4 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="flex items-center gap-3.5 min-w-0" style={{ flex: '1 1 280px' }}>
                <div
                  style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: '6px',
                    background: 'var(--surface-sunk)',
                    color: 'var(--ink-secondary)',
                    display: 'grid',
                    placeItems: 'center',
                    flexShrink: 0,
                  }}
                  aria-hidden="true"
                >
                  {item.kind === 'audio' ? <Music size={18} /> : <Film size={18} />}
                </div>
                <div className="min-w-0">
                  <h2 className="font-medium text-sm" style={{ wordBreak: 'break-word' }}>
                    {item.title}
                  </h2>
                  <p className="text-xs font-mono tabular mt-0.5" style={{ color: 'var(--ink-muted)' }}>
                    {item.platform} · {item.formatLabel} · {formatBytes(item.totalBytes ?? item.downloadedBytes)} ·{' '}
                    {formatRelativeDate(item.completedAt ?? item.createdAt)}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5" style={{ flexShrink: 0 }}>
                {(canOpenLocal || (item.outputPath && item.outputPath.startsWith('http'))) && item.outputPath && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void openPath(item.outputPath!)}
                    >
                      {item.outputPath.startsWith('http') ? 'Save' : 'Open'}
                    </button>
                    {inDesktop && (
                      <button
                        type="button"
                        className="btn-icon"
                        onClick={() => void revealInFolder(item.outputPath!)}
                        aria-label={`Show ${item.title} in folder`}
                        title="Show in folder"
                      >
                        <FolderOpen size={15} aria-hidden="true" />
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => void onRedownload(item.request)}
                  aria-label={`Download ${item.title} again`}
                  title="Download again"
                >
                  <RefreshCw size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => void onRemoveItem(item.id)}
                  aria-label={`Remove ${item.title} from history`}
                  title="Remove from history"
                >
                  <Trash2 size={15} aria-hidden="true" />
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
