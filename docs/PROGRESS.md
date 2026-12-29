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
