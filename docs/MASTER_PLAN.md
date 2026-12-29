# Custom PDF — Master Plan (2026-12-29)

## ১. মূল লক্ষ্য

Microsoft Edge-এর PDF viewer-এর হুবহু একই অভিজ্ঞতার একটি নিজস্ব Windows app,
শুধু toolbar বদলানো — floating annotation toolbar, যাতে annotation Edge-এর
চেয়ে অনেক ভালো হয়। SumatraPDF-এর মতো ultra-fast ও lightweight। PDF ছাড়াও
EPUB ও অন্য document format এবং ছবি (JPG/PNG/WebP) খুলবে, PDF-এ ছবি বসানো যাবে।
Mouse ও stylus দুটোতেই সুন্দর annotation।

পুরোনো Custom PDF project (Step 1.7 পর্যন্ত) বাদ। Code নেওয়া হবে না; নেওয়া হবে
শুধু শিক্ষা: pen-এর feel-এর parameter, highlighter-এর নিয়ম, bug-এর list, spec।

## ২. কাজের পদ্ধতি (handmade, step by step)

- Jarvis = architect: spec, architecture, প্রতিটা step-এর ছোট prompt লিখে দেবে।
- Nahid = builder/reviewer: prompt OpenCode-এ paste করে run করবে, dev window-তে
  নিজে preview/test করবে, screenshot/feedback Jarvis-কে পাঠাবে।
- এক prompt-এ একটাই কাজ। বড় prompt কখনো না (পুরোনো Step 3.5-এর শিক্ষা)।
- প্রতিটা step pass হলে Git commit, তারপর পরের step।
- `.exe` debug build প্রথম দিন থেকেই; release installer/portable সবার শেষে।

## ৩. Technology সিদ্ধান্ত

| অংশ | সিদ্ধান্ত | কারণ |
|---|---|---|
| Shell | Tauri 2 (Rust core + WebView2 UI) | হালকা installer, Windows-এর নিজের WebView2, Electron নয় |
| UI | React + TypeScript + Vite | সুন্দর UI দ্রুত বানানো যায়, OpenCode model-রা ভালো লেখে |
| PDF engine | PDFium | Chrome-এর engine, fast render, text layer, annotation save |
| অন্য format | পরে আলাদা engine (EPUB/CBZ ইত্যাদি) | MuPDF AGPL license-এর ফাঁদ এড়িয়ে সিদ্ধান্ত পরে |
| Ink | perfect-freehand + wet/dry dual canvas | Edge/GoodNotes-grade smooth pen, coalesced pointer events |
| Rust-এর কাজ | শুধু file, render, page cache | Rust পাতলা রাখা, বাকি logic TypeScript-এ |

## ৪. Spec — ৩৫ point

### Edge-এর মতো হুবহু (1–27)
1. Tab-এ PDF খোলে, tab-এ file-এর নাম
2. ধূসর background, মাঝখানে সাদা page, হালকা shadow
3. Continuous scroll, mouse wheel/scrollbar/PageUp/PageDown/arrow
4. Toolbar auto-hide, mouse ওপরে নিলে আসে, pin করলে থাকে
5. Contents pane (bookmark), click-এ page jump
6. Find (Ctrl+F), match highlight, next/previous
7. Page number box, লিখে Enter দিলে jump
8. Zoom −/%/+, Ctrl+wheel, Ctrl+0 reset
9. Fit to page / Fit to width
10. Page view: single / দুই page পাশাপাশি
11. Rotate ৯০°
12. Read aloud (toolbar থেকে)
13. Draw: smooth ballpoint, রঙ ও মোটা-চিকন, Esc-এ বন্ধ
14. Highlight (text-snapped)
15. Erase (আমাদেরটা partial-ও হবে)
16. Add text box, সরানো ও font বদলানো যায়
17. Add comment
18. Undo/redo
19. Text select ও copy
20. Link click (ভেতরের page / বাইরের website)
21. Form fill (text field, checkbox, dropdown)
22. Right-click menu (point 34 অনুযায়ী সাজানো)
23. Password-protected PDF-এ password prompt
24. Dark mode (toolbar/background অন্ধকার, page সাদা)
25. Save (Ctrl+S): annotation PDF-এর ভেতরেই save
26. Save as
27. Print (Ctrl+P) preview সহ

### Edge-এর ঘাটতি, আমাদের যোগ (28–35)
28. (Edge-এ মূল লেখা edit/page rearrange নেই — আমাদেরও non-goal)
29. Shape, laser, lasso, ছবি বসানো — toolbar দিয়ে যোগ
30. PDF ছাড়া EPUB/অন্য format/ছবি খোলা
31. F11 fullscreen: শুধু page; mouse ওপরে নিলে সব tab overlay হিসেবে নামে
    (page নড়ে না); floating annotation toolbar fullscreen-এও দেখা যায়
32. Shape tool: Rectangle, Circle, Ellipse (আলাদা), Line, Arrow; live preview,
    Shift-এ square/perfect circle/45°, snap toggle, hold-to-convert
33. Text select করলেই highlighter রঙের popup (গোলাপি/কমলা/হলুদ/সবুজ/আকাশি),
    এক click-এ highlight, right-click লাগবে না
34. Context অনুযায়ী right-click menu:
    - লেখা select: Copy, Highlight রঙ, Underline, Add comment,
      Translate with Google, Search in document, Select all
      (Read aloud from here থাকবে না — Nahid বাদ দিয়েছে)
    - ফাঁকা page: Add text/image here, Paste, Rotate, Fit, Page view,
      Contents, Find, Print, Save, Save as, Properties
    - Annotation/shape/text box: রঙ, মোটা-চিকন, Copy, Duplicate,
      Bring to front/Send to back, Delete
    - Tab: Close, Close others, Close right, Reopen closed,
      Copy file path, Open file location, Pin tab
    - ছবি: Copy image, Save image as; Link: Open link, Copy link
    - Browser-এর অপ্রয়োজনীয় item (Inspect/Source/Back/Reload) থাকবে না
35. Translate with Google: select + right-click → popup-এ translation।
    Default English→বাংলা, বাংলা select করলে উল্টোটা। Internet লাগবে,
    শুধু select করা লেখা যাবে, offline-এ পরিষ্কার error, fallback browser।

### Annotation-এর non-negotiable নিয়ম
- Highlighter: multiply blend, কালো লেখা jet-black থাকবে; এক stroke-এর ভেতরে
  দাগ গাঢ় হবে না, দ্বিতীয় pass-এ GoodNotes-এর মতো গাঢ় হবে; flat chisel ends
- Eraser: AUTO mode নেই; size slider + cursor ring; whole-stroke ও partial দুটোই
- Laser: একটানা uniform beam; white core/dotted bead/taper নেই
- Circle ও Ellipse আলাদা tool
- Stroke vector data হিসেবে page coordinate-এ save, zoom-এ জায়গা নড়বে না
- আঁকার সময় পুরো page redraw নয় (wet/dry layer), pointermove-এ React state নয়

## ৫. Performance budget (Nahid-এর EliteBook-এ মাপা হবে)

- App খুলে window আসতে: ১ সেকেন্ডের কম
- প্রথম page render: সাধারণ PDF-এ প্রায় সঙ্গে সঙ্গে
- Scroll: ৬০ FPS, আটকে যাওয়া নয়
- আঁকার frame: ৮ms-এর কম, দাগ mouse-এর পেছনে পড়ে থাকবে না
- Installer: ৩৫ MB-এর মধ্যে রাখার চেষ্টা
- শুধু দেখা যাওয়া page + পরেরটা render হবে, পুরো PDF একবারে নয়

## ৬. Setup — laptop-এ যা যা লাগবে

আগের Tauri project-এর কারণে অনেক কিছু হয়তো already install করা আছে।
তাই আগে check, তারপর যা নেই শুধু সেটা install।

### ধাপ A: Check (PowerShell-এ একটা একটা করে)
```powershell
git --version
node --version
npm --version
rustc --version
cargo --version
opencode --version
```
যেটায় version আসবে সেটা ঠিক আছে। যেটায় error আসবে সেটা install করতে হবে।

### ধাপ B: যা লাগতে পারে (winget দিয়ে)
```powershell
winget install Git.Git
winget install OpenJS.NodeJS.LTS
winget install Rustlang.Rustup
winget install Microsoft.EdgeWebView2Runtime
```
- Visual Studio Build Tools: Tauri/Rust-এর জন্য C++ build tools লাগে।
  `winget install Microsoft.VisualStudio.2022.BuildTools` চালিয়ে installer-এ
  "Desktop development with C++" workload বেছে নিতে হবে।
- WebView2 Windows 11-এ সাধারণত already থাকে।
- Rust install-এর পর নতুন terminal খুলতে হবে, নাহলে `rustc` চিনবে না।
- OpenCode already setup করা আছে; শুধু project folder-এ চালাতে হবে।

### ধাপ C: Project folder
- নতুন folder, যেমন `D:\Projects\custom-pdf` (পুরোনো project থেকে আলাদা)
- ভেতরে docs: `README.md`, `AGENTS.md` (OpenCode-এর নিয়ম),
  `docs/SPEC.md`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`, `docs/PROGRESS.md`
- Git init, প্রথম commit শুধু docs দিয়ে — code-এর আগে design কাগজে

## ৭. Building roadmap (gate ধরে ধরে)

### Gate A — Spike: feel প্রমাণ (সবার আগে)
1. Setup check + project folder + docs + Git
2. Tauri scaffold: ফাঁকা window, tab shell-এর খসড়া
3. PDF খুলে একটা page render (PDFium)
4. Pen spike: এক page-এর ওপর smooth ballpoint
5. Highlighter spike: chisel, multiply, কালো লেখা কালো
   → **Gate: Nahid নিজে এঁকে বলবে feel ঠিক আছে কিনা। না হলে এখানেই
   engine বদল, খরচ প্রায় শূন্য। পাস না করে সামনে নয়।**

### Gate B — Reader shell (Edge-এর মতো)
6. Multi-tab, drag-drop open, recent files
7. Continuous scroll, page cache, zoom, fit
8. Top toolbar: contents, find, page box, rotate, page view
9. F11 fullscreen + top-hover tab overlay
10. Text select, copy, link click
11. Dark mode, settings

### Gate C — Annotation (আমাদের toolbar)
12. Floating pill toolbar (draggable, rotate, read-only mini-pill)
13. Pen (ballpoint + fountain), রঙ/মাপ
14. Highlighter (freehand chisel) + select-popup highlight (point 33)
15. Eraser (whole + partial), undo/redo
16. Shape tool (point 32) + hold-to-convert
17. Add text, add comment, image stamp
18. Right-click menu সব context-এ (point 34)
19. Translate popup (point 35)
20. Save/Save as: annotation PDF-এর ভেতরে, reopen-এ edit করা যায়

### Gate D — বাকি format ও feature
21. ছবি খোলা (JPG/PNG/WebP) page হিসেবে
22. EPUB ও অন্য format (engine সিদ্ধান্ত তখন)
23. Read aloud, print, form fill, password PDF
24. Laser, lasso select

### Gate E — Release
25. Performance মাপা ও ঠিক করা (budget অনুযায়ী)
26. Icon, installer .exe + portable, file association
27. GitHub release (free)

## ৮. Non-goal (করব না)

- PDF-এর মূল লেখা edit করা, page rearrange/delete
- Cloud sync, account, login
- Electron, ভারী framework, অপ্রয়োজনীয় feature
- এক prompt-এ পুরো app বানানো

## ৯. ঝুঁকি ও সমাধান

| ঝুঁকি | সমাধান |
|---|---|
| WebView canvas-এ ink lag | Gate A spike-এ আগেই প্রমাণ; wet/dry layer, coalesced events |
| Free OpenCode model Rust-এ ভুল করে | Rust পাতলা, logic TypeScript-এ, ছোট prompt |
| PDFium binary জোড়া দেওয়া | Gate A step 3-তেই আলাদা করে যাচাই |
| EPUB engine license (MuPDF AGPL) | Gate D-তে আলাদা সিদ্ধান্ত, আগে নয় |
| Google Translate free পথ বন্ধ হওয়া | Fallback: browser-এ খুলে দেওয়া |
| Feature বেড়ে app ভারী হওয়া | Non-goal list + performance budget প্রতি gate-এ মাপা |

## ১০. প্রথম OpenCode prompt (Step 1 — শুধু setup check)

নিচেরটা হুবহু OpenCode-এ paste করবে। এটা কোনো app বানাবে না, শুধু
laptop-এর setup যাচাই করে report দেবে।

```text
তুমি আমার নতুন Custom PDF project-এর setup যাচাই করবে। এখন কোনো app বানাবে না,
কোনো code লিখবে না, কিছু install-ও করবে না। শুধু check করে report দেবে।

এই command গুলো একটা একটা করে চালাও:
git --version
node --version
npm --version
rustc --version
cargo --version

তারপর আমাকে বাংলায় report দাও:
1. কোনটা install করা আছে, version কত
2. কোনটা নেই বা error দিচ্ছে
3. Visual Studio Build Tools (C++ workload) আছে কিনা বোঝার উপায় থাকলে জানাও

আমি report দেখে সিদ্ধান্ত দেব, তার আগে কিছু বদলাবে না।
```

## ১১. OpenCode model কৌশল (Progga API, 2026-12-29-এর দাম)

একটা model দিয়ে পুরো process নয় — কাজ অনুযায়ী তিন স্তর:

| কাজ | Model | দাম (প্রতি 1M token) |
|---|---|---|
| প্রতিদিনের মূল কাজ (বেশিরভাগ step) | DeepSeek V4.1 Flash 1214 (`deepseek-v4.1-flash`) | input ৳7, output ৳35, cache ৳0.21 |
| কঠিন step / Flash দুইবার আটকালে | DeepSeek V4 Pro (`deepseek-v4-pro`) | input ৳50, output ৳112, cache ৳1.50 |
| UI polish, বড় refactor, gate review | Claude Sonnet 5.5 (`sonnet-5-5`) | input ৳126, output ৳630, cache ৳6.30 |
| Setup check, docs, ছোট কাজ | Free model (DeepSeek Flash Free ইত্যাদি) | ৳0 |

- OpenCode-এর default model হিসেবে DeepSeek V4.1 Flash 1214 set করা থাকবে।
- Sonnet প্রতিদিনের কাজে নয় — output-এ Flash-এর প্রায় ১৮ গুণ দাম।
- Kimi K2.7 Code বিকল্প হিসেবে রাখা, DeepSeek tool-call-এ সমস্যা করলে।
- API key কখনো code/Git-এ commit নয়; Progga intermediary code দেখতে পায়,
  তাই private research এই পথে নয় (Custom PDF code-এর জন্য ঠিক আছে)।
