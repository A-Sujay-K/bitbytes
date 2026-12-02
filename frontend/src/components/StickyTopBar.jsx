import React from 'react';
import { TELEGRAM_URL } from '../constants.js';

export default function StickyTopBar({
  onLogoClick,
  currentTheme = 'light',
  onToggleTheme,
  currentUser = null,
  onOpenAuth,
}) {
  return (
    <header className="mobile-sticky-topbar">
      <div className="topbar-inner">
        <button
          type="button"
          className="topbar-logo-btn"
          onClick={onLogoClick}
          aria-label="BitBytes Home"
        >
          <img
            src={`${import.meta.env.BASE_URL}bitbytes-logo.jpg`}
            alt=""
            className="logo-glyph brand-logo-img"
            width="24"
            height="24"
          />
          <span className="logo-text">bitbytes</span>
        </button>

        <div className="topbar-actions">
          <button
            type="button"
            className="topbar-theme-btn"
            onClick={onToggleTheme}
            aria-label="Toggle dark/light theme"
          >
            <i className={currentTheme === 'light' ? 'fa-regular fa-moon' : 'fa-regular fa-sun'} aria-hidden="true"></i>
          </button>

          {!currentUser && onOpenAuth && (
            <button
              type="button"
              className="topbar-follow-btn"
              onClick={onOpenAuth}
            >
              Sign in to sync
            </button>
          )}

          <a
            href={TELEGRAM_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="topbar-follow-btn"
          >
            Follow
          </a>
        </div>
      </div>
    </header>
  );
}
