import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { Channel, ViewMode, SearchMode, StreamCheckResult } from './types';
import MainView from './MainView';
import SettingsView from './SettingsView';

// Providers pad playlists with fake "channels" that are really section
// headers, e.g. "####### DAZN CANADA PPV #######". Their URLs still resolve to
// a stream, so checking them would cost a full decode each for nothing.
function isSectionHeader(name: string): boolean {
  return /^#{2,}.*#{2,}$/.test(name.trim());
}

function initTheme() {
  document.documentElement.setAttribute('data-theme', 'dark');
}

export default function App() {
  const [allChannels, setAllChannels] = useState<Channel[]>([]);
  const [favouriteUrls, setFavouriteUrls] = useState<Set<string>>(new Set());
  const [favouriteCategories, setFavouriteCategories] = useState<Set<string>>(new Set());
  const [markedUrls, setMarkedUrls] = useState<Set<string>>(new Set());
  const [checkResults, setCheckResults] = useState<Map<string, StreamCheckResult>>(new Map());
  const [checking, setChecking] = useState(false);
  // Channels currently found/filtered in MainView — the fallback check target
  // when nothing is marked. Empty while settings are open (MainView unmounted).
  const [visibleUrls, setVisibleUrls] = useState<string[]>([]);
  const [historyUrls, setHistoryUrls] = useState<string[]>([]);
  const [nowPlayingToast, setNowPlayingToast] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('channels');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState<SearchMode>('plain');
  const [stripSuperscript, setStripSuperscript] = useState(false);
  const [vpnEnabled, setVpnEnabled] = useState(false);
  const [hasVpnDomain, setHasVpnDomain] = useState(false);
  const [drillCategory, setDrillCategory] = useState<string | null>(null);
  const [debugText, setDebugText] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const playbackTrailRef = useRef<{ urls: string[]; index: number }>({ urls: [], index: -1 });
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playbackRequestRef = useRef(0);
  // Search active in the categories view before drilling in, restored on drill-out
  const savedCategorySearchRef = useRef('');
  const channelByUrl = useMemo(() => new Map(allChannels.map(ch => [ch.stream_url, ch])), [allChannels]);

  const loadChannels = useCallback(async () => {
    try {
      const t0 = performance.now();
      const [channels, favUrls, favCategories, histUrls, stripSetting, searchModeSetting, vpnSetting, playlists] = await Promise.all([
        window.electronAPI.getChannels(),
        window.electronAPI.getFavourites(),
        window.electronAPI.getFavouriteCategories(),
        window.electronAPI.getHistory(),
        window.electronAPI.getSetting('strip_superscript'),
        window.electronAPI.getSetting('search_mode'),
        window.electronAPI.getSetting('vpn_enabled'),
        window.electronAPI.getPlaylists(),
      ]);
      console.log(`[renderer] getChannels + getFavourites + getHistory: ${performance.now() - t0}ms`);

      setAllChannels(channels);
      setFavouriteUrls(new Set(favUrls));
      setFavouriteCategories(new Set(favCategories));
      setHistoryUrls(histUrls);
      setStripSuperscript(stripSetting === '1');
      setSearchMode(searchModeSetting === 'regex' ? 'regex' : 'plain');
      setVpnEnabled(vpnSetting === '1');
      setHasVpnDomain(playlists.some(p => p.vpn_domain));
      setDebugText(`${channels.length} channels loaded`);
      console.log(`[renderer] total loadChannels: ${performance.now() - t0}ms`);
    } catch (e) {
      window.electronAPI.logFromRenderer('error', `loadChannels: ${String(e)}`);
    }
  }, []);

  useEffect(() => {
    initTheme();
    let cancelled = false;

    const initialize = async () => {
      // Show cached channels immediately; playlist refreshes can take a while.
      await loadChannels();

      try {
        const autoRefresh = await window.electronAPI.getSetting('refresh_playlists_on_startup');
        // Missing settings use the default-on behaviour.
        if (autoRefresh === '0' || cancelled) return;

        const playlists = await window.electronAPI.getPlaylists();
        for (const playlist of playlists) {
          if (cancelled) return;
          try {
            await window.electronAPI.refreshPlaylist(playlist.id);
          } catch (e) {
            await window.electronAPI.logFromRenderer(
              'error',
              `startup playlist refresh (${playlist.name}): ${String(e)}`,
            );
          }
        }

        if (!cancelled && playlists.length > 0) await loadChannels();
      } catch (e) {
        await window.electronAPI.logFromRenderer('error', `startup playlist refresh: ${String(e)}`);
      }
    };

    void initialize();
    return () => { cancelled = true; };
  }, [loadChannels]);

  useEffect(() => {
    return window.electronAPI.onStreamCheckResult(r => {
      setCheckResults(prev => new Map(prev).set(r.streamUrl, r));
    });
  }, []);

  // "/" to focus search, Tab to cycle views
  useEffect(() => {
    const views: ViewMode[] = ['channels', 'categories', 'history', 'favourites'];
    const handler = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const inInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
      if (e.key === '/' && active !== searchInputRef.current) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Tab' && !inInput && !settingsOpen) {
        e.preventDefault();
        setViewMode(prev => {
          const idx = views.indexOf(prev);
          return views[(idx + 1) % views.length];
        });
        setDrillCategory(null);
        setSearchQuery('');
        savedCategorySearchRef.current = '';
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [settingsOpen]);

  // Entering a category clears the search (to browse its channels); leaving it
  // restores whatever was searched in the categories view.
  const handleDrillCategory = useCallback((cat: string | null) => {
    if (cat !== null && drillCategory === null) {
      savedCategorySearchRef.current = searchQuery;
      setSearchQuery('');
    } else if (cat === null && drillCategory !== null) {
      setSearchQuery(savedCategorySearchRef.current);
    }
    setDrillCategory(cat);
  }, [drillCategory, searchQuery]);

  const handleToggleFavourite = useCallback(async (streamUrl: string) => {
    const { isFavourite } = await window.electronAPI.toggleFavourite(streamUrl);
    setFavouriteUrls(prev => {
      const next = new Set(prev);
      if (isFavourite) {
        next.add(streamUrl);
      } else {
        next.delete(streamUrl);
      }
      return next;
    });
  }, []);

  const handleToggleFavouriteCategory = useCallback(async (categoryName: string) => {
    const { isFavourite } = await window.electronAPI.toggleFavouriteCategory(categoryName);
    setFavouriteCategories(prev => {
      const next = new Set(prev);
      if (isFavourite) next.add(categoryName);
      else next.delete(categoryName);
      return next;
    });
  }, []);

  const handleToggleMarked = useCallback((streamUrl: string) => {
    setMarkedUrls(prev => {
      const next = new Set(prev);
      if (next.has(streamUrl)) {
        next.delete(streamUrl);
      } else {
        next.add(streamUrl);
      }
      return next;
    });
  }, []);

  const checkableUrls = useMemo(
    () => new Set(allChannels.filter(ch => !isSectionHeader(ch.name)).map(ch => ch.stream_url)),
    [allChannels],
  );
  const visibleCheckableUrls = useMemo(
    () => [...new Set(visibleUrls)].filter(u => checkableUrls.has(u)),
    [visibleUrls, checkableUrls],
  );

  const handleStartCheck = useCallback(async () => {
    // Marked channels take priority; with none marked, check everything
    // currently found in the view. Dedupe — playlists can share stream URLs.
    const urls = markedUrls.size > 0
      ? [...markedUrls].filter(u => checkableUrls.has(u))
      : visibleCheckableUrls;
    if (urls.length === 0) return;
    setChecking(true);
    setCheckResults(new Map(urls.map(u => [u, { streamUrl: u, status: 'pending' as const }])));
    try {
      await window.electronAPI.runStreamCheck(urls);
    } catch (e) {
      window.electronAPI.logFromRenderer('error', `streamcheck: ${String(e)}`);
    } finally {
      setChecking(false);
      // Drop entries left pending/checking by a cancel mid-run
      setCheckResults(prev => new Map([...prev].filter(([, r]) => r.status !== 'pending' && r.status !== 'checking')));
    }
  }, [markedUrls, checkableUrls, visibleCheckableUrls]);

  const handleCancelCheck = useCallback(() => {
    window.electronAPI.cancelStreamCheck();
  }, []);

  const handleClearCheck = useCallback(() => {
    setMarkedUrls(new Set());
    setCheckResults(new Map());
  }, []);

  const playChannel = useCallback((streamUrl: string, skipHistory = false) => {
    const request = ++playbackRequestRef.current;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setNowPlayingToast(null);
    setPlaybackError(null);
    void window.electronAPI.playChannel(streamUrl, skipHistory).then(() => {
      if (!skipHistory) {
        setHistoryUrls(prev => [streamUrl, ...prev.filter(u => u !== streamUrl)]);
      }
      if (request !== playbackRequestRef.current) return;
      const channel = channelByUrl.get(streamUrl);
      if (channel) {
        setNowPlayingToast(channel.name);
        toastTimerRef.current = setTimeout(() => setNowPlayingToast(null), 2500);
      }
    }).catch(error => {
      void window.electronAPI.logFromRenderer('error', `play channel: ${String(error)}`);
      if (request !== playbackRequestRef.current) return;
      // Electron prefixes errors crossing IPC; show the actionable player message.
      const message = String(error);
      const start = message.indexOf('Could not launch ');
      setPlaybackError(start >= 0 ? message.slice(start) : 'Could not start playback. See Settings → Logs for details.');
    });
  }, [channelByUrl]);

  const handlePlayChannel = useCallback((streamUrl: string, skipHistory = false) => {
    const trail = playbackTrailRef.current;
    if (trail.urls[trail.index] !== streamUrl) {
      trail.urls = [...trail.urls.slice(0, trail.index + 1), streamUrl];
      trail.index = trail.urls.length - 1;
    }
    playChannel(streamUrl, skipHistory);
  }, [playChannel]);

  const navigatePlayback = useCallback((direction: -1 | 1) => {
    const trail = playbackTrailRef.current;
    for (let index = trail.index + direction; index >= 0 && index < trail.urls.length; index += direction) {
      const url = trail.urls[index];
      if (!channelByUrl.has(url)) continue;
      trail.index = index;
      playChannel(url);
      return;
    }
  }, [channelByUrl, playChannel]);

  useEffect(() => {
    const preventNavigation = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    };
    const handleMouseUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      navigatePlayback(e.button === 3 ? -1 : 1);
    };
    document.addEventListener('mousedown', preventNavigation);
    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('auxclick', preventNavigation);
    return () => {
      document.removeEventListener('mousedown', preventNavigation);
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('auxclick', preventNavigation);
    };
  }, [navigatePlayback]);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const handleViewChange = (mode: ViewMode) => {
    if (settingsOpen) setSettingsOpen(false);
    if (mode === viewMode && !drillCategory) return;
    setViewMode(mode);
    setDrillCategory(null);
    setSearchQuery('');
    savedCategorySearchRef.current = '';
  };

  const handleSettingsToggle = () => {
    setSettingsOpen(prev => !prev);
  };

  const toggleSearchMode = useCallback(() => {
    setSearchMode(prev => {
      const next = prev === 'regex' ? 'plain' : 'regex';
      window.electronAPI.setSetting('search_mode', next);
      return next;
    });
  }, []);

  const toggleVpn = () => {
    const next = !vpnEnabled;
    setVpnEnabled(next);
    void window.electronAPI.setSetting('vpn_enabled', next ? '1' : '0');
  };

  const handleSearchChange = useCallback((query: string) => {
    setSearchQuery(query);
    void window.electronAPI.appendSearch(query).catch((error) => {
      void window.electronAPI.logFromRenderer('error', `append search: ${String(error)}`);
    });
  }, []);



  const searchPlaceholder = searchMode === 'regex'
    ? 'Regex, e.g. tnt sports [1-4]'
    : drillCategory
    ? 'Search in category...'
    : viewMode === 'channels'
      ? 'Search channels...'
      : viewMode === 'categories'
        ? 'Search categories...'
        : viewMode === 'history'
          ? 'Search history...'
          : 'Search favourites...';

  return (
    <>
      <header className="toolbar">
        <div className="nav-left">
          <div className="view-toggle">
            {(['channels', 'categories', 'history', 'favourites'] as const).map(mode => (
              <button
                key={mode}
                className={`toggle-btn${viewMode === mode && !settingsOpen ? ' active' : ''}`}
                onClick={() => handleViewChange(mode)}
              >
                {mode.charAt(0).toUpperCase() + mode.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <div className="search-bar">
          <svg className="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            type="text"
            id="search-input"
            ref={searchInputRef}
            placeholder={searchPlaceholder}
            value={searchQuery}
            onChange={e => handleSearchChange(e.target.value)}
          />
          <button
            id="search-mode-toggle"
            className={searchMode === 'regex' ? 'active' : ''}
            title={searchMode === 'regex'
              ? 'Regex search — click for plain text'
              : 'Plain text search — click for regex'}
            onClick={toggleSearchMode}
          >
            .*
          </button>
        </div>
        <div className="nav-right">
          <span id="debug-timer">{debugText}</span>
          {checking && (
            <span id="check-progress">
              {[...checkResults.values()].filter(r => r.status !== 'pending' && r.status !== 'checking').length}
              /{checkResults.size}
            </span>
          )}
          <button
            id="vpn-toggle"
            className={vpnEnabled && hasVpnDomain ? 'active' : ''}
            aria-pressed={vpnEnabled && hasVpnDomain}
            disabled={!hasVpnDomain}
            title={!hasVpnDomain
              ? 'Add a VPN domain to a playlist in Settings first'
              : vpnEnabled
                ? 'Using VPN domains — click for the normal ones'
                : 'Using normal domains — click for the VPN ones'}
            onClick={toggleVpn}
          >
            VPN
          </button>
          <button
            id="check-start"
            title={
              checking
                ? 'Stop checking'
                : markedUrls.size > 0
                  ? `Check ${markedUrls.size} marked stream${markedUrls.size === 1 ? '' : 's'}`
                  : `Check ${visibleCheckableUrls.length} visible channels`
            }
            disabled={!checking && markedUrls.size === 0 && visibleCheckableUrls.length === 0}
            onClick={checking ? handleCancelCheck : handleStartCheck}
          >
            {checking ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="6" y="6" width="12" height="12" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="6 3 20 12 6 21 6 3" />
              </svg>
            )}
            {!checking && markedUrls.size > 0 && <span className="check-count">{markedUrls.size}</span>}
          </button>
          {(markedUrls.size > 0 || checkResults.size > 0) && (
            <button
              id="check-clear"
              title="Clear marks and results"
              disabled={checking}
              onClick={handleClearCheck}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
          <button
            id="settings-toggle"
            title="Settings"
            className={settingsOpen ? 'active' : ''}
            onClick={handleSettingsToggle}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </header>
      <main>
        {settingsOpen ? (
          <SettingsView
            onReloadChannels={loadChannels}
            stripSuperscript={stripSuperscript}
            setStripSuperscript={setStripSuperscript}
          />
        ) : (
          <MainView
            allChannels={allChannels}
            favouriteUrls={favouriteUrls}
            favouriteCategories={favouriteCategories}
            historyUrls={historyUrls}
            viewMode={viewMode}
            searchQuery={searchQuery}
            searchMode={searchMode}
            stripSuperscript={stripSuperscript}
            drillCategory={drillCategory}
            setDrillCategory={handleDrillCategory}
            markedUrls={markedUrls}
            checkResults={checkResults}
            onToggleMarked={handleToggleMarked}
            onVisibleChannels={setVisibleUrls}
            onToggleFavourite={handleToggleFavourite}
            onToggleFavouriteCategory={handleToggleFavouriteCategory}
            onPlayChannel={handlePlayChannel}
            onDebugText={setDebugText}
          />
        )}
      </main>
      {nowPlayingToast && (
        <div className="now-playing-toast" role="status" aria-live="polite">
          <span>Now playing</span>
          <strong>{nowPlayingToast}</strong>
        </div>
      )}
      {playbackError && (
        <div className="now-playing-toast playback-error-toast" role="alert">
          <p>{playbackError}</p>
          <button onClick={() => setPlaybackError(null)}>Dismiss</button>
        </div>
      )}
    </>
  );
}
