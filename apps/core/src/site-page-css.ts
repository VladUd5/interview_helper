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

@font-face {
  font-family: 'JetBrains Mono'; font-weight: 100 800; font-style: normal; font-display: swap;
  src: url('/assets/fonts/jetbrains-mono-cyrillic-wght-normal.woff2') format('woff2');
  unicode-range: U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116;
}
@font-face {
  font-family: 'JetBrains Mono'; font-weight: 100 800; font-style: normal; font-display: swap;
  src: url('/assets/fonts/jetbrains-mono-latin-wght-normal.woff2') format('woff2');
  unicode-range: U+0000-00FF,U+0131,U+0152-0153,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+FEFF,U+FFFD;
}
:root {
  color-scheme: dark;
  --bg: #090c14; --surface: #101424; --inset: #080b14;
  --stroke: #293052; --line: #1c2236; --text: #e1e5f2; --soft: #b9c4d6;
  --sky: #74d6ff; --blue: #38bdf8; --indigo: #818cf8;
  --mono: "JetBrains Mono", "DejaVu Sans Mono", monospace;
  --accent-fill: linear-gradient(104deg,#39bdf8,#818cf8);
  --gutter: clamp(20px,2.2vw,36px);
  font: 16px/1.55 Inter,system-ui,sans-serif;
  background: var(--bg); color: var(--text); scroll-behavior: smooth;
  -webkit-font-smoothing: antialiased;
}
* { box-sizing: border-box; }
body,h1,h2,h3,p,ul,pre { margin: 0; }
[hidden] { display: none !important; }
a { color: inherit; text-decoration: none; }
a:not(.btn):hover { color: var(--sky); }
button { background: none; border: 0; cursor: pointer; font: inherit; padding: 0; color: inherit; }
button:disabled { cursor: wait; opacity: .6; }
a,button,summary { -webkit-tap-highlight-color: transparent; }
:focus-visible { outline: 3px solid var(--sky); outline-offset: 4px; }
.skip { position: fixed; top: -100px; z-index: 10; background: var(--inset); padding: 10px 16px; }
.skip:focus { top: 0; }
img,svg { display: block; }
img { max-width: 100%; height: auto; }
svg { width: 1.16em; height: 1.16em; flex: none; }
::selection { background: #466bb1; color: white; }
.wide { width: min(1280px,100% - var(--gutter) * 2); margin-inline: auto; }
.site-header,.site-footer { background: #090c15; }
.site-header { position: relative; z-index: 4; border-bottom: 1px solid var(--line); }
.header-inner,.footer-row,.brand,nav,.actions,.btn,.tool,.pill,.chip,.demo-head,.demo-controls,.call-tools,.example-pager,.detail,.file-list,.bits,.tag,.plan li,.speaking,.measure-note,dialog header,.terminal header,.telemetry header,#cookie-banner {
  display: flex; align-items: center;
}
.header-inner { height: 68px; justify-content: space-between; gap: 24px; }
.brand { width: max-content; font-size: 20px; line-height: 1; font-weight: 720; letter-spacing: -.05em; gap: 8px; }
.brand img { image-rendering: pixelated; border-radius: 9px; background: var(--inset); }
nav,.btn,.chip,.pill,.demo,.kicker,.tag,.feature-screen,.detail,.file-list,.bits,pre,code,.download details,.status-row,.measure-note,#status-message,#status-location,.end { font-family: var(--mono); }
nav { gap: clamp(18px,2.2vw,36px); font-size: 12px; color: #cbd4e2; }
nav a { white-space: nowrap; transition: color .15s; }
nav a[aria-current],.accent { color: var(--sky); }
.btn,.chip,.tool,.end { justify-content: center; font-weight: 560; transition: background-color .18s,filter .18s,transform .18s,border-color .18s; }
.btn { display: inline-flex; font-size: 13px; line-height: 1.35; min-height: 46px; padding: 12px 24px; gap: 10px; border: 1px solid transparent; border-radius: 8px; text-align: center; }
.btn.primary { background: var(--accent-fill); color: #041225; font-weight: 680; }
.btn.small { padding: 7px 16px; font-size: 12px; min-height: 34px; }
.btn.secondary { background: #12172a; border-color: #30395d; }
.btn.secondary svg { color: var(--sky); }
.btn:not(.locked):hover,.end:hover { filter: brightness(1.13); transform: translateY(-2px); }
.btn.secondary:hover { border-color: #6571b8; }
.btn:active,.tool:active { transform: translateY(1px); }
.tool { width: 36px; height: 36px; font-size: 15px; border-radius: 10px; background: #1c233b; color: #d3dff0; }
.tool:hover,.chip:hover { background-color: #303a5a; }
.menu { display: none; }
.hero { isolation: isolate; padding: clamp(64px,6.1vw,94px) var(--gutter) 34px;
  background: radial-gradient(ellipse 67% 59% at 50% 56%,#22305b 0%,#0f2130 41%,transparent 83%); }
.intro { margin: 0 auto; text-align: center; max-width: 960px; }
.pill,.tag { display: inline-flex; border-radius: 999px; font-size: 11px; line-height: 16px; letter-spacing: .035em; }
.pill { padding: 5px 13px; gap: 8px; background: #151a2e; border: 1px solid #323a63; color: var(--sky); }
.intro .pill { background: #101427; color: #c6d1e0; }
.dot,.lights i,.status-row i { display: inline-block; flex: none; border-radius: 50%; width: 7px; height: 7px; background: var(--blue); }
.intro .dot { box-shadow: 0 0 10px #22aef3; }
h1,h2,h3 { text-wrap: balance; font-weight: 650; }
h1 { font-size: clamp(40px,4.25vw,64px); line-height: 1.1; font-weight: 720; letter-spacing: -.048em; }
.intro h1 { margin: 23px auto 17px; }
.intro p { margin-inline: auto; color: #c3cdde; font-size: clamp(16px,1.35vw,19px); line-height: 1.55; max-width: 665px; text-wrap: pretty; }
.actions { justify-content: center; gap: 16px; margin-top: 27px; }
.actions .btn { min-height: 49px; padding-inline: 28px; font-size: 14px; }
.demo {
  --pad: clamp(16px,1.9vw,30px);
  position: relative; width: min(100%,1152px); margin: 42px auto 0;
  border-radius: 10px; border: 1px solid #2e3962; padding: 0 var(--pad) 22px;
  background: radial-gradient(ellipse 66% 85% at 50% 30%,#18243f,#101527 83%);
  box-shadow: 0 27px 75px #0002,0 0 64px #436ab21c,inset 0 1px 0 #6f80b419;
}
.mascot { position: absolute; width: clamp(130px,14.4vw,189px); bottom: calc(100% - 15px); right: 3.5%; transform: rotate(5deg); pointer-events: none; }
.mascot-ghost { width: 100%; height: auto; image-rendering: pixelated; filter: drop-shadow(0 10px 22px #309cf938); animation: mascot-float 4.8s ease-in-out infinite; }
.mascot-bubble { position: absolute; top: -15%; right: -20%; width: 48%; height: auto; image-rendering: pixelated; filter: drop-shadow(0 6px 14px #38bdf842); animation: mascot-bubble-float 4.8s ease-in-out -0.9s infinite; }
.mascot-dot { animation: mascot-dot-wave 1.35s ease-in-out infinite; }
.mascot-dot:nth-of-type(2) { animation-delay: .22s; }
.mascot-dot:nth-of-type(3) { animation-delay: .44s; }
@keyframes mascot-float { 0%,100% { transform: translateY(0) rotate(-1.5deg); } 50% { transform: translateY(-7px) rotate(2.5deg); } }
@keyframes mascot-bubble-float { 0%,100% { transform: translateY(0) scale(1); } 50% { transform: translateY(-5px) scale(1.03); } }
@keyframes mascot-dot-wave { 0%,60%,100% { transform: translateY(0); opacity: .45; } 30% { transform: translateY(-1.4px); opacity: 1; } }
.demo-head { gap: 12px; min-height: 62px; border-bottom: 1px solid var(--stroke); color: #c4cfe2; font-size: 12px; line-height: 1.4; flex-wrap: wrap; padding-block: 10px; }
.lights { display: flex; gap: 8px; }
.lights i { width: 10px; height: 10px; }
.lights i:first-child { background: #ffada6; }
.lights i:nth-child(2) { background: #ffc780; }
.demo-head-meta { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; }
.demo-head .pill { padding: 3px 10px; background: #1a2139; border-color: #364166; white-space: nowrap; }
.demo-sim-pill { color: #b5c4dc; }
.demo-live-pill[data-status="green"] { color: var(--sky); border-color: #2f5b78; }
.demo-live-pill[data-status="green"] .dot { background: var(--sky); box-shadow: 0 0 8px #38bdf899; }
.demo-live-pill[data-status="yellow"] { color: #ffd382; border-color: #6b5630; }
.demo-live-pill[data-status="yellow"] .dot { background: #ffd382; }
.demo-live-pill[data-status="red"] { color: #ff9999; border-color: #70353a; }
.demo-live-pill[data-status="red"] .dot { background: #ff9999; }
.demo-live-pill[data-status="unknown"] { color: #a9b8d0; }
.demo-live-pill[data-status="unknown"] .dot { background: #7d8eab; }
.pill .dot { width: 6px; height: 6px; }
.demo-tabs { display: flex; gap: 8px; flex-wrap: wrap; padding-top: 14px; }
.demo-tab { font-family: var(--mono); font-size: 11px; line-height: 1.35; padding: 7px 12px; border-radius: 7px; border: 1px solid #283254; background: #0d1221; color: #b6c3da; transition: background-color .16s, border-color .16s, color .16s; }
.demo-tab:hover { background: #18213a; color: var(--text); }
.demo-tab[aria-selected="true"] { background: #172442; border-color: #4b79b8; color: var(--sky); box-shadow: inset 0 1px 0 #74d6ff30; }
.call-grid,.call-ended { margin-block: 14px 16px; }
.call-grid { display: grid; grid-template-columns: minmax(0,33fr) minmax(0,67fr); gap: 16px; align-items: stretch; }
.call-ended { min-height: 360px; }
.caller,.shared,.call-ended { position: relative; isolation: isolate; border: 1px solid var(--stroke); overflow: hidden; border-radius: 8px; background: #070a12; }
.caller { min-height: 380px; }
.video,.video-off,.code { position: absolute; inset: 0; width: 100%; height: 100%; }
.video { object-fit: cover; object-position: center 38%; filter: brightness(.86); }
.video-off,.call-ended { display: flex; flex-direction: column; gap: 16px; align-items: center; justify-content: center; color: var(--soft); }
.video-off svg { width: 44px; height: 44px; color: var(--indigo); }
.who,.speaking { position: absolute; font-size: 11px; line-height: 1.5; background: #070b15dc; padding: 5px 10px; left: 15px; border-radius: 5px; }
.who { top: 15px; }
.speaking { bottom: 15px; gap: 8px; }
.speaking svg { color: var(--sky); height: 17px; width: 17px; }
.shared { display: flex; flex-direction: column; justify-content: flex-end; padding: 38px 14px 14px; }
.shared[data-stealth="hidden"] { box-shadow: inset 0 0 0 1px #38bdf824; }
.shared[data-stealth="visible"] { box-shadow: inset 0 0 0 1px #f59e0b44; }
.code { z-index: 0; color: #9eb0cc; font-size: 12px; line-height: 1.58; padding: 10px 14px; opacity: .55; }
.code pre { background: #0d1222; border: 1px solid #222a47; margin-top: 6px; padding: 10px 12px; border-radius: 5px; color: #8395b4; overflow: hidden; white-space: pre-wrap; }
.demo-overlay { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 10px; padding: 13px 14px; border-radius: 12px; background: #0b1020eb; border: 1px solid #415585; box-shadow: 0 18px 42px #000a, 0 0 0 1px #74d6ff18; backdrop-filter: blur(8px); transition: opacity .18s, border-color .18s, background-color .18s; font-family: Inter,system-ui,sans-serif; }
.demo-overlay[data-opacity="100"] { opacity: 1; }
.demo-overlay[data-opacity="75"] { opacity: .78; background: #0b1020cc; }
.demo-overlay[data-opacity="50"] { opacity: .56; background: #0b10209e; }
.demo-overlay[data-stealth="hidden"] { border-color: #3f6ea6; }
.demo-overlay[data-stealth="visible"] { border-style: dashed; border-color: #d99b43; }
.overlay-bar,.overlay-brand,.overlay-playback,.overlay-modes,.mode-group,.segmented,.overlay-actions,.answer-head,.rag-files,.demo-code-head { display: flex; align-items: center; }
.overlay-bar { justify-content: space-between; gap: 8px; flex-wrap: wrap; padding-bottom: 8px; border-bottom: 1px solid #232d4c; }
.overlay-brand { gap: 8px; flex-wrap: wrap; }
.overlay-name { font-family: var(--mono); font-size: 12px; font-weight: 650; color: var(--text); }
.overlay-stealth-badge { font-family: var(--mono); font-size: 10px; padding: 2px 8px; border-radius: 999px; border: 1px solid #2e597c; background: #10243a; color: var(--sky); }
.demo-overlay[data-stealth="visible"] .overlay-stealth-badge { border-color: #7c5c26; background: #2c2110; color: #ffd382; }
.overlay-playback { gap: 6px; flex-wrap: wrap; }
.overlay-modes { gap: 8px; flex-wrap: wrap; }
.mode-group { gap: 6px; flex-wrap: wrap; }
.segmented { gap: 4px; }
.demo-overlay .chip { padding: 3px 8px; font-size: 11px; border-color: #2a365c; background: #141c34; color: #cbd6e8; }
.demo-overlay .chip[aria-pressed="true"] { background: #1a2d52; border-color: #4f86c6; color: var(--sky); }
.demo-overlay .mode-chip[aria-pressed="false"] { border-color: #443547; color: #b7bed0; }
.latency-pill,.rag-latency { font-family: var(--mono); font-size: 10px; padding: 3px 8px; border-radius: 5px; border: 1px solid #253052; background: #0d1324; color: #b6c4dc; }
.rag-latency[data-rag-state="on"] { border-color: #2e5b68; color: #86efac; background: #0d2224; }
.rag-latency[data-rag-state="off"] { border-color: #313a59; color: #9aa8c2; }
.overlay-transcript { display: grid; gap: 6px; padding: 8px 10px; border-radius: 7px; background: #080c17; border: 1px solid #1f2744; }
.tr-row { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 8px; align-items: baseline; font-size: 12px; line-height: 1.45; }
.tr-tag { font-family: var(--mono); font-size: 10px; padding: 1px 6px; border-radius: 4px; white-space: nowrap; }
.tr-interviewer .tr-tag { background: #13253e; color: var(--sky); }
.tr-user .tr-tag { background: #1f1d42; color: #b9beff; }
.tr-row p { color: #d5def0; }
.overlay-rag-box { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 7px; background: #0c1426; border: 1px solid #26395c; }
.demo-overlay[data-rag="off"] .overlay-rag-box { opacity: .68; border-color: #222a45; background: #090d19; }
.rag-files { gap: 6px; flex-wrap: wrap; }
.rag-file { font-family: var(--mono); font-size: 10px; padding: 2px 7px; border-radius: 4px; border: 1px solid #263050; background: #0b101e; color: #9aaac4; }
.rag-file[data-matched="true"] { border-color: #3d7cb5; background: #122844; color: var(--sky); }
.rag-snippet { font-size: 12px; line-height: 1.45; color: #c7d4ea; }
.overlay-answer { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: 8px; background: #0b101e; border: 1px solid #29365e; min-height: 152px; }
.answer-head { justify-content: space-between; gap: 8px; font-family: var(--mono); font-size: 11px; color: #b4c2da; }
.stream-state { display: inline-flex; align-items: center; gap: 6px; font-size: 10px; color: var(--sky); }
.stream-state[data-state="streaming"] .dot { background: var(--sky); animation: demo-pulse 1s ease-in-out infinite; }
.stream-state[data-state="paused"] { color: #ffd382; }
.stream-state[data-state="paused"] .dot { background: #ffd382; }
.stream-state[data-state="done"] { color: #86efac; }
.stream-state[data-state="done"] .dot { background: #86efac; }
@keyframes demo-pulse { 0%,100% { opacity: .35; transform: scale(.85); } 50% { opacity: 1; transform: scale(1.15); } }
.answer-body { display: flex; flex-direction: column; gap: 8px; font-size: 13px; line-height: 1.55; color: #e2e8f5; }
.answer-body ul { padding-left: 18px; display: grid; gap: 4px; color: #d3ddf0; }
.answer-body li::marker { color: var(--sky); }
.math-block { padding: 8px 10px; border-radius: 6px; background: #0e162b; border: 1px solid #283a63; overflow-x: auto; color: #cfe8ff; font-size: 14px; }
.math-inline { color: #9cdbff; padding-inline: 2px; }
.demo-code-block { border-radius: 6px; border: 1px solid #28355b; background: #070b14; overflow: hidden; }
.demo-code-head { justify-content: space-between; gap: 8px; padding: 5px 10px; border-bottom: 1px solid #1e2745; font-family: var(--mono); font-size: 10px; color: #9eb0cc; }
.demo-code-block pre { padding: 9px 10px; font-size: 11px; line-height: 1.5; color: #cfe2ff; overflow-x: auto; }
.overlay-actions { gap: 6px; flex-wrap: wrap; padding-top: 2px; }
.demo-controls { border-top: 1px solid var(--stroke); padding-top: 16px; display: grid; grid-template-columns: 1fr auto 1fr; gap: 16px; }
.example-pager,.call-tools { gap: 12px; }
.example-pager,.device-note { font-size: 11px; color: var(--soft); }
.example-pager .tool { width: 30px; height: 30px; color: var(--sky); font-size: 13px; }
.device-note { text-align: right; color: #9eabc2; }
.toggle[aria-pressed="true"] svg:last-child,.toggle[aria-pressed="false"] svg:first-child,
.menu[aria-expanded="false"] svg:last-child,.menu[aria-expanded="true"] svg:first-child { display: none; }
.toggle[aria-pressed="false"] { color: #ffb1b1; }
#demo-share[aria-pressed="true"] { color: var(--sky); }
.end { font-size: 12px; min-height: 36px; padding: 8px 16px; color: #fff; background: #a20c1a; border-radius: 10px; }
.section { scroll-margin-top: 30px; margin-top: 120px; }
.features { margin-top: 130px; }
.kicker { color: var(--sky); text-transform: uppercase; font-size: 11px; font-weight: 650; letter-spacing: .09em; }
h2 { font-size: clamp(24px,2.3vw,34px); line-height: 1.23; letter-spacing: -.036em; margin-top: 6px; }
h3 { font-size: clamp(18px,1.62vw,23px); line-height: 1.3; letter-spacing: -.026em; margin-block: 16px 9px; }
.panel { border: 1px solid #2c3357; border-radius: 9px; background: #0f1323; }
.feature-grid,.plans { margin-top: 40px; display: grid; grid-template-columns: repeat(12,minmax(0,1fr)); gap: 20px; }
.feature,.plan { grid-column: span 4; display: flex; flex-direction: column; align-items: flex-start; padding: clamp(20px,2vw,29px); }
.feature:first-child { grid-column: span 7; }
.feature:nth-child(2) { grid-column: span 5; }
.tag { color: var(--sky); padding: 3px 10px; background: #1b2139; }
.feature:nth-child(even) .tag { color: #b5bbff; }
.panel p,.pricing > p { font-size: 15px; color: var(--soft); line-height: 1.58; }
.feature p { margin-bottom: 20px; }
.feature-screen,.detail,.file-list { margin-top: auto; }
.feature-screen,.terminal,.status-row,.file-list span,.bits span { border: 1px solid #242c49; background: var(--inset); }
.feature-screen { display: flex; align-items: center; padding: 13px 16px; min-height: 76px; border-radius: 6px; gap: 12px; width: 100%; }
.feature-screen strong,.feature-screen span { display: block; }
.feature-screen strong { font-size: 12px; }
.feature-screen span { font: 13px Inter,sans-serif; color: var(--soft); margin-top: 4px; }
.feature-screen svg { width: 22px; height: 22px; color: var(--sky); }
.feature-screen.tracks { display: grid; row-gap: 4px; }
.tracks span { color: var(--sky); display: flex; align-items: center; justify-content: space-between; margin: 0; font: 12px var(--mono); }
.tracks span + span,.tracks span + span svg { color: #b2b9ff; }
.file-list,.bits { gap: 7px; flex-wrap: wrap; }
.file-list span,.bits span { display: inline-flex; align-items: center; gap: 9px; border-radius: 4px; padding: 4px 8px; }
.file-list,.detail,.bits { font-size: 11px; color: #d6dff0; }
.detail { gap: 8px; color: var(--sky); }
.file-list svg,.detail svg { width: 16px; height: 16px; }
.download { padding: clamp(26px,3.25vw,48px); display: grid; grid-template-columns: 1fr 1fr; align-items: center; gap: 38px; }
.download > div { min-width: 0; }
.download h2 { margin-block: 16px; }
.download p { max-width: 480px; }
.download .btn,.download .not-available { margin-top: 22px; }
.terminal { padding: 16px; border-radius: 7px; }
.terminal header { justify-content: space-between; font: 12px var(--mono); color: var(--soft); border-bottom: 1px solid var(--line); padding-bottom: 10px; }
.chip { border: 1px solid #273256; background-color: #1a213b; gap: 7px; font-size: 11px; line-height: 1.4; border-radius: 5px; padding: 4px 10px; white-space: nowrap; }
code { display: block; font-size: 12px; overflow-wrap: anywhere; color: var(--sky); margin-top: 11px; }
.bits { margin-top: 14px; }
.download details { margin-top: 12px; color: #b5c3da; font-size: 11px; }
summary { cursor: pointer; }
.download .hint { font-size: 12px; margin-top: 8px; color: #9baac3; }
.pricing { text-align: center; }
.pricing > p { margin-top: 13px; }
.plan { text-align: left; align-items: stretch; padding-block: 28px; }
.plan h3 { margin: 0; }
.price { margin-block: 10px 20px; font-size: 29px; font-weight: 610; line-height: 1.1; letter-spacing: -.025em; }
.price span { font-size: 14px; line-height: 1.35; letter-spacing: normal; font-weight: 440; color: var(--soft); }
.price > span:only-child:first-child { vertical-align: middle; }
.plan ul { list-style: none; padding: 0; margin-bottom: 32px; font-size: 14px; }
.plan li { gap: 8px; align-items: flex-start; margin-block: 9px; color: #d2daeb; }
.plan li svg { margin-top: 3px; color: var(--sky); }
.plan .btn { margin-top: auto; font-size: 12px; min-height: 44px; }
.locked { background: #12172a; border-color: var(--stroke); color: #a4afc4; }
.featured { background: linear-gradient(175deg,#18213b 0%,#0a0e19 80%); border-color: #32698b; box-shadow: 0 0 45px #3883ff0c; }
.telemetry { padding: 18px 24px; }
.telemetry header { flex-wrap: wrap; gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--stroke); }
.telemetry h2 { margin: 0; }
#status-message,#status-location { font-size: 11px; color: var(--soft); }
#status-location { margin-left: auto; }
#status-list { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 12px; margin-top: 14px; }
.status-row { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 8px; font-size: 11px; padding: 11px 13px; border-radius: 5px; }
.status-row strong { font: 540 14px/1.35 Inter,sans-serif; overflow-wrap: anywhere; }
.status-row span { color: var(--soft); }
.status-row b { display: inline-flex; gap: 6px; align-items: center; font-weight: 540; }
.status-row .value { text-align: right; }
[data-status=green] b,#status-message[data-status=green] { color: var(--sky); }
[data-status=yellow] b,#status-message[data-status=yellow] { color: #ffd382; }
[data-status=red] b,#status-message[data-status=red] { color: #ff9999; }
[data-status=unknown] b { color: #a4b3cb; }
.status-row i { background: currentColor; width: 6px; height: 6px; }
.measure-note { justify-content: space-between; font-size: 11px; gap: 14px; color: #9baac3; margin-top: 13px; }
.site-footer { margin-top: 84px; border-top: 1px solid var(--line); padding: 26px 0; }
.footer-row { column-gap: 18px; row-gap: 12px; flex-wrap: wrap; }
.footer-row > span,.legal-links { font-size: 13px; color: var(--soft); }
.footer-row nav { margin-left: auto; }
.legal-links { padding-top: 17px; font-size: 12px; }
.legal-links a:last-of-type[href^=mailto] { margin-left: auto; }
.legal { max-width: 840px; margin-block: 90px; }
.legal h1 { margin: 18px 0 28px; }
.legal p { margin: 18px 0 32px; color: var(--soft); white-space: pre-line; line-height: 1.8; overflow-wrap: anywhere; }
#cookie-banner { position: fixed; z-index: 5; bottom: 18px; left: 50%; transform: translateX(-50%); width: max-content; max-width: calc(100% - 32px); padding: 12px 16px; gap: 20px; font-size: 13px; background: #151b2df7; color: #d8e1ef; border-radius: 11px; border: 1px solid #364266; box-shadow: 0 12px 48px #01041266; }
#cookie-banner a { color: var(--sky); text-decoration: underline; text-underline-offset: 3px; }
#cookie-banner button { color: var(--sky); font-weight: 670; padding: 4px; }
@media (min-width: 1480px) {
  .demo { width: min(100%,1240px); }
}
@media (max-width: 1040px) {
  .mascot { width: 125px; right: 2%; }
  .intro p { max-width: 595px; }
  .demo-caption { font-size: 9px; }
  .feature-grid,.plans { gap: 14px; }
  .download { gap: 26px; }
  #status-list { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .footer-row nav { width: 100%; flex-wrap: wrap; }
}
@media (max-width: 860px) {
  .header-inner { gap: 12px; height: 62px; }
  .menu { display: flex; }
  .header-inner .btn { margin-left: auto; }
  .header-inner nav { display: none; position: absolute; top: 100%; inset-inline: 0; background: #101627; border-bottom: 1px solid var(--stroke); box-shadow: 0 20px 24px #07091280; padding: 12px var(--gutter); }
  .header-inner nav.open { display: grid; grid-template-columns: repeat(2,1fr); gap: 4px; }
  .header-inner nav a { padding: 12px; }
  .hero { padding-top: 52px; }
  .demo { margin-top: 58px; }
  .mascot { width: 110px; right: 2.5%; }
  .demo-head { gap: 10px; min-height: 52px; font-size: 11px; }
  .call-grid { grid-template-columns: 1fr; gap: 12px; }
  .caller { min-height: 0; aspect-ratio: 2.35; }
  .shared { padding: 34px 12px 12px; }
  .demo-controls { grid-template-columns: 1fr 1fr; }
  .call-tools { justify-content: flex-end; }
  .device-note { display: none; }
  .section,.features { margin-top: 80px; }
  .feature-grid,.plans { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 16px; margin-top: 28px; }
  .feature,.feature:first-child,.feature:nth-child(2),.plan { grid-column: span 1; }
  .feature:last-child { grid-column: span 2; }
  .plans { grid-template-columns: repeat(3,minmax(0,1fr)); }
  .plan { padding: 20px 16px; }
  .plan ul { font-size: 13px; }
  .plan .btn { padding: 8px; }
  .download { grid-template-columns: 1fr; }
  .download p { max-width: none; }
  .site-footer { margin-top: 64px; }
}
@media (max-width: 690px) {
  :root { --gutter: 16px; }
  .brand { font-size: 18px; gap: 4px; }
  .brand img { width: 32px; }
  .header-inner { gap: 9px; }
  .btn.small { font-size: 11px; padding-inline: 10px; }
  .intro h1 { font-size: clamp(32px,7.55vw,42px); line-height: 1.12; }
  .intro h1 br { display: none; }
  .intro p { max-width: 500px; font-size: 16px; }
  .actions { gap: 11px; flex-wrap: wrap; }
  .actions .btn { padding-inline: 14px; font-size: 13px; }
  .hero { padding-top: 38px; padding-bottom: 0; background: radial-gradient(ellipse at 50% 36%,#10233d,transparent 73%); }
  .intro .pill { font-size: 10px; }
  .demo { margin-top: 47px; padding-bottom: 16px; --pad: 12px; }
  .mascot { right: 4%; width: 96px; bottom: calc(100% - 50px); }
  .lights { gap: 5px; }
  .lights i { width: 7px; height: 7px; }
  .demo-title { max-width: calc(100% - 132px); font-size: 10px; }
  .demo-sim-pill { display: none; }
  .demo-tabs { gap: 6px; padding-top: 10px; }
  .demo-tab { font-size: 10px; padding: 6px 9px; }
  .call-grid { grid-template-columns: 1fr; margin-block: 12px; }
  .caller { aspect-ratio: 2.1; }
  .video { object-position: center 32%; }
  .who,.speaking { font-size: 10px; left: 8px; padding: 4px 8px; }
  .who { top: 8px; }
  .speaking { bottom: 8px; }
  .shared { padding: 28px 8px 8px; }
  .demo-overlay { padding: 10px; gap: 8px; }
  .tr-row { grid-template-columns: 1fr; gap: 3px; }
  .code { padding: 4px 9px; }
  .demo-controls { grid-template-columns: auto; gap: 12px; justify-items: center; margin-top: 10px; padding-top: 12px; }
  .example-pager { justify-content: space-between; width: 100%; }
  .example-pager .tool { width: 37px; height: 34px; }
  .call-tools { width: 100%; gap: 10px; justify-content: flex-start; }
  .end { margin-left: auto; }
  .device-note { display: block; text-align: center; font-size: 10px; }
  .call-ended { min-height: 265px; aspect-ratio: auto; }
  .feature-grid,.plans { grid-template-columns: 1fr; gap: 14px; margin-top: 24px; }
  .feature:last-child { grid-column: span 1; }
  .feature,.plan,.download { padding: 22px; }
  .section,.features { margin-top: 65px; scroll-margin-top: 20px; }
  .plan ul { font-size: 14px; margin-bottom: 12px; }
  .price { margin-block: 6px 10px; }
  .download { gap: 20px; }
  .terminal { padding: 12px; }
  .telemetry { padding: 16px; }
  .telemetry header { gap: 9px; }
  #status-message { order: 3; width: 100%; }
  #status-location { display: none; }
  #status-refresh { margin-left: auto; }
  #status-list { grid-template-columns: minmax(0,1fr); gap: 8px; }
  .measure-note { flex-wrap: wrap; }
  .footer-row,.footer-row nav { gap: 12px 16px; }
  .footer-row .brand { width: 100%; }
  .legal-links { flex-direction: column; align-items: flex-start; }
  .legal-links a:last-of-type[href^=mailto] { margin-left: 0; }
  #cookie-banner { font-size: 12px; line-height: 1.4; padding: 11px 12px; bottom: 12px; gap: 10px; }
  dialog { width: calc(100% - 24px); padding: 12px; }
}
@media (max-width: 510px) {
  .actions { flex-direction: column; }
  .actions .btn { width: min(100%,305px); }
  .intro h1 { font-size: clamp(30px,8.3vw,39px); }
}
@media (max-width: 360px) {
  .brand { font-size: 16px; }
  .brand img { width: 26px; }
  .btn.small { padding-inline: 7px; }
  .menu { width: 32px; }
  .feature,.plan,.download { padding: 17px; }
  .intro .pill { letter-spacing: 0; padding-inline: 8px; font-size: 9px; }
}
@media (prefers-reduced-motion: reduce) {
  :root { scroll-behavior: auto; }
  *,*::before,*::after { animation: none !important; transition: none !important; }
  .btn:hover { transform: none !important; }
}
`;
