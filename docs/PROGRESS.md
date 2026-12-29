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
