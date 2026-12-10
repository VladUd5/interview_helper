export const styleCss = `@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-cyrillic-wght-normal.woff2') format('woff2');
  unicode-range: U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116;
}
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-latin-wght-normal.woff2') format('woff2');
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
}

:root {
  color-scheme: dark;
  --bg: #080c14;
  --bg-elevated: #0f1624;
  --surface: #131c2e;
  --surface-hover: #18233a;
  --obsidian: #070a11;
  --border: rgba(148, 163, 184, 0.16);
  --border-strong: rgba(148, 163, 184, 0.3);
  --text: #f1f5f9;
  --text-soft: #94a3b8;
  --text-muted: #64748b;
  --accent: #38bdf8;
  --accent-strong: #0ea5e9;
  --accent-indigo: #818cf8;
  --accent-glow: rgba(56, 189, 248, 0.18);
  --green: #22c55e;
  --green-bg: rgba(34, 197, 94, 0.14);
  --green-border: rgba(34, 197, 94, 0.36);
  --yellow: #eab308;
  --yellow-bg: rgba(234, 179, 8, 0.14);
  --yellow-border: rgba(234, 179, 8, 0.36);
  --red: #ef4444;
  --red-bg: rgba(239, 68, 68, 0.14);
  --red-border: rgba(239, 68, 68, 0.38);
  --radius-sm: 8px;
  --radius-md: 14px;
  --radius-lg: 20px;
  --mono: ui-monospace, 'Cascadia Mono', 'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }

body {
  margin: 0;
  min-height: 100vh;
  font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  color: var(--text);
  background:
    radial-gradient(60rem 36rem at 15% -10%, rgba(56, 189, 248, 0.12), transparent 60%),
    radial-gradient(50rem 32rem at 88% 8%, rgba(129, 140, 248, 0.12), transparent 58%),
    var(--bg);
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}

a { color: inherit; text-decoration: none; }

.container {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 1.25rem;
}

/* Header */
.site-header {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(8, 12, 20, 0.84);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}

.header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-height: 4.25rem;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 0.7rem;
  font-weight: 700;
  font-size: 1.08rem;
  letter-spacing: -0.02em;
}

.nav-avatar,
.hero-avatar,
.footer-avatar {
  image-rendering: pixelated;
  image-rendering: crisp-edges;
  display: block;
}

.nav-avatar {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--obsidian);
  object-fit: cover;
}

.brand-name {
  color: var(--text);
}

.site-nav {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.nav-link {
  padding: 0.45rem 0.85rem;
  border-radius: var(--radius-sm);
  color: var(--text-soft);
  font-size: 0.94rem;
  font-weight: 500;
  transition: color 0.15s ease, background 0.15s ease;
}

.nav-link:hover,
.nav-link:focus-visible {
  color: var(--text);
  background: rgba(148, 163, 184, 0.1);
}

.header-actions {
  display: flex;
  align-items: center;
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  border-radius: 10px;
  font-family: inherit;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.btn-sm {
  padding: 0.5rem 0.95rem;
  font-size: 0.88rem;
}

.btn-lg {
  padding: 0.8rem 1.4rem;
  font-size: 0.98rem;
}

.btn-block {
  width: 100%;
  padding: 0.78rem 1.15rem;
  font-size: 0.95rem;
}

.btn-primary {
  background: linear-gradient(135deg, var(--accent), var(--accent-indigo));
  color: #06101d;
  box-shadow: 0 8px 24px -8px rgba(56, 189, 248, 0.55);
}

.btn-primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 12px 28px -8px rgba(56, 189, 248, 0.7);
}

.btn-secondary {
  background: rgba(148, 163, 184, 0.08);
  color: var(--text);
  border-color: var(--border-strong);
}

.btn-secondary:hover {
  background: rgba(148, 163, 184, 0.15);
  border-color: rgba(148, 163, 184, 0.45);
}

.btn:disabled {
  opacity: 0.6;
  cursor: default;
  transform: none;
}

/* Hero */
.hero {
  padding: 4.5rem 0 4rem;
}

.hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 3rem;
  align-items: center;
}

.hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.35rem 0.85rem;
  border-radius: 999px;
  border: 1px solid rgba(56, 189, 248, 0.3);
  background: rgba(56, 189, 248, 0.09);
  color: #bae6fd;
  font-size: 0.84rem;
  font-weight: 500;
  margin-bottom: 1.25rem;
}

.kicker-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 10px var(--accent);
}

.hero h1 {
  margin: 0 0 1.15rem;
  font-size: clamp(2.1rem, 4.2vw, 3.25rem);
  line-height: 1.12;
  letter-spacing: -0.03em;
  color: #f8fafc;
}

.hero-lead {
  margin: 0 0 1.8rem;
  font-size: 1.08rem;
  color: var(--text-soft);
  max-width: 36rem;
}

.hero-cta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.85rem;
  margin-bottom: 2.2rem;
}

.hero-highlights {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1rem;
  margin: 0;
  padding-top: 1.4rem;
  border-top: 1px solid var(--border);
}

.hero-highlights dt {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  margin-bottom: 0.25rem;
}

.hero-highlights dd {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 600;
  color: var(--text);
}

/* Obsidian Mascot Frame */
.obsidian-frame {
  background: linear-gradient(180deg, #0c1220 0%, var(--obsidian) 100%);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: var(--radius-lg);
  padding: 1rem;
  box-shadow:
    0 24px 60px -20px rgba(0, 0, 0, 0.85),
    0 0 0 1px rgba(56, 189, 248, 0.08) inset;
}

.frame-bar {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.25rem 0.35rem 0.85rem;
  border-bottom: 1px solid var(--border);
  margin-bottom: 1rem;
}

.frame-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: rgba(148, 163, 184, 0.28);
}

.frame-title {
  margin-left: 0.4rem;
  font-family: var(--mono);
  font-size: 0.78rem;
  color: var(--text-muted);
}

.frame-badge {
  margin-left: auto;
  font-family: var(--mono);
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #86efac;
  background: rgba(34, 197, 94, 0.14);
  border: 1px solid rgba(34, 197, 94, 0.35);
  border-radius: 6px;
  padding: 0.15rem 0.48rem;
}

.mascot-stage {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 1.35rem;
  border-radius: 12px;
  background:
    radial-gradient(circle at 50% 45%, rgba(56, 189, 248, 0.16), transparent 64%),
    linear-gradient(rgba(148, 163, 184, 0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(148, 163, 184, 0.05) 1px, transparent 1px),
    #060910;
  background-size: 100% 100%, 16px 16px, 16px 16px, 100% 100%;
  border: 1px solid rgba(148, 163, 184, 0.14);
}

.hero-avatar {
  width: 224px;
  height: 224px;
  border-radius: 10px;
  object-fit: cover;
  border: 2px solid rgba(226, 232, 240, 0.18);
  box-shadow: 0 16px 36px -12px rgba(0, 0, 0, 0.9);
  animation: ghost-float 3.6s ease-in-out infinite;
  will-change: transform;
}

@keyframes ghost-float {
  0%, 100% { transform: translateY(0px); }
  50% { transform: translateY(-9px); }
}

.cookie-banner {
  position: fixed;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 60;
  display: flex;
  justify-content: center;
  pointer-events: none;
}
.cookie-banner[hidden] { display: none; }
.cookie-banner-inner {
  pointer-events: auto;
  max-width: 720px;
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 18px;
  padding: 14px 18px;
  border-radius: 14px;
  background: rgba(15, 21, 33, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}
.cookie-banner-text {
  margin: 0;
  flex: 1 1 320px;
  font-size: 13px;
  line-height: 1.45;
  color: rgba(232, 238, 248, 0.88);
}

@media (prefers-reduced-motion: reduce) {
  .hero-avatar,
  .download-popup {
    animation: none !important;
  }
}

.download-popup {
  position: fixed;
  top: 78px;
  right: 20px;
  z-index: 60;
  width: min(332px, calc(100vw - 28px));
  padding: 1rem 1.05rem;
  border-radius: 16px;
  background: #ffffff;
  color: #0f172a;
  border: 2px solid #2563eb;
  box-shadow: 0 22px 48px -12px rgba(15, 23, 42, 0.65), 0 0 0 4px rgba(37, 99, 235, 0.18);
  animation: popup-in 0.35s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.download-popup[hidden] {
  display: none;
}

@keyframes popup-in {
  from { opacity: 0; transform: translateY(-10px) scale(0.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.download-popup-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.45rem;
}

.download-popup-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.75rem;
  font-weight: 700;
}

.download-popup-close {
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 8px;
  background: #f1f5f9;
  color: #334155;
  font-size: 1.1rem;
  line-height: 1;
  cursor: pointer;
}

.download-popup-close:hover {
  background: #e2e8f0;
  color: #0f172a;
}

.download-popup-title {
  margin: 0 0 0.25rem;
  font-size: 1rem;
  font-weight: 700;
  color: #0f172a;
}

.download-popup-text {
  margin: 0 0 0.8rem;
  font-size: 0.85rem;
  line-height: 1.45;
  color: #475569;
}

.download-popup-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.download-popup-more {
  font-size: 0.84rem;
  font-weight: 600;
  color: #1d4ed8;
  text-decoration: none;
}

.download-popup-more:hover {
  text-decoration: underline;
}

.download-section {
  background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 52%, #0284c7 100%);
  border-top: 1px solid rgba(255, 255, 255, 0.18);
  border-bottom: 1px solid rgba(255, 255, 255, 0.18);
}

.download-card {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 1.75rem;
  align-items: center;
  padding: 2rem 2.2rem;
  border-radius: 20px;
  background: #ffffff;
  color: #0f172a;
  box-shadow: 0 28px 60px -20px rgba(15, 23, 42, 0.55);
}

.download-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.25rem 0.75rem;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.78rem;
  font-weight: 700;
  margin-bottom: 0.85rem;
}

.download-card h2 {
  margin: 0 0 0.65rem;
  color: #0f172a;
  font-size: clamp(1.45rem, 2.5vw, 1.95rem);
}

.download-sub {
  margin: 0 0 1.25rem;
  color: #334155;
  line-height: 1.6;
}

.download-actions {
  display: flex;
  align-items: center;
  gap: 1rem;
  flex-wrap: wrap;
}

.btn-download-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #1d4ed8;
  color: #ffffff;
  border: 1px solid #1e40af;
  font-weight: 600;
}

.btn-download-primary:hover {
  background: #1e40af;
  color: #ffffff;
}

.download-meta {
  font-size: 0.84rem;
  font-weight: 600;
  color: #475569;
}

.download-card-side {
  padding: 1.25rem 1.35rem;
  border-radius: 14px;
  background: #f1f5f9;
  border: 1px solid #cbd5e1;
}

.download-install-label {
  margin: 0 0 0.5rem;
  font-size: 0.84rem;
  font-weight: 700;
  color: #1e293b;
}

.download-cmd {
  margin: 0 0 0.75rem;
  padding: 0.75rem 0.9rem;
  border-radius: 10px;
  background: #0f172a;
  color: #e2e8f0;
  font-size: 0.82rem;
  overflow-x: auto;
}

.download-platforms {
  margin: 0;
  font-size: 0.82rem;
  line-height: 1.5;
  color: #475569;
}

@media (max-width: 820px) {
  .download-card {
    grid-template-columns: 1fr;
    padding: 1.45rem;
  }
}

/* Undertale-inspired pixel speech bubble */
.pixel-bubble {
  margin-top: 1rem;
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.9rem 1rem;
  background: #05070c;
  border: 2px solid #e2e8f0;
  box-shadow: 0 0 0 2px #05070c, 0 0 0 4px rgba(148, 163, 184, 0.3);
  border-radius: 2px;
  font-family: var(--mono);
  font-size: 0.88rem;
  line-height: 1.5;
  color: #f8fafc;
}

.pixel-star {
  color: var(--accent);
  font-weight: 700;
  flex-shrink: 0;
}

.pixel-text {
  margin: 0;
}

.pixel-cursor {
  display: inline-block;
  width: 8px;
  height: 1em;
  margin-left: 4px;
  vertical-align: -2px;
  background: #f8fafc;
  animation: blink 1.1s steps(2, start) infinite;
}

@keyframes blink {
  to { visibility: hidden; }
}

/* Sections */
.section {
  padding: 4.25rem 0;
}

.section-alt {
  background: rgba(15, 22, 36, 0.65);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}

.section-head {
  max-width: 40rem;
  margin-bottom: 2.4rem;
}

.section-eyebrow {
  margin: 0 0 0.45rem;
  font-size: 0.82rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--accent);
}

.section-head h2,
.status-header h2 {
  margin: 0 0 0.65rem;
  font-size: clamp(1.6rem, 3vw, 2.2rem);
  line-height: 1.2;
  letter-spacing: -0.025em;
}

.section-sub {
  margin: 0;
  color: var(--text-soft);
  font-size: 1rem;
}

/* Features */
.features-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 1.15rem;
}

.feature-card {
  grid-column: span 2;
  padding: 1.45rem 1.5rem;
  border-radius: var(--radius-md);
  background: var(--surface);
  border: 1px solid var(--border);
  transition: border-color 0.18s ease, background 0.18s ease, transform 0.18s ease;
}

.feature-card-wide {
  grid-column: span 3;
}

.feature-card:nth-child(2) {
  grid-column: span 3;
}

.feature-card:hover {
  border-color: rgba(56, 189, 248, 0.38);
  background: var(--surface-hover);
  transform: translateY(-2px);
}

.feature-tag {
  display: inline-block;
  margin-bottom: 0.85rem;
  padding: 0.2rem 0.6rem;
  border-radius: 6px;
  font-family: var(--mono);
  font-size: 0.74rem;
  font-weight: 600;
  color: #bae6fd;
  background: rgba(56, 189, 248, 0.1);
  border: 1px solid rgba(56, 189, 248, 0.24);
}

.feature-card h3 {
  margin: 0 0 0.55rem;
  font-size: 1.12rem;
  letter-spacing: -0.015em;
}

.feature-card p {
  margin: 0;
  font-size: 0.94rem;
  color: var(--text-soft);
}

/* Pricing */
.pricing-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1.25rem;
  align-items: stretch;
}

.price-card {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 1.75rem 1.6rem;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px solid var(--border);
}

.price-card-featured {
  background: linear-gradient(180deg, rgba(56, 189, 248, 0.1) 0%, var(--surface) 42%);
  border-color: rgba(56, 189, 248, 0.45);
  box-shadow: 0 20px 50px -24px rgba(56, 189, 248, 0.4);
}

.price-badge {
  position: absolute;
  top: -0.75rem;
  right: 1.4rem;
  padding: 0.2rem 0.75rem;
  border-radius: 999px;
  background: linear-gradient(135deg, var(--accent), var(--accent-indigo));
  color: #06101d;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.price-head h3 {
  margin: 0 0 0.35rem;
  font-size: 1.28rem;
}

.price-desc {
  margin: 0 0 1.25rem;
  color: var(--text-soft);
  font-size: 0.92rem;
  min-height: 2.9rem;
}

.price-value {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  padding-bottom: 1.25rem;
  margin-bottom: 1.25rem;
  border-bottom: 1px solid var(--border);
}

.price-amount {
  font-size: 2rem;
  font-weight: 800;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
}

.price-period {
  color: var(--text-muted);
  font-size: 0.9rem;
}

.price-list {
  list-style: none;
  margin: 0 0 1.65rem;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  flex: 1;
}

.price-list li {
  position: relative;
  padding-left: 1.35rem;
  font-size: 0.93rem;
  color: #cbd5e1;
}

.price-list li::before {
  content: '✓';
  position: absolute;
  left: 0;
  color: var(--accent);
  font-weight: 700;
}

/* Status */
.status-panel {
  padding: 1.85rem 2rem;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px solid var(--border);
}

.status-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1.15rem;
}

.status-meta {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.location-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.42rem 0.85rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.1);
  border: 1px solid var(--border-strong);
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--text);
}

.status-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  padding-bottom: 1.15rem;
  margin-bottom: 1.15rem;
  border-bottom: 1px solid var(--border);
  font-size: 0.84rem;
  color: var(--text-soft);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}

.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}

.dot-green { background: var(--green); box-shadow: 0 0 8px rgba(34, 197, 94, 0.6); }
.dot-yellow { background: var(--yellow); box-shadow: 0 0 8px rgba(234, 179, 8, 0.6); }
.dot-red { background: var(--red); box-shadow: 0 0 8px rgba(239, 68, 68, 0.6); }

.status-message {
  margin: 0;
  color: var(--text-soft);
  font-size: 0.94rem;
}

.status-message[hidden] {
  display: none;
}

.status-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.65rem;
}

.status-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-top: 0.55rem;
  padding: 0.35rem 0.2rem 0.15rem;
  font-size: 0.82rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-muted);
}

.status-group-head:first-child {
  margin-top: 0;
}

.status-group-server {
  font-size: 0.78rem;
  font-weight: 600;
  text-transform: none;
  letter-spacing: 0;
  color: var(--text);
  padding: 0.16rem 0.6rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: rgba(15, 23, 42, 0.72);
}

.status-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 1rem;
  padding: 0.9rem 1.1rem;
  border-radius: var(--radius-md);
  background: rgba(8, 12, 20, 0.55);
  border: 1px solid var(--border);
}

.status-model-main {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  min-width: 0;
}

.status-model-name {
  font-weight: 600;
  font-size: 0.98rem;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-kind {
  flex-shrink: 0;
  padding: 0.14rem 0.5rem;
  border-radius: 6px;
  font-size: 0.74rem;
  font-weight: 600;
  color: var(--text-soft);
  background: rgba(148, 163, 184, 0.12);
  border: 1px solid var(--border);
}

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.28rem 0.72rem;
  border-radius: 999px;
  font-size: 0.84rem;
  font-weight: 600;
  white-space: nowrap;
}

.status-badge-green {
  color: #bbf7d0;
  background: var(--green-bg);
  border: 1px solid var(--green-border);
}

.status-badge-yellow {
  color: #fef08a;
  background: var(--yellow-bg);
  border: 1px solid var(--yellow-border);
}

.status-badge-red {
  color: #fecaca;
  background: var(--red-bg);
  border: 1px solid var(--red-border);
}

.status-latency {
  font-family: var(--mono);
  font-size: 0.9rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-soft);
  min-width: 4.8rem;
  text-align: right;
}

/* Footer */
.site-footer {
  border-top: 1px solid var(--border);
  padding: 1.8rem 0;
  color: var(--text-muted);
  font-size: 0.88rem;
}

.footer-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.footer-brand {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  font-weight: 600;
  color: var(--text-soft);
}

.footer-avatar {
  width: 24px;
  height: 24px;
  border-radius: 5px;
  border: 1px solid var(--border);
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 1.15rem;
}

.footer-links a:hover {
  color: var(--text);
}

@media (max-width: 960px) {
  .hero-grid {
    grid-template-columns: 1fr;
    gap: 2.25rem;
  }
  .features-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .feature-card,
  .feature-card-wide,
  .feature-card:nth-child(2) {
    grid-column: span 1;
  }
  .pricing-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 680px) {
  .site-nav {
    display: none;
  }
  .hero {
    padding: 3rem 0 2.75rem;
  }
  .hero-highlights {
    grid-template-columns: 1fr;
    gap: 0.75rem;
  }
  .features-grid {
    grid-template-columns: 1fr;
  }
  .status-panel {
    padding: 1.35rem 1.15rem;
  }
  .status-row {
    grid-template-columns: 1fr auto;
    gap: 0.6rem;
  }
  .status-badge {
    grid-column: 1 / 2;
    justify-self: start;
  }
  .status-latency {
    grid-column: 2 / 3;
    grid-row: 1 / 3;
  }
}

.cookie-banner {
  position: fixed;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 60;
  display: flex;
  justify-content: center;
  pointer-events: none;
}
.cookie-banner[hidden] { display: none; }
.cookie-banner-inner {
  pointer-events: auto;
  max-width: 720px;
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 18px;
  padding: 14px 18px;
  border-radius: 14px;
  background: rgba(15, 21, 33, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}
.cookie-banner-text {
  margin: 0;
  flex: 1 1 320px;
  font-size: 13px;
  line-height: 1.45;
  color: rgba(232, 238, 248, 0.88);
}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
`;
