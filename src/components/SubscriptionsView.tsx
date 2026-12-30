import { useState } from 'react';
import { Download, Loader2, Plus, RefreshCw, Rss, Trash2 } from 'lucide-react';
import { formatRelativeDate, isValidHttpUrl } from '../lib/format';
import type { Subscription } from '../types';

interface SubscriptionsViewProps {
  subscriptions: Subscription[];
  onAdd: (feedUrl: string) => Promise<void>;
  onRefresh: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onQuickDownload: (url: string, title: string) => Promise<void>;
}

export function SubscriptionsView({
  subscriptions,
  onAdd,
  onRefresh,
  onRemove,
  onQuickDownload,
}: SubscriptionsViewProps) {
  const [feedUrl, setFeedUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidHttpUrl(feedUrl)) {
      setError('Enter a valid RSS or Atom feed URL starting with https://.');
      return;
    }
    setError(null);
    setAdding(true);
    try {
      await onAdd(feedUrl.trim());
      setFeedUrl('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not subscribe to this feed.');
    } finally {
      setAdding(false);
    }
  }

  async function handleRefresh(id: string) {
    setRefreshingId(id);
    setError(null);
    try {
      await onRefresh(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh feed.');
    } finally {
      setRefreshingId(null);
    }
  }

  return (
    <section aria-labelledby="feeds-heading" className="space-y-6 pt-2">
      <div className="space-y-1.5">
        <p className="mono-label" style={{ color: 'var(--accent)' }}>
          04 / Channel Feeds
        </p>
        <h1
          id="feeds-heading"
          className="font-display"
          style={{ fontSize: 'clamp(2rem, 3.8vw, 2.85rem)', lineHeight: 1.05 }}
        >
          RSS subscriptions
        </h1>
        <p className="text-sm" style={{ color: 'var(--ink-muted)', maxWidth: '62ch' }}>
          Follow YouTube Atom feeds or podcast RSS URLs locally and send new uploads straight to your download queue.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-2">
        <label htmlFor="feed-url-input" className="sr-only">
          RSS or Atom feed URL
        </label>
        <div
          className="surface-panel"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '8px' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1 1 280px', paddingLeft: '8px' }}>
            <Rss size={16} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} aria-hidden="true" />
            <input
              id="feed-url-input"
              type="url"
              className="w-full bg-transparent text-sm"
              style={{ border: 0, minHeight: '38px' }}
              value={feedUrl}
              onChange={(e) => {
                setFeedUrl(e.target.value);
                if (error) setError(null);
              }}
              placeholder="https://www.youtube.com/feeds/videos.xml?channel_id=..."
              aria-invalid={error ? 'true' : undefined}
              aria-describedby={error ? 'feed-url-error' : undefined}
            />
          </div>
          <button type="submit" className="btn-primary" disabled={adding}>
            {adding ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
            <span>{adding ? 'Adding…' : 'Follow feed'}</span>
          </button>
        </div>
        {error && (
          <p id="feed-url-error" role="alert" className="text-sm font-medium" style={{ color: 'var(--status-err)' }}>
            {error}
          </p>
        )}
      </form>

      {subscriptions.length === 0 ? (
        <div className="surface-panel px-6 py-12 text-center" style={{ borderStyle: 'dashed', boxShadow: 'none' }}>
          <p className="font-medium">No feeds followed yet</p>
          <p className="text-sm mt-1" style={{ color: 'var(--ink-muted)' }}>
            Add any RSS or YouTube channel XML feed above to check for new uploads inside MOMO.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {subscriptions.map((sub) => (
            <article key={sub.id} className="surface-panel p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="font-semibold text-base">{sub.title}</h2>
                  <p className="text-xs font-mono tabular" style={{ color: 'var(--ink-muted)' }}>
                    Checked {formatRelativeDate(sub.lastChecked)} · {sub.items.length} items
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void handleRefresh(sub.id)}
                    disabled={refreshingId === sub.id}
                  >
                    <RefreshCw
                      size={14}
                      className={refreshingId === sub.id ? 'animate-spin' : ''}
                      aria-hidden="true"
                    />
                    <span>Refresh</span>
                  </button>
                  <button
                    type="button"
                    className="btn-icon"
                    onClick={() => void onRemove(sub.id)}
                    aria-label={`Remove feed ${sub.title}`}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {sub.lastError && (
                <p role="alert" className="text-xs rounded-md px-3 py-2" style={{ color: 'var(--status-err)', background: 'var(--status-err-bg)' }}>
                  {sub.lastError}
                </p>
              )}

              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {sub.items.slice(0, 6).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium" style={{ wordBreak: 'break-word' }}>
                        {item.title}
                      </p>
                      <p className="text-xs font-mono tabular" style={{ color: 'var(--ink-muted)' }}>
                        {formatRelativeDate(item.publishedAt)}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void onQuickDownload(item.url, item.title)}
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>Queue</span>
                    </button>
                  </div>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
