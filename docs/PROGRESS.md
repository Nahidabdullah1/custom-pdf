# Custom PDF — Progress

## Step 1 — Setup check: PASS

- git 2.56.1
- node v26.15.1
- npm 12.2.3
- rustc/cargo 1.100.1
- opencode v2.6.7

## Step 2 — Project folder, master plan, docs & rules

- Status: Done
- Folder: `C:\Users\USER\Projects\leafpdf`
- `docs/MASTER_PLAN.md` — master plan হুবহু save করা হয়েছে
- `README.md`, `AGENTS.md`, `docs/PROGRESS.md` তৈরি
- Git init + প্রথম commit

নাম বদল: LeafPDF -> Custom PDF, folder এখন D:\Projects\custom-pdf

## Step 2.5 — GitHub bridge setup (2026-12-29)

- Private repo `Nahidabdullah1/custom-pdf`-এ push শুরু; এখন থেকে প্রতিটা step-এর report এখানে লেখা হবে।
- কী করলাম:
  - `docs/MASTER_PLAN.md`-এর line 140-এর উদাহরণ path `D:\Projects\leafpdf` → `D:\Projects\custom-pdf`
  - `.gitignore` তৈরি: `node_modules/`, `dist/`, `src-tauri/target/`, `.env`, `.env.*`, `*.log`, `.DS_Store`, `Thumbs.db`
  - `AGENTS.md`-এ নতুন নিয়ম যোগ: প্রতিটা step-এর report chat-এ নয়, `docs/PROGRESS.md`-র শেষে তারিখসহ; report লেখার পর commit ও GitHub-এ push; push ব্যর্থ হলে থেমে জানানো, force push নয়; API key/password কখনো commit নয়
- Test: পরিবর্তনগুলো `git diff`-এ যাচাই, `git status` পরিষ্কার
- Push: প্রথম `git push -u origin main` ব্যর্থ হয়েছিল (remote-এ GitHub-এর Initial commit ছিল); `origin/main` merge করে ঠিক করা হয়েছে (README conflict-এ local README রাখা হয়েছে)
- সমস্যা/প্রশ্ন: নেই

## Step 3 — Tauri 2 scaffold, first window (2026-12-29)

- কী করলাম:
  - `create-tauri-app` 4.7.5 দিয়ে Tauri 2 + React + TypeScript + Vite scaffold; অস্থায়ী `_scaffold_tmp` subfolder-এ বানিয়ে file গুলো root-এ সরানো, template-এর README.md ও .gitignore বাদ দেওয়া (আমাদেরগুলো অক্ষত), তারপর temp folder মুছে দেওয়া
  - App identity: productName `Custom PDF`, identifier `com.nahid.custompdf`, window title `Custom PDF`, window size 1280x800, package name `custom-pdf` (package.json ও Cargo.toml), index.html title `Custom PDF`
  - `npm install` — 29 packages, 0 vulnerabilities
  - `npm run tauri dev` — Vite `http://localhost:1420/`, প্রথম Rust compile সফল, জানালা খুলেছে (title `Custom PDF`, `custom-pdf.exe` সচল ও responding); জানালায় scaffold-এর ডিফল্ট template page, বাড়তি কোনো feature নেই
- Version: Tauri CLI 2.13.1, @tauri-apps/api 2.13.0, plugin-opener 2.7.3; crate: tauri 2.13.1, tauri-build 2.8.1, wry 0.58.2, tao 0.38.0, webview2-com 0.39.1; React 19.3.1, Vite 8.4.6, TypeScript 6.0.3, @vitejs/plugin-react 6.4.0; Node v26.15.1, npm 12.2.3, rustc/cargo 1.100.1
- Test: `npm run tauri dev` compile ও window open সফল (compile time 4m 21s); compile warning/error নেই (log-এ শুধু PowerShell-এর stderr redirect noise)
- সমস্যা/প্রশ্ন: নেই

## Step 4 — PDFium first page render (2026-12-30)

- কী করলাম:
  - Template demo page সরিয়ে সরল screen: গাঢ় ধূসর background (`#2b2b2b`), মাঝখানে `Open PDF` button; PDF খোলার পর সাদা page মাঝখানে হালকা shadowসহ, আসল aspect ratio রেখে জানালার height অনুযায়ী fit (`max-height: calc(100vh - 48px)`), কোণায় ছোট `Open PDF` button থাকে
  - `tauri-plugin-dialog` 2.9.0 (Rust) + `@tauri-apps/plugin-dialog` 2.9.0 (npm); capability-তে `dialog:allow-open` permission; dialog-এ শুধু `.pdf` filter
  - Rust-এ `pdfium-render` 0.9.8; `render_first_page` command শুধু প্রথম page 2x (144 DPI)-এ render করে PNG → base64 data URL হিসেবে frontend-এ পাঠায়
  - PDFium DLL: bblanchon/pdfium-binaries release `chromium/8244` (PDFium 162.0.8244.0) থেকে `pdfium-win-x64.tgz` (4,169,121 bytes); ভেতরের `bin/pdfium.dll` = 7,876,608 bytes, রাখা হয়েছে `src-tauri/resources/pdfium.dll`-এ; `tauri.conf.json`-এর `bundle.resources`-এ যোগ (dev-এ Tauri এটা `target/debug/resources/pdfium.dll`-এ copy করে, command সেখান থেকেই load করেছে)
- Version: pdfium-render 0.9.8, image 0.25.10, base64 0.22, tauri-plugin-dialog 2.9.0, @tauri-apps/plugin-dialog 2.9.0, PDFium 162.0.8244.0 (DLL SHA256 `F8CEA576...EF7F760`)
- Test:
  - `cargo test`: 1 passed — test PDF 1190×1684 px, PNG 61,927 bytes, render 5.6 ms, total 567.5 ms
  - `npm run build`: সফল
  - App চালিয়ে আসল PDF খুলে render: 1191×1684 px, PNG 1,017,472 bytes, render 74.5 ms, total 2,188.4 ms (প্রথম call; DLL load + PNG encode + base64 সহ)
- সমস্যা/প্রশ্ন: নেই

## Step 5 — Pen spike on first page (2026-12-30)

- কী করলাম:
  - `perfect-freehand` 1.2.3 install; render করা page-এর ঠিক ওপরে page-frame-এর সমান দুটো canvas overlay — নিচে dry (শেষ হওয়া stroke), ওপরে wet (চলতি stroke); দুটোই devicePixelRatio অনুযায়ী scaled, তাই ink Crisp
  - Mouse দিয়ে আঁকা যায়: কালো (`#111111`) ballpoint, `size: 3.2` (velocity-simulated pressure-এ কার্যকর প্রস্থ মোটামুটি ~2.5px), `thinning: 0.4` (ধীরে মোটা, দ্রুত হালকা চিকন), `smoothing: 0.5`, `streamline: 0.5`; `simulatePressure: true` (pressure না থাকলে velocity থেকে thickness)
  - Performance: pointermove-এ কোনো React state update নেই (সব ref); `getCoalescedEvents()` দিয়ে সব point নেওয়া; আঁকার সময় শুধু wet layer আঁকা হয়, page/dry layer ছোঁয়া হয় না; `requestAnimationFrame` দিয়ে frame-এ একবার; pointerup-এ stroke টা dry layer-এ commit হয়
  - Stroke data vector হিসেবে page-এর coordinate-এ রাখা: প্রতিটা point `(clientX - rect.left) / pageWidthCss`, `(clientY - rect.top) / pageWidthCss` — অর্থাৎ page-এর প্রস্থের অনুপাতে normalized; resize/zoom হলেও stroke নড়ে না, page-এর সাথেই scale হয়
  - কোণায় ছোট দুটো button: `Clear` (সব stroke মোছা) ও `Undo` (শেষ stroke মোছা) top-right-এ; `Esc` চাপলে pen on/off toggle; নিচে বাঁ কোণায় ছোট status (`Pen: on/off · Esc`), pen off থাকলে wet canvas pointer event নেয় না; নতুন PDF খুললে পুরোনো stroke মুছে যায়
  - Test করতে গিয়ে ধরা পড়া bug fix: একই process-এ দ্বিতীয়বার PDF খুললে `pdfium-render`-এর `bind_to_library` `PdfiumLibraryBindingsAlreadyInitialized` error দিচ্ছিল; এখন `OnceLock` দিয়ে PDFium একবারই bind হয় ও পরে reuse হয় (`src-tauri/src/lib.rs`); `cargo test`-এ একই process-এ পরপর দুইবার render যাচাই করা হয়েছে
- Version: perfect-freehand 1.2.3; আগের Step 4-এর dependency অপরিবর্তিত
- Test:
  - `npm run build`: সফল (TypeScript + Vite)
  - `cargo test -- --nocapture`: 1 passed; একই process-এ দুইবার render — 1190×1684 px, PNG 61,927 bytes, ১ম render 2.5 ms (total 397.2 ms), ২য় render 2.7 ms (total 513.9 ms)
  - Live app (`npm run tauri dev`): fix-এর পর একই process-এ পরপর দুটি আসল PDF সফলভাবে খুলেছে — `survey_questionnaire(3).pdf` render 19.4 ms / total 1494.7 ms, `Digital_Image_Processing___Kazi_Arif_Hossain_Nafi.pdf` render 8.6 ms / total 940.9 ms; page window-এ fit (UIA: 778×1098 physical px @150% scaling = 518×732 CSS px, 1280×780 CSS viewport-এর মাঝে centered)
  - Live screen-এ page-এর ওপরে পরপর কয়েকটা mouse stroke আঁকা হয়েছে — কালো, মসৃণ, হালকা thickness বদলসহ page-এর সাথে ঠিক জায়গায় বসেছে; `Esc` চেপে status `Pen: off · Esc` হওয়া ও আঁকা বন্ধ হওয়া যাচাই করা হয়েছে
  - Clear/Undo button দুটো window-এ দেখা যাচ্ছে (UIA bounds-এ on-screen); live stroke মোছা এড়াতে এগুলো automated click করে test করা হয়নি — feel যাচাইয়ের সময় user নিজে পরীক্ষা করবেন
- সমস্যা/প্রশ্ন: user-এর pen feel যাচাই এখনো বাকি (তিনি app-এ আঁকছেন)। আলাদা লক্ষণীয় (Step 5-এর নয়, Step 3-এর window size): 150% display scaling-এ 1280×800 logical window-এর physical size 1942×1226 px হয়ে যায়, যা 1920×1200 screen-এর চেয়ে একটু বড় — Clear/Undo/Open PDF সবই screen-এ দেখা যায়, তবে চাইলে পরে window size screen work area-র ভেতরে আনা যেতে পারে।

## Step 6 — Highlighter spike, multiply chisel (2026-12-30)

- কী করলাম:
  - Pen fix: `PEN_OPTIONS.streamline` 0.5 → 0.65; বাকি সব pen setting (size 3.2, thinning 0.4, smoothing 0.5, simulatePressure, easing, caps) আগের মতোই
  - Top-right-এ `Pen` / `Highlighter` দুটো toggle button — একটাই active, active button হলুদ (`#ffd43b`) + inset ring + `aria-pressed`; আগের `Clear` / `Undo` অপরিবর্তিত (দুটো tool-এরই এক stroke history-তে কাজ করে); নিচে বাঁ কোণায় status `Drawing: on/off · Esc`
  - Highlighter chisel: `HIGHLIGHT_COLOR = #ffe000`, প্রস্থ `18px`, target alpha `0.45`; প্রতিটা stroke একটা constant-width ribbon polygon — দুই মাথা perpendicular flat (butt) cut, গোল নয়; miter join clamp করা (`cosHalf ≥ 0.35`) যাতে sharp bend-এ spike না হয়; শুধু click করলে 18×18 flat dab
  - Multiply compositing: dry ও wet canvas দুটোতেই CSS `mix-blend-mode: multiply`; highlighter-এর প্রতিটা stroke আগে opaque offscreen scratch buffer-এ full alpha-তে পুরোটা আঁকা হয় (self-overlap flatten), তারপর target-এ একবার `globalAlpha = 0.45` ও `globalCompositeOperation = 'multiply'` দিয়ে বসে — এক stroke-এর ভেতরে নিজের ওপর দিয়ে গেলে গাঢ় হয় না, আলাদা stroke একই জায়গায় এলে multiply হয়ে গাঢ় হয়
  - Pen-এর মতোই: pointermove-এ React state update নেই (refs), `getCoalescedEvents()`, rAF-এ frame-এ একবার, আঁকার সময় শুধু wet layer (highlighter-এ wet canvas + scratch buffer) আঁকে, dry/page ছোঁয়া হয় না; pointerup-এ dry-এ commit; সব stroke `{ tool, points }` আকারে page coordinate-এ (page width দিয়ে normalized) রাখা — resize/zoom-এও নড়বে না
- Version: নতুন dependency নেই (perfect-freehand 1.2.3 আগের মতোই)
- Test:
  - `npm run build`: সফল (TypeScript + Vite)
  - Live app-এ নতুন build-এ আসল PDF (`Revised_Mango_Digital_Image_Processing_Project_Hum_261001_135513.pdf`) খুলে highlight ও pen stroke আঁকা হয়েছে (render 74.6 ms / total 1076.1 ms); UIA-তে `Pen`, `Highlighter`, `Clear`, `Undo` button আছে; screenshot-এ active tool হলুদ দেখা গেছে (একবার Pen, পরে Highlighter)
  - Screenshot pixel বিশ্লেষণ:
    - Single-pass highlight রঙ `RGB(255,241,140)`; আলাদা stroke 겹치면 discrete multiply ধাপে গাঢ় — ২ pass `(255,228,77)`, ৩ pass `(255,215,42)`, ৪ pass `(255,203,23)`, ৫ pass `(255,192,13)` (গণনার সাথে মিলে)
    - একটানা বড় scribble-এ page-এর প্রায় পুরো অংশ ঢাকার পরও yellow pixel-এর 93.7% হুবহু single-pass `(255,241,140)` — এক stroke-এর ভেতরের self-overlap গাঢ় হয়নি; বাকি ~6% edge/text-এর antialias
    - Highlight-এর নিচের লেখা: title-এর darkest pixel `RGB(0,0,0)` (unhighlighted লেখার মতোই), `Submitted by` `RGB(1,1,1)`, নিচের date `RGB(5,5,3)`; highlighted title অংশে lum<60 dark pixel 2407টি — লেখা jet-black ও ধারালো আছে
    - Stroke-এর end-এর zoomed crop-এ straight perpendicular flat cut দেখা গেছে, round cap নয়
  - Clear/Undo ও pen-এর streamline 0.65-এর feel user নিজে test করছেন; report লেখার সময় app খোলা রেখে দেওয়া হয়েছে
- সমস্যা/প্রশ্ন: highlighter ও pen-এর feel নিয়ে user-এর চূড়ান্ত verdict এখনো বাকি; yellow রঙ/আলফা (`#ffe000`, α 0.45) বেশি হালকা/গাঢ় লাগলে tune করা যাবে। (Step 3-এর 150% scaling window size note আগের মতোই আছে)
