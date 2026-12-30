import { Github, Moon, Sun } from 'lucide-react';
import { GITHUB_REPO_URL, openExternalUrl } from '../lib/api';
import type { AppView } from '../types';

interface HeaderProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  activeCount: number;
  theme: 'paper' | 'obsidian';
  onToggleTheme: () => void;
}

const NAV_ITEMS: { id: AppView; index: string; label: string }[] = [
  { id: 'download', index: '01', label: 'Download' },
  { id: 'library', index: '02', label: 'Library' },
  { id: 'feeds', index: '03', label: 'Feeds' },
  { id: 'settings', index: '04', label: 'Settings' },
];

export function Header({
  activeView,
  onNavigate,
  activeCount,
  theme,
  onToggleTheme,
}: HeaderProps) {
  return (
    <header className="top-bar">
      <div className="app-container top-bar-inner">
        <button
          type="button"
          className="brand-group"
          onClick={() => onNavigate('download')}
          aria-label="MOMO home"
        >
          <img
            src="/momo-logo.png"
            alt=""
            width={32}
            height={32}
            style={{ borderRadius: '7px', flexShrink: 0, display: 'block' }}
            aria-hidden="true"
          />
          <span className="brand-wordmark">momo</span>
          <span className="brand-company">2platemomo</span>
        </button>

        <nav className="nav-tabs" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const isCurrent = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="nav-tab"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onNavigate(item.id)}
              >
                <span className="nav-tab-index" aria-hidden="true">
                  {item.index}
                </span>
                <span>{item.label}</span>
                {item.id === 'download' && activeCount > 0 && (
                  <span className="nav-badge" aria-label={`${activeCount} active downloads`}>
                    {activeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="top-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
            aria-label="Open 2platemomo MOMO repository on GitHub"
          >
            <Github size={15} aria-hidden="true" />
            <span className="hidden sm:inline">GitHub</span>
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={onToggleTheme}
            aria-label={theme === 'paper' ? 'Switch to Obsidian dark theme' : 'Switch to Rice Paper light theme'}
            title={theme === 'paper' ? 'Obsidian dark theme' : 'Rice Paper light theme'}
          >
            {theme === 'paper' ? <Moon size={16} aria-hidden="true" /> : <Sun size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </header>
  );
}
