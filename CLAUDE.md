# CLAUDE.md

本專案的工程慣例、結構、URL 參數契約、CSS 陷阱與維護指引一律以 [AGENTS.md](AGENTS.md) 為準，
此檔不再重複維護。

快速指引：

- 開發：`python3 -m http.server 8080` → `http://localhost:8080`（無建置步驟）
- 測試：`node tests/property/run.mjs`（屬性測試）；`python3 -m unittest discover -s tests`（MND 解析器）
- 不變量與修復記錄：[INVARIANTS.md](INVARIANTS.md)
- OSINT 資料來源與限制：[OSINT.md](OSINT.md)；PWA 離線與版本規則：[PWA.md](PWA.md)
