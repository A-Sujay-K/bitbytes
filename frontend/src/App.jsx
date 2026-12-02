import { useState, useEffect, useRef } from 'react';
import Navigation from './components/Navigation.jsx';
import LandingPage from './pages/LandingPage.jsx';
import Dashboard from './pages/Dashboard.jsx';
import OperatorLogin from './components/OperatorLogin.jsx';
import ReaderAuthModal from './components/ReaderAuthModal.jsx';
import { isOperatorAuthenticated, clearOperatorAuth } from './services/api.js';
import { getMe, logout as readerLogout, deleteAccount as readerDeleteAccount } from './services/readerAuth.js';
import {
  clearReaderAccountData,
  getStorageOwner,
} from './utils/storage.js';
import {
  initialSyncOnLogin,
  setActiveSyncUser,
  hasPendingSyncEvents,
  flushBeforeLogout,
  getSyncEpoch,
} from './utils/progressSync.js';

export default function App() {
  const [currentView, setCurrentView] = useState('landing');
  const [currentUser, setCurrentUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [showReaderAuth, setShowReaderAuth] = useState(false);
  const searchInputRef = useRef(null);

  // Check reader session on initial page load (guests can read immediately)
  useEffect(() => {
    let mounted = true;
    const epochAtStart = getSyncEpoch();
    getMe()
      .then(async (res) => {
        if (!mounted || epochAtStart !== getSyncEpoch()) return;
        if (res && res.user) {
          setCurrentUser(res.user);
          setShowReaderAuth(false);
          await initialSyncOnLogin(res.user.id);
        }
      })
      .catch(() => {
        // Guest mode or temporary API error: never force-open modal and never wipe local data
        if (mounted && epochAtStart === getSyncEpoch()) {
          setActiveSyncUser(null);
          setCurrentUser(null);
        }
      })
      .finally(() => {
        if (mounted) setAuthChecked(true);
      });
    return () => { mounted = false; };
  }, []);

  // Focus search input on '/' shortcut (ignoring modifier keys, inputs, textareas, selects, and contenteditable)
  useEffect(() => {
    function handleKeyDown(e) {
      if (
        e.key === '/' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const el = document.activeElement;
        const tag = el?.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          el?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        if (currentView !== 'landing') {
          setCurrentView('landing');
        }
        if (window.location.hash.startsWith('#p/')) {
          window.location.hash = '';
        }
        setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 50);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentView]);

  // Check URL hash on load and changes
  useEffect(() => {
    function syncHash() {
      const isOperatorHash = window.location.hash === '#operator';
      const isAuthed = isOperatorAuthenticated();

      if (isOperatorHash) {
        if (isAuthed) {
          setCurrentView('operator_console');
        } else {
          setCurrentView('operator_login');
        }
      } else if (!window.location.hash.startsWith('#p/')) {
        // If not operator and not post detail, stay on landing
        if (currentView === 'operator_console' || currentView === 'operator_login') {
          // If explicitly on operator view, keep it unless hash cleared
          if (window.location.hash === '') {
            setCurrentView('landing');
          }
        }
      }
    }

    function handleAuthExpired() {
      if (window.location.hash === '#operator') {
        setCurrentView('operator_login');
      }
    }

    syncHash();
    window.addEventListener('hashchange', syncHash);
    window.addEventListener('bitbytes:auth-expired', handleAuthExpired);
    return () => {
      window.removeEventListener('hashchange', syncHash);
      window.removeEventListener('bitbytes:auth-expired', handleAuthExpired);
    };
  }, [currentView]);

  function handleGoToOperator() {
    const isAuthed = isOperatorAuthenticated();
    window.location.hash = '#operator';
    if (isAuthed) {
      setCurrentView('operator_console');
    } else {
      setCurrentView('operator_login');
    }
  }

  function handleLogout() {
    clearOperatorAuth();
    window.location.hash = '';
    setCurrentView('landing');
  }

  async function handleReaderLogout() {
    if (hasPendingSyncEvents()) {
      const synced = await flushBeforeLogout();
      if (!synced) {
        const proceed = window.confirm(
          'You have unsynced reading changes that could not be uploaded. If you log out now, those changes will be lost. Log out anyway?'
        );
        if (!proceed) return;
      }
    }

    try {
      await readerLogout();
    } catch {}

    setActiveSyncUser(null);
    clearReaderAccountData();
    setCurrentUser(null);
    setShowReaderAuth(false);
    window.dispatchEvent(new CustomEvent('bitbytes:progress-synced'));
  }

  async function handleReaderDeleteAccount() {
    // Let errors propagate so ProfileView displays the error and keeps the user signed in
    await readerDeleteAccount();
    setActiveSyncUser(null);
    clearReaderAccountData();
    setCurrentUser(null);
    setShowReaderAuth(false);
    window.dispatchEvent(new CustomEvent('bitbytes:progress-synced'));
  }

  function handleFocusSearch() {
    if (currentView !== 'landing') {
      setCurrentView('landing');
    }
    if (window.location.hash.startsWith('#p/')) {
      window.location.hash = '';
    }
    setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
  }

  return (
    <div className="app-root">
      {/* Navigation Header only for operator view */}
      {currentView !== 'landing' && <Navigation onFocusSearch={handleFocusSearch} />}

      {/* Public Landing View */}
      {currentView === 'landing' && (
        <>
          <LandingPage
            searchInputRef={searchInputRef}
            onGoToOperator={handleGoToOperator}
            currentUser={currentUser}
            onOpenAuth={() => setShowReaderAuth(true)}
            onLogout={handleReaderLogout}
            onDeleteAccount={handleReaderDeleteAccount}
          />
          {showReaderAuth && (
            <ReaderAuthModal
              onAuthSuccess={(user) => {
                setCurrentUser(user);
                setShowReaderAuth(false);
              }}
              onClose={() => setShowReaderAuth(false)}
            />
          )}
        </>
      )}

      {/* Operator Gateway */}
      {currentView === 'operator_login' && (
        <main className="page-container">
          <OperatorLogin
            onLoginSuccess={() => {
              sessionStorage.setItem('bitbytes_operator_auth', 'true');
              window.location.hash = '#operator';
              setCurrentView('operator_console');
            }}
            onCancel={() => {
              window.location.hash = '';
              setCurrentView('landing');
            }}
          />
        </main>
      )}

      {/* Operator Dashboard Console */}
      {currentView === 'operator_console' && (
        <main className="page">
          <div className="console-banner">
            <div>
              <span className="console-badge">AUTHENTICATED OPERATOR PORTAL</span>
              <h1 className="console-title">Operator Console & Telemetry</h1>
              <p className="console-sub">Direct control over the broadcast pipeline and audit logs.</p>
            </div>
            <div className="console-banner-actions">
              <button
                type="button"
                className="btn-back-landing"
                onClick={() => {
                  window.location.hash = '';
                  setCurrentView('landing');
                }}
              >
                View Public Page
              </button>
              <button
                type="button"
                className="btn-logout-operator"
                onClick={handleLogout}
              >
                Lock Session
              </button>
            </div>
          </div>
          <Dashboard />
        </main>
      )}
    </div>
  );
}
