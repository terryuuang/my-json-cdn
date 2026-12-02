// 極小屬性測試引擎（零依賴，符合本專案「無建置工具」慣例）
//
// 每個性質以固定亂數種子執行 N 次隨機輸入；失敗時記錄最小反例並印出。
// 沒有花俏的收縮（shrinking），但種子固定 => 反例永遠可重現。

export function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Rand {
  constructor(seed) { this.next = rng(seed); }
  int(min, max) { return Math.floor(this.next() * (max - min + 1)) + min; }
  pick(list) { return list[this.int(0, list.length - 1)]; }
  bool(p = 0.5) { return this.next() < p; }
  // 一般可印字元：ASCII + 空白 + 少量 CJK 與 XML 危險字元。
  // 以 code point 為單位抽取，避免把 emoji 的 surrogate pair 切成半個字元
  // （lone surrogate 會讓 encodeURIComponent 丟 URIError，那是測試樣本的鍋）。
  text(maxLen = 24) {
    const pool = Array.from('abcXYZ019 　\t、。，：；-_|&<>"\'%+[]=()火箭軍機場雷達東部戰區😀');
    let s = '';
    const n = this.int(0, maxLen);
    for (let i = 0; i < n; i++) s += this.pick(pool);
    return s;
  }
  cjk(maxLen = 12) {
    const pool = Array.from('東部戰區南部戰區海軍火箭軍機場雷達飛彈基地陣地演習區域台海空軍陸戰隊');
    let s = '';
    const n = this.int(0, maxLen);
    for (let i = 0; i < n; i++) s += this.pick(pool);
    return s;
  }
  // 保證非空的 CJK（用於「內容必須存在」的情境）
  cjkNonEmpty(min = 1, maxLen = 12) {
    const pool = Array.from('東部戰區南部戰區海軍火箭軍機場雷達飛彈基地陣地演習區域台海空軍陸戰隊');
    let s = '';
    const n = this.int(min, maxLen);
    for (let i = 0; i < n; i++) s += this.pick(pool);
    return s;
  }
}

const state = { passed: 0, failed: 0, failures: [] };

// async 支援：同步/非同步 fn 皆可；逐一 await，失敗樣本立即中止該性質
export async function property(name, { iterations = 200, seed = 20261202 }, fn) {
  const rand = new Rand(seed);
  for (let i = 0; i < iterations; i++) {
    try {
      await fn(rand, i);
    } catch (error) {
      state.failed++;
      state.failures.push({ name, iteration: i, error });
      return;
    }
  }
  state.passed++;
  console.log(`  ✓ ${name} (${iterations} 例)`);
}

// 進階：斷言失敗時自己丟（附上樣本描述）
export function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

export function summary() {
  for (const f of state.failures) {
    console.error(`  ✗ ${f.name} @ iter ${f.iteration}: ${f.error.message}`);
  }
  console.log(`\n${state.passed} 個性質通過，${state.failed} 個反例`);
  return state.failed === 0 ? 0 : 1;
}
