# 隱含不變量清單（Invariants）

本檔記錄 ATLAS 地圖中「从未被寫下來、但行為依賴它」的規則。
每條要么附**證明**（為什麼對任意輸入成立），要么附**反例**（實測打破它的輸入）。
可執行驗證見 `tests/property/run.mjs`（`node tests/property/run.mjs`，零依賴、固定種子）。

圖例：✅ 已證明（並由屬性測試泛化保護）｜⚠️ 反例（記錄為已知設計取捨）

---

## A. URL 參數（url_params.js）

**A1. ✅ hash 逐鍵整組覆蓋查詢字串。**
`read()` 的每個鍵值＝ hash 侧的全部值（若 hash 含該鍵），否則查詢字串侧全部值。
*證明*：實作先 `new URLSearchParams(search)` 為底，再對 hash 中每個鍵先 `delete` 後逐值
`append`（同一鍵的 query 值被整組移除，不會新舊混雜）。`getAll()` 語意因此對可重複參數
（`circle=`/`poly=`/`sector=`）保持不變。測試：`URL: read() 永遠是 hash 逐鍵整組覆蓋`。

**A2. ✅ 寫回回到原來那一側（v0.7.6 修復的泛化）。**
來自 hash 的鍵經 `set()` + `commit()` 後仍寫在 hash；被 hash 遮蔽的 query 舊值原樣保留在
`?` 側、且繼續被遮蔽。*證明*：`commit()` 對 hash 做片段層級手術——只重寫被動過的鍵，
其餘片段保留原始文字；查詢字串侧除非該鍵來自 query，否則不碰。
測試：`URL: 被 hash 遮蔽的 query 鍵寫回後仍被遮蔽`。

**A3. ✅ 未動過的 hash 片段逐字保留。**
`#ais=` payload（可達數十萬字元）在任何其他鍵被修改後位元組級不變。
*證明*：commit 以原始字串切分片段、原樣重組，僅替換目標片段；`rawHashValue()` 直接從原始
文字取值，不走 `URLSearchParams` 解碼。`MAX_HASH_LENGTH` 只放棄解析，不改寫內容。
測試：`URL: 未動過的 hash 片段逐字保留`。

**A4. ✅ 任意位元組的 `?`/`#` 都不拋例外。**
*證明*：`URLSearchParams` 構造對任意字串不拋錯；超過長度上限時 `read()` 回傳空集合；
`commit()` 內部 try/catch 退回不寫回。測試：`URL: 任何亂碼 hash/query 都不拋例外`（每次
跑 200 個隨機垃圾字串）。

## B. 圖形顏色（shape_utils.js）

**B1. ✅ `normalizeShapeColor` 值域 ⊆ {null} ∪ `#rrggbb`，且冪等。**
*證明*：輸出只有三個來源——別名表查得的小寫十六進位常量、`#rgb`/`#rrggbb`/裸 hex 經正則
驗證後小寫化、或 null。對合法 `#rrggbb` 輸入，三條規則中命中的那條原樣返回。
測試：`COLOR: normalizeShapeColor 輸出恆為 null 或合法 #rrggbb，且冪等`（300 例隨機垃圾）。

**B2. ✅ 任何無法解析的顏色參數退回預設紅 `#ef4444`。**
這保证 v0.4 的修復：**沒帶顏色參數的舊連結永遠渲染如舊**；帶垃圾顏色的新連結最多退回
預設色，絕不 Crash、絕不透明。測試：`COLOR: 任意垃圾 color=/N_color= 參數都退回預設紅`。

**B3. ✅ 顏色優先序 per-shape > 全域 > 預設紅。**
*證明*：逐圖形解析時依序嘗試 `N_color[i]` → 全域 `color` → 常量；每步都經過 B1 的正規化，
失敗即進入下一档。測試：`COLOR: 每個圖形有唯一 uid 與 colorParam 索引`。

**B4. ✅ `shadeShapeColor` 邊框比填充深（暗色除外→提亮）。**
感知亮度 ≥0.22 時加深、否則提亮，輸出恆為合法 `#rrggbb`（B1 同構證明）。
測試：`COLOR: shadeShapeColor 恆產合法色`。

## C. 參數解析的寬鬆性

**C1. ⚠️ 反例：「垃圾座標永不產生圖形」不成立——parseFloat 語意寬容。**
`#shape=sector&...&start=120,25,abc` 中 `parseFloat('120,25,abc') === 120`，是合法方位角，
圖形照畫。同理 `lat=25abc` 得 25。這是**刻意取捨**：外部系統生成的連結常帶多餘尾巴，
寧可解讀也不整條作廢。真正的反例邊界是 `parseFloat → NaN`，那些輸入恒不產生圖形：
測試：`SHAPE: parseFloat 無法解析的座標/不足頂點永不產生圖形`。

**C2. ⚠️ 反例：經緯度不做範圍檢查。**
`#shape=point&lat=200&lng=999` 會產生圖形（Leaflet 自行拋到畫面外）。若未來要收緊，
改 `pushPoint` 等五個函數加 `Math.abs(lat)<=90` 即可，測試已預留位置。

**C3. ✅ 半徑恒等於 `radius × unitToKm(unit)`；無法辨識的 unit 視同 nm（1.852）。**
*證明*：`unitToKm` 是三分支純函數，預設分支回傳 1.852；所有產生 `radiusKm` 的路徑
（circle/sector/point 預設）均經過它。測試：`SHAPE: 半徑恒等於 radius×unit 換算`（200 例，
含垃圾 unit）。

**C4. ✅ 預設半徑契約：帶座標 50 km、未帶座標 100 km；point 模式未帶 radius 時 50 km。**
`defaultRadiusKm()` 是唯一事實來源（bootstrap 與測試共用）。測試：`RADIUS`、`SHAPE: 單一
point 模式未帶 radius 時恆為 50 km`。

## D. 幾何（geo_shapes.js / shape_utils.js）

**D1. ✅ `calculateDistance` 是偽度量：非負、自距 0、對稱、滿足三角不等式。**
*證明*：atan2 形式 haversine 為初等函數複合，`a ∈ [0,1]`（sin² 和有界性在浮點下仍成立，
`sqrt` 定義域安全）；對稱性由 `sin²((x−y)/2) = sin²((y−x)/2)` 與 cos 交換律得出。
獨立 asin 實作交叉驗證 300 組隨機點對誤差 <1e-6 km。
測試：`GEO: calculateDistance 對稱、自距 0、三角不等式`。

**D2. ✅ 圓形 KML 每個頂點到圓心的實算距離 = 半徑（相對誤差 <1e-6）。**
*證明*：`destinationPoint`（正解）與 `calculateDistance`（反解）是同一球面公式的兩個方向；
兩條獨立程式路徑互相驗證，任何一邊算錯都會炸測試。閉環由首尾重複點保證。
測試：`GEO: 圓形 KML 每個頂點到圓心距離 = 半徑`。

**D3. ✅ 扇形弧上點的方位角落在 [start,end] 順時針區間（跨 0° 正確），端點容忍 1e-6°。**
端點 1e-6° 是浮點進位（`start=339` 反算 `338.99999999999886`），數學上仍在射線上。
測試：`GEO: 扇形弧上點方位角落在 [start,end]`。

## E. KML 匯出

**E1. ✅ 任意輸入產生良構 XML：所有文字節點經 `escapeXml`，無裸 `& < > "`；所有
LinearRing ≥4 點且首尾閉合。**
*證明*：文字一律經五實體轉義（先 `&` 後其他，順序正確故不會二次轉義）；坐標由
`toKmlCoord` 統一格式化，`|lat|≤90, |lng|≤180` 由 (D2) 的路徑保證。獨立良構掃描器驗證
標籤配對 + 文字節點。測試：`KML: 任意文字/幾何匯出的 XML 都良構且閉環`（含 `</description><hack>`
攻擊性樣本）。

**E2. ✅ 每個 `styleUrl` 都有對應 `Style`；空匯出回傳空字串而非壞文件。**
*證明*：Style id 以顏色正規化後哈希生成，與 styleUrl 同一函數同一輸入；`placemarks` 為空
或 `geometry` 非法時提前 return `''`。測試：`KML: 多圖形匯出每個 styleUrl 都有對應 Style`。

## F. 搜尋（search_utils.js — v0.8.0 索引化重構的正確性契約）

**F1. ✅ 索引化搜尋與 v0.8.0 前的逐筆實作輸出逐字相同（結果集、分數、平手順序）。**
這是重構的核心正當性：把舊實作逐字複製進測試當參考實現（oracle），對隨機特徵庫跑隨機
查詢逐筆比對。*論證*：索引只做「預先正規化」，匹配判斷仍由同一個 `fuzzyMatch`/子串語意
完成；分數欄位在建索引時按與舊碼相同的三段式（100/80/50）計算；穩定排序保持插入順序。
測試：`SEARCH: 索引化搜尋與 v0.8.0 前的逐筆實作逐字相同`。

**F2. ✅ 無假陽性：每筆結果至少一個被搜尋欄位正規化後包含正規化查詢。**
測試：`SEARCH: 結果必真匹配、分數不遞增、不超過 maxResults`。

**F3. ✅ 索引快路徑失效（未建索引／陣列身分不符）時自動退回逐筆路徑，輸出與舊碼相同。**
`searchIndex.source === features` 的身分檢查是快取失效的唯一條件——替換 `allFeatures`
陣列必然繞過舊索引。測試：`SEARCH: 索引未建立/非索引陣列時退回逐筆路徑`。

## G. 文字處理（popup 修復的泛化）

**G1. ✅ `escapeHtml` 輸出無裸 `& < > "`，且四實體反轉可逐字還原原文。**
*證明*：替換鏈先 `&` 後 `<>`，生成的 `&amp;` 不会被後續規則再碰；反向逐一反轉恰為逆序列。
測試：`TEXT: escapeHtml 與 DOM 語義等價`（250 例含全 ASCII 危險字元與 emoji）。

**G2. ✅ `cleanText` 輸出無 HTML 實體殘留、已 trim、無連續空白；
`formatDescriptionText` 冪等、無全形空白、無空白行。**
測試：`TEXT: cleanText/formatDescriptionText 輸出無實體殘留`。
⚠️ 附帶記錄：輸入全為空白時兩者回傳空字串——這是合法輸出而非「漏行」，測試已放行。

**G3. ✅ 顯示層名稱轉換（解放軍→共軍）只影響顯示、不碰篩選鍵。**
`toDisplayLayerName` 是純顯示函數；篩選、圖層索引、URL 一律用原名。
測試：`TEXT: toDisplayLayerName 顯示名恆不含「解放軍」`。

**G4. ✅ `buildLayerIndex` 是精確分割：每個點位恰好入一個桶，桶內键與 `getFeatureLayerName`
一致。** *證明*：單一迴圈逐特徵查 `getFeatureLayerName`（恆回傳非空字串，空值退「未分類」）
後 push，無過濾分支。測試：`INDEX: buildLayerIndex 完整不遺漏`。

## H. 資料流

**H1. ✅ 距離篩選 ≡ 對每個特徵跑 haversine 的參考實作；結果集合對半徑單調擴張。**
*證明*：`filterFeaturesByDistance` 的謂詞就是 `d ≤ radius`；`d` 固定時 `{r : d ≤ r}` 對 r
單調。測試：`FILTER: 距離篩選 ≡ 逐一 haversine 判斷，且半徑單調`。

**H2. ✅ popup 在任何視窗尺寸下 `maxWidth ≤ innerWidth`、`minWidth ≤ maxWidth`
（v0.7.4 窄視窗破版修復的泛化）；手機版另加 `maxHeight ≤ innerHeight`。**
*證明*：尺寸取 `Math.min(固定值, innerWidth − 邊距)`，邊距恒正。
測試：`POPUP: 任何視窗下 maxWidth 不超出視窗`（280–2400 px 隨機視窗）。

**H3. ✅ 海底電纜 token：能命中必命中，不能命中必明確回報 unmatched（v0.7.8 修復泛化），
不存在「靜默消失」第三態。**
*證明*：`resolveTokens` 對每個 token 掃全文目錄做正規化子串比對，命中收集、未命中進
`unmatched`，兩集合必恰據其一；呼叫端據 `unmatched.length===0` 與否決定部分開啟或退回全開。
測試：`CABLE: token 若含任一電纜正規化子串必命中`。

**H4. ✅ 顯示文字解析恆有標題；`AI判斷：` 標記一旦出現就從本文分離。**
空輸入退圖形類型標籤，故 `title` 恆非空。測試：`TEXT: parseShapeDisplayText`。
⚠️ 記錄：`AI判斷：` 後繼空字串視為無 AI 內容（不產生空分析區塊）。

## I. 已知不變量違例總表（反例存檔）

| # | 宣稱 | 狀態 | 反例 |
|---|------|------|------|
| C1 | 垃圾座標參數永不產生圖形 | ⚠️ 打破 | `start=120,25,abc` → parseFloat=120，合法方位角 |
| C2 | 所有座標參數在地理範圍內 | ⚠️ 打破 | `lat=200` 照常成圖，Leaflet 拋出畫面 |
| G2a | 格式化後的文字恆非空 | ⚠️ 打破 | 全空白輸入 → `''`（正確行為，宣稱本身過強） |
| D3a | 方位角區間判斷無浮點誤差 | ⚠️ 打破 | start=339 → 反算 338.99999999999886（1e-12 度） |

四條都判定為**可接受的設計取捨**，不修改產品碼；測試斷言已按真實邊界改寫，反例由本檔存檔。

---

## 執行

```bash
node tests/property/run.mjs        # 29 個性質、約 3,500 筆隨機樣本，<2 秒
python3 -m unittest discover -s tests   # MND 解析器（Python 側）
```

新增修復時：先在本檔找對應分類寫出性質，再到 `tests/property/run.mjs` 加 `property(...)`，
保持「每個 property 名稱 ↔ 本檔一條記錄」的對應。
