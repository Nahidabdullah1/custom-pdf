# AGENTS.md — Custom PDF-এ কাজের নিয়ম

1. কাজ শুরুর আগে `docs/MASTER_PLAN.md` পড়বে। কিন্তু শুধু ব্যবহারকারী যে step বলবে সেটাই করবে — পুরো plan একবারে নয়।
2. একবারে একটাই ছোট step, বড় পরিবর্তন নয়।
3. প্রতিটা step-এর পর নিজে test/run করে প্রমাণ দেখাবে।
4. Report সবসময় বাংলায়, সহজ ভাষায়।
5. API key বা password কখনো code-এ লিখবে না, Git-এ commit করবে না।
6. ব্যবহারকারী না বললে কোনো feature যোগ করবে না, কোনো file মুছবে না।
7. প্রতিটা step শেষে report chat-এ নয়, `docs/PROGRESS.md`-র শেষে তারিখসহ লিখবে: কী করলে, test-এর ফল, কোনো সমস্যা বা প্রশ্ন থাকলে তা।
8. Report লেখার পর commit করে GitHub-এ push করবে।
9. Push ব্যর্থ হলে থেমে আমাকে বাংলায় জানাবে, জোর করে force push নয়।
10. API key/password কখনো commit করবে না।
11. English-only rule (from 2026-12-31): All app UI text must be English only — no Bangla (or other non-English) strings in the UI. All new repo content (code comments, docs, reports in docs/PROGRESS.md, commit messages) must also be English only. Existing Bangla history in docs is left as-is unless a step explicitly asks to rewrite it.
