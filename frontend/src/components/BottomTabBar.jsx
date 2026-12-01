import React from 'react';

export default function BottomTabBar({
  activeTab = 'feed',
  onTabChange,
  savedCount = 0,
}) {
  const tabs = [
    {
      id: 'feed',
      label: 'Home',
      icon: <i className="fa-regular fa-house" aria-hidden="true"></i>,
    },
    {
      id: 'explore',
      label: 'Explore',
      icon: <i className="fa-solid fa-magnifying-glass" aria-hidden="true"></i>,
    },
    {
      id: 'saved',
      label: 'Saved',
      badge: savedCount > 0 ? savedCount : null,
      icon: <i className="fa-regular fa-bookmark" aria-hidden="true"></i>,
    },
    {
      id: 'profile',
      label: 'Profile',
      icon: <i className="fa-solid fa-chart-column" aria-hidden="true"></i>,
    },
  ];

  return (
    <nav className="bottom-tab-bar" aria-label="Main Navigation">
      <div className="bottom-tab-bar-inner">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              className={`bottom-tab-btn ${isActive ? 'is-active' : ''}`}
              onClick={() => onTabChange(tab.id)}
              aria-label={tab.label}
              aria-current={isActive ? 'page' : undefined}
            >
              <div className="tab-icon-wrap">
                {tab.icon}
                {tab.badge && <span className="tab-badge-pill">{tab.badge}</span>}
              </div>
              <span className="tab-label-text">{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
