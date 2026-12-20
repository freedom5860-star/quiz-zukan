'use strict';

/* クイズずかん 銃編
   コア機能＋イラスト（全体像＋部品拡大）＋報酬カード・ゲージ（0.4.0）。
   効果音・読み上げは入れない。カード画像・豆知識は cards.js（開くときに読み込む）。 */

const SAVE_KEY = 'quiz-zukan-save-v1';
const SAVE_VERSION = 2; // 0.4.0で報酬（ゲージ・未開封・所持カード）を追加。旧セーブは移行する
const PAIR_MIN_DISTANCE = 6; // 同じ対象の2問は少なくとも5問あいだに挟む
const RETRY_MIN_OFFSET = 3;  // 間違えた問題は3〜5問あとに再出題
const RETRY_MAX_OFFSET = 5;

/* ---------- 基本ユーティリティ ---------- */

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* {漢字|よみ} を <ruby>漢字<rt>よみ</rt></ruby> に変換する。
   ルビ記法の外側・内側ともHTMLエスケープする。 */
function rubyToHtml(text) {
  const source = String(text);
  const pattern = /\{([^|{}]+)\|([^{}]+)\}/g;
  let html = '';
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    html += escapeHtml(source.slice(lastIndex, match.index));
    html += '<ruby>' + escapeHtml(match[1]) + '<rt>' + escapeHtml(match[2]) + '</rt></ruby>';
    lastIndex = match.index + match[0].length;
  }
  html += escapeHtml(source.slice(lastIndex));
  return html;
}

function shuffle(array, rng) {
  const result = array.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

/* 同じ対象の対になる問題ID。種類 q01〜q20 と部品 q21〜q44 は
   奇数・偶数の組が対。仕組み q45〜q60 に対はない。 */
function pairIdFor(id) {
  const match = /^q(\d+)$/.exec(id);
  if (!match) return null;
  const n = Number(match[1]);
  if (n < 1 || n > 44) return null;
  const pair = n % 2 === 1 ? n + 1 : n - 1;
  return 'q' + String(pair).padStart(2, '0');
}

function questionsById(questions) {
  const map = {};
  questions.forEach((q) => { map[q.id] = q; });
  return map;
}

/* ---------- 出題順 ---------- */

/* 全問を1回ずつ含むシャッフル順を作る。
   同じ対象の2問（対）は PAIR_MIN_DISTANCE 以上離す。
   recentIds は直前に出た問題（周の境界でも離隔を守るため）。 */
function buildRoundQueue(ids, rng, recentIds) {
  const recent = (recentIds || []).slice(-(PAIR_MIN_DISTANCE - 1));
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const remaining = shuffle(ids, rng);
    const result = [];
    let stuck = false;
    while (remaining.length > 0) {
      const windowIds = recent.concat(result).slice(-(PAIR_MIN_DISTANCE - 1));
      const candidates = remaining.filter((id) => {
        if (windowIds.indexOf(id) !== -1) return false;
        const pair = pairIdFor(id);
        return !pair || windowIds.indexOf(pair) === -1;
      });
      if (candidates.length === 0) { stuck = true; break; }
      const picked = candidates[Math.floor(rng() * candidates.length)];
      remaining.splice(remaining.indexOf(picked), 1);
      result.push(picked);
    }
    if (!stuck) return result;
  }
  throw new Error('出題順を作れませんでした');
}

/* 提示済み（recentIds）＋今後の順番（queue）を通して、
   対になる問題同士が PAIR_MIN_DISTANCE 以上離れているか確認する。
   同じ問題の再出題（同一ID）は対象外。 */
function validatePairSeparation(recentIds, queue) {
  const sequence = recentIds.concat(queue);
  const positions = {};
  sequence.forEach((id, index) => {
    if (!positions[id]) positions[id] = [];
    positions[id].push(index);
  });
  for (const id of Object.keys(positions)) {
    const pair = pairIdFor(id);
    if (!pair || !positions[pair]) continue;
    if (id > pair) continue; // 組ごとに1回だけ
    for (const a of positions[id]) {
      for (const b of positions[pair]) {
        if (Math.abs(a - b) < PAIR_MIN_DISTANCE) return false;
      }
    }
  }
  return true;
}

/* ---------- 状態 ---------- */

function createState(questions, rng) {
  const ids = questions.map((q) => q.id);
  const queue = buildRoundQueue(ids, rng, []);
  const state = {
    version: SAVE_VERSION,
    queue: queue,
    currentId: null,
    choiceOrder: [0, 1, 2, 3],
    answered: false,
    selectedIndex: null, // 選択肢の元の番号
    retryQueue: [],      // 再出題待ち {id, offset}
    recentIds: [],       // 直近に出した問題（現在を含む）
    round: 1,
    stats: { answered: 0, correct: 0, wrong: 0, byId: {} },
    rewards: { gun: createReward() },
  };
  presentNext(state, questions, rng);
  return state;
}

/* 通常出題として今出してよい問題か。
   - 直近5問に出た問題・その対は出さない（離隔条件）
   - 再出題待ちの問題そのものと、その対は出さない
     （対を今出すと、3〜5問あとの再出題と近くなってしまうため） */
function isEligibleNormal(state, id) {
  const recentWindow = state.recentIds.slice(-(PAIR_MIN_DISTANCE - 1));
  if (recentWindow.indexOf(id) !== -1) return false;
  const pair = pairIdFor(id);
  if (pair && recentWindow.indexOf(pair) !== -1) return false;
  for (const entry of state.retryQueue) {
    if (entry.id === id) return false;
    if (pair && entry.id === pair) return false;
  }
  return true;
}

function findEligibleNormalIndex(state) {
  for (let i = 0; i < state.queue.length; i += 1) {
    if (isEligibleNormal(state, state.queue[i])) return i;
  }
  return -1;
}

/* 次の周を queue の後ろへつなぐ。今 queue に残っている問題と
   再出題待ちの問題は除く（残っている分と再出題分がその周の出題になる）。 */
function appendNextRound(state, questions, rng) {
  const excluded = new Set(state.queue.concat(state.retryQueue.map((e) => e.id)));
  const ids = questions.map((q) => q.id).filter((id) => !excluded.has(id));
  const projected = state.recentIds.concat(state.queue);
  state.queue = state.queue.concat(buildRoundQueue(ids, rng, projected));
  state.round += 1;
}

function presentNext(state, questions, rng) {
  let chosenId = null;
  let chosenRetry = null;

  const dueNow = state.retryQueue
    .filter((entry) => entry.latest <= 1 || entry.target <= 1)
    .sort((a, b) => (a.latest - b.latest) || (a.target - b.target));

  if (dueNow.length > 0) {
    chosenRetry = dueNow[0];
  } else {
    let index = findEligibleNormalIndex(state);
    if (index === -1) {
      appendNextRound(state, questions, rng);
      index = findEligibleNormalIndex(state);
    }
    if (index !== -1) {
      chosenId = state.queue.splice(index, 1)[0];
    } else if (state.retryQueue.length > 0) {
      // 出せる通常問題がない場合の最終手段（通常は起きない）
      chosenRetry = state.retryQueue.slice().sort((a, b) => a.earliest - b.earliest)[0];
    } else {
      throw new Error('出題できる問題がありません');
    }
  }

  if (chosenRetry) {
    chosenId = chosenRetry.id;
    state.retryQueue = state.retryQueue.filter((entry) => entry !== chosenRetry);
  }
  // この1問分、残りの再出題待ちを近づける
  state.retryQueue.forEach((entry) => {
    entry.earliest -= 1;
    entry.latest -= 1;
    entry.target -= 1;
  });

  state.currentId = chosenId;
  state.choiceOrder = shuffle([0, 1, 2, 3], rng);
  state.answered = false;
  state.selectedIndex = null;
  state.recentIds.push(state.currentId);
  if (state.recentIds.length > 30) {
    state.recentIds = state.recentIds.slice(-30);
  }
}

/* 間違えた問題を3〜5問あとに再出題する待ち行列へ入れる。
   複数が同時に待っていても、期限の早い順に出すことで全て窓内に収める。 */
function scheduleRetry(state, questions, rng) {
  const target = RETRY_MIN_OFFSET + Math.floor(rng() * (RETRY_MAX_OFFSET - RETRY_MIN_OFFSET + 1));
  state.retryQueue.push({
    id: state.currentId,
    earliest: RETRY_MIN_OFFSET,
    latest: RETRY_MAX_OFFSET,
    target: target,
  });
  return target;
}

function answerCurrent(state, questions, selectedIndex, rng) {
  if (state.answered) return null;
  const byId = questionsById(questions);
  const question = byId[state.currentId];
  if (!question) throw new Error('現在の問題が見つかりません: ' + state.currentId);
  const correct = selectedIndex === question.answerIndex;
  state.answered = true;
  state.selectedIndex = selectedIndex;
  state.stats.answered += 1;
  if (correct) state.stats.correct += 1; else state.stats.wrong += 1;
  if (!state.stats.byId[state.currentId]) {
    state.stats.byId[state.currentId] = { seen: 0, correct: 0, wrong: 0, lastResult: null };
  }
  const record = state.stats.byId[state.currentId];
  record.seen += 1;
  if (correct) record.correct += 1; else record.wrong += 1;
  record.lastResult = correct ? 'correct' : 'wrong';
  if (!correct) scheduleRetry(state, questions, rng);
  // ゲージ加算は回答確定時に1回だけ。answered済みなら冒頭で null を返すため、
  // 再表示・再開・二重タップで二重加算しない。不正解は±0。
  const gaugeResult = correct
    ? applyGauge(state, GAUGE_CORRECT)
    : { gauge: rewardOf(state).gauge, packs: rewardOf(state).packs, packsGained: 0 };
  return {
    correct: correct,
    gauge: gaugeResult.gauge,
    packs: gaugeResult.packs,
    packsGained: gaugeResult.packsGained,
  };
}

function advance(state, questions, rng) {
  if (!state.answered) return false;
  presentNext(state, questions, rng);
  return true;
}


/* ---------- 報酬カード・ゲージ（0.4.0） ---------- */

/* テーマ別に報酬を持つ。テーマが1つの間も構造はテーマ別にしておく。 */
const CURRENT_THEME = 'gun';
const GAUGE_MAX = 10;       // 満タンで未開封カード1枚分
const GAUGE_CORRECT = 2;    // 正解+2、不正解±0（2026-12-20決定）
const GAUGE_DUPLICATE = 1;  // 重複カードは一律ゲージ+1（レア度で変えない）

/* 抽選の重み: レア度配分18/9/3を確率として使う（2026-12-20決定をSPECへ明記）。
   まずレア度を ノーマル60%／レア30%／スーパーレア10% で決め、
   そのレア度の中では各カード均等。1枚あたりは
   ノーマル各約3.33%・レア各約3.33%・スーパーレア各約3.33%で、実は全30枚が等確率になる。 */
const RARITY_WEIGHTS = [
  { rarity: 'normal', weight: 0.6 },
  { rarity: 'rare', weight: 0.3 },
  { rarity: 'super', weight: 0.1 },
];

/* カードのIDとレア度だけをここに持つ（抽選・セーブ検証用）。
   名前・豆知識・画像は cards.js。両者の一致は自動テストで照合する。 */
const CARD_CATALOG = [
  ['c01', 'rare'], ['c02', 'normal'], ['c03', 'normal'], ['c04', 'super'],
  ['c05', 'rare'], ['c06', 'normal'], ['c07', 'normal'], ['c08', 'normal'],
  ['c09', 'normal'], ['c10', 'super'], ['c11', 'rare'], ['c12', 'normal'],
  ['c13', 'rare'], ['c14', 'normal'], ['c15', 'normal'], ['c16', 'rare'],
  ['c17', 'normal'], ['c18', 'normal'], ['c19', 'rare'], ['c20', 'normal'],
  ['c21', 'normal'], ['c22', 'rare'], ['c23', 'normal'], ['c24', 'normal'],
  ['c25', 'super'], ['c26', 'rare'], ['c27', 'normal'], ['c28', 'rare'],
  ['c29', 'normal'], ['c30', 'normal'],
].map(([id, rarity]) => ({ id: id, rarity: rarity }));
const CARD_IDS = new Set(CARD_CATALOG.map((c) => c.id));

function createReward() {
  return { gauge: 0, packs: 0, owned: [] };
}

function rewardOf(state, theme) {
  const key = theme || CURRENT_THEME;
  if (!state.rewards || typeof state.rewards !== 'object') state.rewards = {};
  if (!state.rewards[key]) state.rewards[key] = createReward();
  return state.rewards[key];
}

/* ゲージへ加算する。満タンを超えた分は繰り越し、満タンごとに未開封+1（上限なし）。 */
function applyGauge(state, delta, theme) {
  const reward = rewardOf(state, theme);
  const total = reward.gauge + delta;
  const packsGained = Math.floor(total / GAUGE_MAX);
  reward.gauge = total - packsGained * GAUGE_MAX;
  reward.packs += packsGained;
  return { gauge: reward.gauge, packs: reward.packs, packsGained: packsGained };
}

function drawCardId(rng) {
  const roll = rng();
  let rarity = RARITY_WEIGHTS[RARITY_WEIGHTS.length - 1].rarity;
  let cumulative = 0;
  for (const entry of RARITY_WEIGHTS) {
    cumulative += entry.weight;
    if (roll < cumulative) { rarity = entry.rarity; break; }
  }
  const pool = CARD_CATALOG.filter((c) => c.rarity === rarity);
  const index = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
  return pool[index];
}

/* 未開封を1枚開ける。抽選・所持追加（重複ならゲージ+1）までをここで確定し、
   呼び出し側はすぐ保存する。演出の途中で閉じても失われず、二重にも開かない。
   未開封がなければ null。 */
function openPack(state, rng, theme) {
  const reward = rewardOf(state, theme);
  if (reward.packs <= 0) return null;
  reward.packs -= 1;
  const drawn = drawCardId(rng);
  const duplicate = reward.owned.indexOf(drawn.id) !== -1;
  let packsGained = 0;
  if (duplicate) {
    packsGained = applyGauge(state, GAUGE_DUPLICATE, theme).packsGained;
  } else {
    reward.owned.push(drawn.id);
  }
  return {
    cardId: drawn.id,
    rarity: drawn.rarity,
    duplicate: duplicate,
    gauge: reward.gauge,
    packs: reward.packs,
    packsGained: packsGained,
  };
}

function isValidReward(reward) {
  if (!reward || typeof reward !== 'object' || Array.isArray(reward)) return false;
  if (!Number.isInteger(reward.gauge) || reward.gauge < 0 || reward.gauge >= GAUGE_MAX) return false;
  if (!Number.isSafeInteger(reward.packs) || reward.packs < 0) return false; // 未開封に上限なし（仕様）
  if (!Array.isArray(reward.owned) || reward.owned.length > CARD_CATALOG.length) return false;
  if (!reward.owned.every((id) => CARD_IDS.has(id))) return false;
  if (new Set(reward.owned).size !== reward.owned.length) return false;
  return true;
}

function isValidRewards(rewards) {
  if (!rewards || typeof rewards !== 'object' || Array.isArray(rewards)) return false;
  return Object.keys(rewards).every((theme) => isValidReward(rewards[theme]));
}

/* ---------- セーブ ---------- */

function serializeState(state) {
  return JSON.stringify(state);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isValidStats(stats, ids) {
  if (!stats || typeof stats !== 'object') return false;
  if (!isNonNegativeInteger(stats.answered)) return false;
  if (!isNonNegativeInteger(stats.correct)) return false;
  if (!isNonNegativeInteger(stats.wrong)) return false;
  if (!stats.byId || typeof stats.byId !== 'object' || Array.isArray(stats.byId)) return false;
  return Object.keys(stats.byId).every((id) => {
    const record = stats.byId[id];
    return ids.has(id) && record && typeof record === 'object'
      && isNonNegativeInteger(record.seen)
      && isNonNegativeInteger(record.correct)
      && isNonNegativeInteger(record.wrong)
      && (record.lastResult === null || record.lastResult === 'correct' || record.lastResult === 'wrong');
  });
}

function isValidState(state, questions, options) {
  const opts = options || {};
  if (!state || typeof state !== 'object') return false;
  if (!opts.ignoreVersion && state.version !== SAVE_VERSION) return false;
  const ids = new Set(questions.map((q) => q.id));
  if (!ids.has(state.currentId)) return false;
  if (!Array.isArray(state.queue) || state.queue.length > questions.length * 3) return false;
  if (!state.queue.every((id) => ids.has(id))) return false;
  if (!Array.isArray(state.choiceOrder) || state.choiceOrder.length !== 4) return false;
  if (state.choiceOrder.slice().sort().join(',') !== '0,1,2,3') return false;
  if (typeof state.answered !== 'boolean') return false;
  if (state.answered) {
    if (!Number.isInteger(state.selectedIndex) || state.selectedIndex < 0 || state.selectedIndex > 3) return false;
  } else if (state.selectedIndex !== null) {
    return false;
  }
  if (!Array.isArray(state.retryQueue) || state.retryQueue.length > questions.length) return false;
  if (!state.retryQueue.every((e) => e && ids.has(e.id)
    && Number.isInteger(e.earliest) && e.earliest >= -questions.length && e.earliest <= RETRY_MAX_OFFSET
    && Number.isInteger(e.latest) && e.latest >= -questions.length && e.latest <= RETRY_MAX_OFFSET
    && Number.isInteger(e.target) && e.target >= -questions.length && e.target <= RETRY_MAX_OFFSET
    && e.earliest <= e.latest)) return false;
  if (!Array.isArray(state.recentIds) || state.recentIds.length > 60) return false;
  if (!state.recentIds.every((id) => ids.has(id))) return false;
  if (!Number.isInteger(state.round) || state.round < 1) return false;
  if (!opts.ignoreStats && !isValidStats(state.stats, ids)) return false;
  if (!opts.ignoreRewards && !isValidRewards(state.rewards)) return false;
  return true;
}

/* 旧バージョンや stats だけ壊れた保存データは、進行状況を保って補正する。
   中核（現在の問題・順番・再出題待ち）が壊れている場合は null。 */
function migrateState(state, questions) {
  if (!isValidState(state, questions, { ignoreVersion: true, ignoreStats: true, ignoreRewards: true })) return null;
  const ids = new Set(questions.map((q) => q.id));
  state.version = SAVE_VERSION;
  if (!isValidStats(state.stats, ids)) {
    state.stats = { answered: 0, correct: 0, wrong: 0, byId: {} };
  }
  // 0.3.x以前のセーブには報酬がない。クイズ進行を保ったまま報酬だけ初期化する。
  // 報酬だけ壊れている場合も、クイズ進行は失わず報酬だけ初期化する。
  if (!isValidRewards(state.rewards)) {
    state.rewards = { gun: createReward() };
  } else if (!state.rewards[CURRENT_THEME]) {
    state.rewards[CURRENT_THEME] = createReward();
  }
  return state;
}

function deserializeState(json, questions) {
  try {
    const state = JSON.parse(json);
    if (isValidState(state, questions)) return state;
    return migrateState(state, questions);
  } catch (error) {
    return null;
  }
}

/* 保存できたら true。storage が null・例外の場合は false（呼び出し側で知らせる）。 */
function saveToStorage(storage, state) {
  if (!storage) return false;
  try {
    storage.setItem(SAVE_KEY, serializeState(state));
    return true;
  } catch (error) {
    return false;
  }
}

function loadFromStorage(storage, questions, rng) {
  let json = null;
  if (storage) {
    try {
      json = storage.getItem(SAVE_KEY);
    } catch (error) {
      json = null;
    }
  }
  const restored = json ? deserializeState(json, questions) : null;
  return restored || createState(questions, rng);
}

/* ---------- イラスト表示 ---------- */

const ZOOM_SCALE = 2.6;

/* 部品拡大: focus（画像内の%座標）が拡大枠の中央に来る配置を返す。
   拡大画像の幅は枠幅の ZOOM_SCALE 倍。 */
function computeZoomLayout(containerWidth, containerHeight, naturalWidth, naturalHeight, focus) {
  const width = containerWidth * ZOOM_SCALE;
  const height = naturalWidth > 0 ? width * naturalHeight / naturalWidth : width;
  return {
    width: width,
    height: height,
    left: containerWidth / 2 - (focus.x / 100) * width,
    top: containerHeight / 2 - (focus.y / 100) * height,
  };
}

/* 全体像のリング: object-fit: contain の余白を除いた表示矩形の中で
   focus（画像内の%座標）がリング中心に来る配置を返す。 */
function computeRingLayout(containerWidth, containerHeight, naturalWidth, naturalHeight, focus) {
  const scale = Math.min(containerWidth / naturalWidth, containerHeight / naturalHeight);
  const dw = naturalWidth * scale;
  const dh = naturalHeight * scale;
  return {
    left: (containerWidth - dw) / 2 + (focus.x / 100) * dw,
    top: (containerHeight - dh) / 2 + (focus.y / 100) * dh,
  };
}

/* 回答後のイラスト縮小判定。
   全体（解説・「つぎへ」含む）が画面高さに収まる場合は縮めない。
   収まらない場合だけ、はみ出す分を全体像と拡大図で分け合って縮める。
   下限まで縮めても収まらない場合は下限で止め、スクロールを許容する。 */
const FIT_MAIN_MIN_HEIGHT = 64;
const FIT_ZOOM_MIN_HEIGHT = 84;
const FIT_BOTTOM_MARGIN = 8; // 「つぎへ」の下に確保する余白（スクロール回避を優先し小さめ）
function computeFitShrink(totalHeight, viewportHeight, mainHeight, zoomHeight) {
  const overflow = totalHeight - viewportHeight;
  if (overflow <= 0) return { mainHeight: mainHeight, zoomHeight: zoomHeight, shrunk: 0 };
  const mainRoom = Math.max(0, mainHeight - FIT_MAIN_MIN_HEIGHT);
  const zoomRoom = zoomHeight > 0 ? Math.max(0, zoomHeight - FIT_ZOOM_MIN_HEIGHT) : 0;
  const room = mainRoom + zoomRoom;
  if (room <= 0) return { mainHeight: mainHeight, zoomHeight: zoomHeight, shrunk: 0 };
  const shrink = Math.min(overflow, room);
  const mainShrink = shrink * mainRoom / room;
  const zoomShrink = shrink - mainShrink;
  return {
    mainHeight: mainHeight - mainShrink,
    zoomHeight: zoomHeight > 0 ? zoomHeight - zoomShrink : zoomHeight,
    shrunk: shrink,
  };
}

/* ---------- ブラウザ表示 ---------- */

function initApp() {
  const illustrationImg = document.getElementById('illustration-img');
  const focusRing = document.getElementById('focus-ring');
  const zoomEl = document.getElementById('illustration-zoom');
  const zoomImg = document.getElementById('illustration-zoom-img');
  const questionEl = document.getElementById('question');
  const questionIdEl = document.getElementById('question-id');
  const choicesEl = document.getElementById('choices');
  const feedbackEl = document.getElementById('feedback');
  const nextButton = document.getElementById('next');
  const phoneEl = document.getElementById('phone');
  const saveWarningEl = document.getElementById('save-warning');
  const gaugeLineEl = document.getElementById('gauge-line');
  const cardButtonEl = document.getElementById('card-button');
  const cardBadgeEl = document.getElementById('card-badge');
  const quizScreenEl = document.getElementById('screen-quiz');
  const cardsScreenEl = document.getElementById('screen-cards');
  const cardsBackEl = document.getElementById('cards-back');
  const packButtonEl = document.getElementById('pack-button');
  const packCountEl = document.getElementById('pack-count');
  const cardsMessageEl = document.getElementById('cards-message');
  const cardGridEl = document.getElementById('card-grid');
  const cardsProgressTextEl = document.getElementById('cards-progress-text');
  const cardsProgressFillEl = document.getElementById('cards-progress-fill');
  const detailOverlayEl = document.getElementById('detail-overlay');
  const detailFlipEl = document.getElementById('detail-flip');
  const detailFrontEl = document.getElementById('detail-front');
  const detailBackEl = document.getElementById('detail-back');
  const detailCloseEl = document.getElementById('detail-close');
  const stageOverlayEl = document.getElementById('stage-overlay');
  const stageMessageEl = document.getElementById('stage-message');
  const stageSubEl = document.getElementById('stage-sub');
  const stageFlipEl = document.getElementById('stage-flip');
  const stageSealedEl = document.getElementById('stage-sealed');
  const stageRevealedEl = document.getElementById('stage-revealed');
  const stageCloseEl = document.getElementById('stage-close');
  const stageAgainEl = document.getElementById('stage-again');
  const rng = Math.random;
  const reducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let questions = [];
  let byId = {};
  let state = null;
  let cardsData = null;        // cards.js 読み込み後に30枚分が入る
  let cardsLoadPromise = null;
  let opening = false;         // 開封演出中（連打・二重開封防止）
  let openingTimer = null;     // 開封演出のタイマー（途中で閉じたら止める）
  let gaugeTimer = null;
  let lastFocusEl = null;      // オーバーレイを閉じたときに戻すフォーカス

  function getStorage() {
    try {
      return window.localStorage;
    } catch (error) {
      return null;
    }
  }

  function persist() {
    const saved = saveToStorage(getStorage(), state);
    if (saveWarningEl) saveWarningEl.hidden = saved;
    return saved;
  }

  /* ヘッダーのゲージ線と未開封バッジ。displayGauge を渡すと演出用に
     実際のゲージより遅れて表示できる（満タン→リセット、重複チップ到着時など）。 */
  function renderHeader(displayGauge, displayPacks) {
    if (!state) return;
    const reward = rewardOf(state);
    const gauge = displayGauge === undefined ? reward.gauge : displayGauge;
    const packs = displayPacks === undefined ? reward.packs : displayPacks;
    if (gaugeLineEl) {
      gaugeLineEl.style.width = (gauge / GAUGE_MAX * 100) + '%';
      gaugeLineEl.setAttribute('aria-valuenow', String(gauge));
    }
    if (cardBadgeEl) {
      cardBadgeEl.textContent = String(packs);
      cardBadgeEl.hidden = packs <= 0;
    }
    if (cardButtonEl) {
      cardButtonEl.setAttribute('aria-label',
        packs > 0 ? 'カード、あけていないカードが' + packs + 'まい' : 'カード');
    }
  }

  /* 満タンになったとき: まず線を全幅まで伸ばしてから、リセット後の実値へ戻す */
  function animateGaugeFull() {
    if (!state) return;
    const reward = rewardOf(state);
    renderHeader(GAUGE_MAX, reward.packs);
    if (gaugeTimer) clearTimeout(gaugeTimer);
    gaugeTimer = setTimeout(() => { gaugeTimer = null; renderHeader(); }, reducedMotion ? 60 : 700);
  }

  function renderIllustration(question) {
    const images = (typeof window !== 'undefined' && window.QUIZ_IMAGES) || {};
    const src = images[question.image] || '';
    // altは答えを漏らさない汎用文にする。拡大時は注目箇所の案内を足す
    illustrationImg.alt = (question.focus && question.focus.zoom)
      ? 'もんだいの え。オレンジの わと かくだいした ところを みて こたえてね'
      : 'もんだいの え';
    illustrationImg.hidden = !src;
    illustrationImg.onerror = () => {
      illustrationImg.hidden = true;
      if (focusRing) focusRing.hidden = true;
      if (zoomEl) zoomEl.hidden = true;
    };
    if (src && illustrationImg.getAttribute('src') !== src) illustrationImg.src = src;
    const focus = question.focus;
    const showZoom = !!(focus && focus.zoom && src);
    if (focusRing) {
      focusRing.hidden = !showZoom;
      if (showZoom) {
        // object-fit: contain の余白を除いた実際の表示矩形に対して位置決めする
        const applyRing = () => {
          if (!illustrationImg.clientWidth || !illustrationImg.naturalWidth) return;
          const pos = computeRingLayout(
            illustrationImg.clientWidth, illustrationImg.clientHeight,
            illustrationImg.naturalWidth, illustrationImg.naturalHeight, focus);
          focusRing.style.left = pos.left + 'px';
          focusRing.style.top = pos.top + 'px';
        };
        // 画像差し替え直後は旧画像の寸法で計算しないよう、読み込み完了時にも合わせ直す
        illustrationImg.onload = applyRing;
        if (illustrationImg.complete && illustrationImg.naturalWidth > 0) applyRing();
      }
    }
    if (zoomEl) {
      zoomEl.hidden = !showZoom;
      if (showZoom) {
        if (zoomImg.getAttribute('src') !== src) zoomImg.src = src;
        const applyZoom = () => {
          const layout = computeZoomLayout(
            zoomEl.clientWidth, zoomEl.clientHeight,
            zoomImg.naturalWidth, zoomImg.naturalHeight, focus);
          zoomImg.style.width = layout.width + 'px';
          zoomImg.style.left = layout.left + 'px';
          zoomImg.style.top = layout.top + 'px';
        };
        zoomImg.onerror = () => { zoomEl.hidden = true; };
        zoomImg.onload = applyZoom;
        if (zoomImg.complete && zoomImg.naturalWidth > 0) applyZoom();
      }
    }
  }

  /* 回答後、全体が画面に収まらないときだけイラストを必要な分だけ縮める */
  function fitIllustration() {
    illustrationImg.style.maxHeight = '';
    if (zoomEl) zoomEl.style.height = '';
    if (!state || !state.answered) return;
    const mainHeight = illustrationImg.getBoundingClientRect().height;
    const zoomHeight = zoomEl && !zoomEl.hidden ? zoomEl.getBoundingClientRect().height : 0;
    if (!mainHeight) return;
    // 保存失敗の警告文が「つぎへ」の後ろに出ている場合は、その下端まで含める
    const bottomEl = saveWarningEl && !saveWarningEl.hidden ? saveWarningEl : nextButton;
    const totalHeight = bottomEl.getBoundingClientRect().bottom + window.scrollY + FIT_BOTTOM_MARGIN;
    const viewportHeight = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    const fit = computeFitShrink(totalHeight, viewportHeight, mainHeight, zoomHeight);
    if (fit.shrunk <= 0) return;
    illustrationImg.style.maxHeight = fit.mainHeight + 'px';
    if (zoomHeight > 0) zoomEl.style.height = fit.zoomHeight + 'px';
  }

  function render(focusTarget) {
    renderHeader();
    const question = byId[state.currentId];
    // 答えた後は拡大図が縮むため、先に状態クラスを付けてから配置を計算する
    if (phoneEl) phoneEl.classList.toggle('answered', !!state.answered);
    renderIllustration(question);
    questionEl.innerHTML = rubyToHtml(question.question);
    if (questionIdEl) questionIdEl.textContent = question.id;
    choicesEl.innerHTML = '';
    state.choiceOrder.forEach((originalIndex) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'choice';
      let marker = '';
      if (state.answered && originalIndex === question.answerIndex) marker = '○ ';
      if (state.answered && originalIndex === state.selectedIndex && originalIndex !== question.answerIndex) marker = '× ';
      button.innerHTML = escapeHtml(marker) + rubyToHtml(question.choices[originalIndex]);
      if (state.answered) {
        button.disabled = true;
        if (originalIndex === question.answerIndex) button.classList.add('correct');
        if (originalIndex === state.selectedIndex && originalIndex !== question.answerIndex) {
          button.classList.add('wrong');
        }
        if (originalIndex !== question.answerIndex && originalIndex !== state.selectedIndex) {
          button.classList.add('dim');
        }
      }
      button.addEventListener('click', () => {
        const result = answerCurrent(state, questions, originalIndex, rng);
        if (result) {
          persist();
          render('next');
          if (result.packsGained > 0) animateGaugeFull();
        }
      });
      choicesEl.appendChild(button);
    });

    if (state.answered) {
      const correct = state.selectedIndex === question.answerIndex;
      const head = correct
        ? '○ せいかい。'
        : '× こたえは ' + question.choices[question.answerIndex] + '。';
      feedbackEl.innerHTML = '<span class="mark">' + rubyToHtml(head) + '</span>' + rubyToHtml(question.explanation);
      feedbackEl.classList.toggle('wrong', !correct);
      feedbackEl.hidden = false;
      nextButton.hidden = false;
    } else {
      feedbackEl.innerHTML = '';
      feedbackEl.hidden = true;
      nextButton.hidden = true;
    }
    fitIllustration();
    renderIllustration(question);
    // 画像読み込み前は高さを測れないため、読み込み完了時にもう一度判定する
    if (state.answered && !illustrationImg.complete) {
      illustrationImg.addEventListener('load', () => {
        fitIllustration();
        renderIllustration(question);
      }, { once: true });
    }
    if (focusTarget === 'next' && !nextButton.hidden) nextButton.focus();
    if (focusTarget === 'question') questionEl.focus();
  }

  // 画面回転・幅変更でもリングと拡大位置を合わせ直す
  window.addEventListener('resize', () => {
    if (state && byId[state.currentId] && quizScreenEl && !quizScreenEl.hidden) {
      fitIllustration();
      renderIllustration(byId[state.currentId]);
    }
  });

  nextButton.addEventListener('click', () => {
    if (advance(state, questions, rng)) {
      persist();
      render('question');
    }
  });


  /* ---------- カード一覧・詳細・開封 ---------- */

  const RARITY_LABEL = { normal: 'ノーマル', rare: 'レア', super: 'スーパーレア' };
  const RARITY_STARS = { normal: '★☆☆', rare: '★★☆', super: '★★★' };

  /* cards.js（約770KB）はカードを開くときに読み込む。クイズの初回表示を重くしないため。
     service worker が事前にキャッシュするのでオフラインでも開ける。 */
  function loadCardsData() {
    if (cardsData) return Promise.resolve(cardsData);
    if (cardsLoadPromise) return cardsLoadPromise;
    cardsLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'cards.js';
      script.onload = () => {
        if (window.QUIZ_CARDS && window.QUIZ_CARDS.length === CARD_CATALOG.length) {
          cardsData = window.QUIZ_CARDS;
          resolve(cardsData);
        } else {
          cardsLoadPromise = null;
          reject(new Error('cards.js: データが不正'));
        }
      };
      script.onerror = () => {
        cardsLoadPromise = null;
        script.remove();
        reject(new Error('cards.js: 読み込み失敗'));
      };
      document.head.appendChild(script);
    });
    return cardsLoadPromise;
  }

  function cardById(id) {
    return cardsData ? cardsData.find((c) => c.id === id) : null;
  }

  function sparksHtml() {
    return '<span class="card-spark" style="left:6px;top:4px" aria-hidden="true">✦</span>'
      + '<span class="card-spark" style="right:8px;top:26px;animation-delay:.5s" aria-hidden="true">✦</span>'
      + '<span class="card-spark" style="left:12px;bottom:34px;animation-delay:1s" aria-hidden="true">✦</span>'
      + '<span class="card-spark" style="right:6px;bottom:6px;animation-delay:.25s" aria-hidden="true">✦</span>';
  }

  /* カード表面。detail=true のとき読み・種類も出す（一覧では名前・星・レア度だけ） */
  function cardFrontHtml(card, detail) {
    return '<div class="card r-' + card.rarity + '">'
      + (card.rarity === 'super' ? sparksHtml() : '')
      + '<div class="card-window"><img src="' + card.image + '" alt=""></div>'
      + '<div class="card-name">' + rubyToHtml(card.name) + '</div>'
      + (detail ? '<div class="card-reading">' + escapeHtml(card.reading) + '</div>' : '')
      + '<div class="card-stars" aria-hidden="true">' + RARITY_STARS[card.rarity] + '</div>'
      + '<div class="card-rarity">' + RARITY_LABEL[card.rarity] + '</div>'
      + (detail ? '<div class="card-type">' + escapeHtml(card.type) + '</div>' : '')
      + '</div>';
  }

  /* カード裏面（豆知識） */
  function cardBackHtml(card) {
    return '<div class="card-back' + (card.rarity === 'super' ? ' r-super-back' : '') + '">'
      + '<div class="card-back-logo" aria-hidden="true">?</div>'
      + '<div class="card-back-title">クイズずかん</div>'
      + '<div class="card-stars" aria-hidden="true">' + RARITY_STARS[card.rarity] + '</div>'
      + '<div class="card-trivia"><b>' + rubyToHtml(card.name) + '</b>'
      + '<div class="card-reading">' + escapeHtml(card.reading) + '／' + escapeHtml(card.type) + '</div>'
      + escapeHtml(card.trivia) + '</div>'
      + '</div>';
  }

  /* 未開封カード（裏面で揺れる。レア度で光り方が変わる） */
  function sealedHtml(rarity) {
    const glow = rarity === 'super' ? ' glow-super' : rarity === 'rare' ? ' glow-rare' : '';
    return '<div class="card-back sealed' + glow + '" id="sealed-card" role="button" tabindex="0"'
      + ' aria-label="あけていないカード。タップしてあける">'
      + '<div class="card-back-logo" aria-hidden="true">?</div>'
      + '<div class="card-back-title">クイズずかん</div>'
      + '<div>タップして あける</div>'
      + '</div>';
  }

  function renderCards() {
    if (!state || !cardsData) return;
    const reward = rewardOf(state);
    const owned = new Set(reward.owned);
    cardsProgressTextEl.textContent = 'あつめた カード ' + owned.size + '／' + cardsData.length + 'まい';
    cardsProgressFillEl.style.width = (owned.size / cardsData.length * 100) + '%';
    packButtonEl.hidden = reward.packs <= 0;
    packCountEl.textContent = 'あけていない カードが ' + reward.packs + 'まい';
    cardGridEl.innerHTML = '';
    cardsData.forEach((card) => {
      if (owned.has(card.id)) {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'card-tile';
        tile.setAttribute('aria-label',
          card.name.replace(/\{([^|{}]+)\|[^{}]+\}/g, '$1') + '、' + RARITY_LABEL[card.rarity]);
        tile.innerHTML = cardFrontHtml(card, false);
        tile.addEventListener('click', () => openDetail(card, tile));
        cardGridEl.appendChild(tile);
      } else {
        const tile = document.createElement('div');
        tile.className = 'card-tile locked';
        tile.setAttribute('aria-label', 'まだのカード、' + RARITY_LABEL[card.rarity]);
        tile.innerHTML = '<div class="card"><div class="card-window"><img src="' + card.image + '" alt=""></div>'
          + '<div class="card-name">？？？</div>'
          + '<div class="card-stars" aria-hidden="true">' + RARITY_STARS[card.rarity] + '</div>'
          + '<div class="card-rarity">' + RARITY_LABEL[card.rarity] + '</div></div>';
        cardGridEl.appendChild(tile);
      }
    });
  }

  function showCards() {
    if (!state) return;
    quizScreenEl.hidden = true;
    cardsScreenEl.hidden = false;
    if (phoneEl) phoneEl.classList.remove('answered');
    cardsMessageEl.hidden = true;
    window.scrollTo(0, 0);
    loadCardsData()
      .then(() => { renderCards(); cardsBackEl.focus(); })
      .catch(() => {
        cardsMessageEl.textContent = 'カードを よみこめませんでした。でんぱの ある ところで、もういちど ためしてね。';
        cardsMessageEl.hidden = false;
        cardsBackEl.focus();
      });
  }

  function showQuiz() {
    cardsScreenEl.hidden = true;
    quizScreenEl.hidden = false;
    render();
    if (cardButtonEl) cardButtonEl.focus();
  }

  /* 詳細: タップ（Enter/Space）で裏返し。ドラッグはしない */
  function openDetail(card, fromEl) {
    lastFocusEl = fromEl || null;
    detailFrontEl.innerHTML = cardFrontHtml(card, true);
    detailBackEl.innerHTML = cardBackHtml(card);
    detailFlipEl.classList.remove('flipped');
    detailFlipEl.setAttribute('aria-pressed', 'false');
    detailOverlayEl.hidden = false;
    detailCloseEl.focus();
  }

  function toggleDetailFlip() {
    const flipped = detailFlipEl.classList.toggle('flipped');
    detailFlipEl.setAttribute('aria-pressed', String(flipped));
  }

  function isFocusableVisible(el) {
    return !!el && !el.hidden && !(el.closest && el.closest('[hidden]'));
  }

  function closeDetail() {
    detailOverlayEl.hidden = true;
    if (isFocusableVisible(lastFocusEl)) lastFocusEl.focus();
    else if (cardsBackEl) cardsBackEl.focus();
  }

  function burstParticles(count, chars) {
    if (reducedMotion) return;
    const rect = stageFlipEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const colors = ['#e6aa00', '#e65a00', '#7fb2d9', '#fff3d6'];
    for (let i = 0; i < count; i += 1) {
      const particle = document.createElement('span');
      particle.className = 'card-particle';
      particle.textContent = chars[i % chars.length];
      particle.style.left = cx + 'px';
      particle.style.top = cy + 'px';
      const angle = Math.random() * Math.PI * 2;
      const distance = 90 + Math.random() * 110;
      particle.style.setProperty('--dx', Math.cos(angle) * distance + 'px');
      particle.style.setProperty('--dy', (Math.sin(angle) * distance - 30) + 'px');
      particle.style.color = colors[i % colors.length];
      document.body.appendChild(particle);
      setTimeout(() => particle.remove(), 950);
    }
  }

  /* 重複カードの「ゲージ+1」チップをヘッダーのゲージ線へ飛ばす */
  function flyGaugeChip(done) {
    if (reducedMotion) { done(); return; }
    const chip = document.createElement('span');
    chip.className = 'gauge-chip';
    chip.textContent = 'ゲージ +1';
    const cardRect = stageFlipEl.getBoundingClientRect();
    chip.style.left = (cardRect.left + cardRect.width / 2 - 45) + 'px';
    chip.style.top = (cardRect.bottom + 8) + 'px';
    document.body.appendChild(chip);
    const gaugeRect = gaugeLineEl.getBoundingClientRect();
    const headerRect = document.getElementById('app-header').getBoundingClientRect();
    requestAnimationFrame(() => {
      chip.style.left = (headerRect.left + 24) + 'px';
      chip.style.top = (gaugeRect.top - 30) + 'px';
      chip.style.opacity = '0.15';
      chip.style.transform = 'scale(.6)';
    });
    setTimeout(() => { chip.remove(); done(); }, 750);
  }

  /* 未開封を1枚開ける。抽選と保存は先に確定し、演出はその後。
     演出の途中で閉じてもカード・ゲージは失われない。 */
  function startOpening(fromEl) {
    if (opening || !state || !cardsData) return;
    const gaugeBefore = rewardOf(state).gauge;
    const rewardBefore = JSON.parse(JSON.stringify(rewardOf(state)));
    const result = openPack(state, rng);
    if (!result) return;
    if (!persist()) {
      // 保存できないまま演出すると、再読み込みで抽選結果が失われ未開封が復活する。
      // 開封を取り消して未開封のままにし、知らせる。
      state.rewards[CURRENT_THEME] = rewardBefore;
      renderHeader();
      renderCards();
      cardsMessageEl.textContent = 'ほぞんできなかったので、カードは あけていません。あきようりょうを たしかめて、もういちど ためしてね。';
      cardsMessageEl.hidden = false;
      return;
    }
    opening = true;
    lastFocusEl = fromEl || lastFocusEl;
    const card = cardById(result.cardId);
    // 重複のゲージ+1はチップが届くまで線に反映しない。それ以外は即時反映
    if (result.duplicate) renderHeader(gaugeBefore, result.packs);
    else renderHeader();
    renderCards();

    stageMessageEl.textContent = 'タップして あけよう！';
    stageSubEl.textContent = '';
    stageCloseEl.hidden = false; // 演出の途中でも閉じられる（結果は保存済み）
    stageAgainEl.hidden = true;
    stageFlipEl.classList.remove('flipped');
    stageSealedEl.innerHTML = sealedHtml(result.rarity);
    stageRevealedEl.innerHTML = cardFrontHtml(card, true);
    const oldRays = stageOverlayEl.querySelector('.stage-rays');
    if (oldRays) oldRays.remove();
    stageOverlayEl.hidden = false;

    const sealedEl = document.getElementById('sealed-card');
    sealedEl.focus();
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      stageFlipEl.classList.add('flipped');
      if (result.rarity === 'super' && !reducedMotion) {
        const rays = document.createElement('div');
        rays.className = 'stage-rays';
        rays.setAttribute('aria-hidden', 'true');
        stageOverlayEl.querySelector('.overlay-box').prepend(rays);
      }
      burstParticles(
        result.rarity === 'super' ? 26 : result.rarity === 'rare' ? 14 : 6,
        result.rarity === 'super' ? ['✦', '★', '✧'] : ['✦', '・']);
      stageMessageEl.textContent = result.duplicate
        ? 'もっている カードでした'
        : result.rarity === 'super' ? 'スーパーレア！'
          : result.rarity === 'rare' ? 'レア カード！' : 'あたらしい カード！';
      stageSubEl.textContent = card.name.replace(/\{([^|{}]+)\|[^{}]+\}/g, '$1')
        + '（' + RARITY_LABEL[result.rarity] + '）';
      const finish = () => {
        opening = false;
        openingTimer = null;
        if (stageOverlayEl.hidden) return; // 途中で閉じていたらフォーカスを奪わない
        stageAgainEl.hidden = rewardOf(state).packs <= 0;
        stageCloseEl.hidden = false;
        stageCloseEl.focus();
      };
      openingTimer = setTimeout(() => {
        if (!result.duplicate) { finish(); return; }
        stageSubEl.textContent = 'ゲージ +1 になるよ';
        flyGaugeChip(() => {
          if (result.packsGained > 0) animateGaugeFull();
          else renderHeader();
          finish();
        });
      }, reducedMotion ? 60 : 750);
    };
    sealedEl.addEventListener('click', reveal);
    sealedEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); reveal(); }
    });
  }

  function closeStage() {
    // 開封結果は演出前に保存済みなので、演出の途中でも閉じてよい
    if (openingTimer) { clearTimeout(openingTimer); openingTimer = null; }
    opening = false;
    stageOverlayEl.hidden = true;
    renderHeader();
    renderCards();
    if (isFocusableVisible(packButtonEl)) packButtonEl.focus();
    else if (isFocusableVisible(lastFocusEl)) lastFocusEl.focus();
    else cardsBackEl.focus();
  }

  if (cardButtonEl) cardButtonEl.addEventListener('click', showCards);
  if (cardsBackEl) cardsBackEl.addEventListener('click', showQuiz);
  if (packButtonEl) packButtonEl.addEventListener('click', () => startOpening(packButtonEl));
  if (detailFlipEl) {
    detailFlipEl.addEventListener('click', toggleDetailFlip);
    detailFlipEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleDetailFlip(); }
    });
  }
  if (detailCloseEl) detailCloseEl.addEventListener('click', closeDetail);
  if (stageCloseEl) stageCloseEl.addEventListener('click', closeStage);
  if (stageAgainEl) stageAgainEl.addEventListener('click', () => startOpening(null));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!detailOverlayEl.hidden) closeDetail();
      else if (!stageOverlayEl.hidden) closeStage();
      return;
    }
    if (event.key !== 'Tab') return;
    // aria-modal のダイアログ表示中は、Tabで背後へ出ないようにする
    const overlay = !detailOverlayEl.hidden ? detailOverlayEl
      : !stageOverlayEl.hidden ? stageOverlayEl : null;
    if (!overlay) return;
    const focusables = Array.from(overlay.querySelectorAll(
      'button:not([hidden]), [tabindex="0"]')).filter(isFocusableVisible);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    } else if (!overlay.contains(document.activeElement)) {
      event.preventDefault(); first.focus();
    }
  });

  fetch('questions.json')
    .then((response) => {
      if (!response.ok) throw new Error('questions.json: ' + response.status);
      return response.json();
    })
    .then((data) => {
      questions = data;
      byId = questionsById(questions);
      state = loadFromStorage(getStorage(), questions, rng);
      persist();
      render();
    })
    .catch(() => {
      questionEl.textContent = 'もんだいを よみこめませんでした。';
    });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SAVE_KEY,
    PAIR_MIN_DISTANCE,
    escapeHtml,
    rubyToHtml,
    shuffle,
    pairIdFor,
    buildRoundQueue,
    validatePairSeparation,
    createState,
    answerCurrent,
    advance,
    serializeState,
    deserializeState,
    isValidState,
    saveToStorage,
    loadFromStorage,
    computeZoomLayout,
    computeRingLayout,
    computeFitShrink,
    FIT_MAIN_MIN_HEIGHT,
    FIT_ZOOM_MIN_HEIGHT,
    FIT_BOTTOM_MARGIN,
    ZOOM_SCALE,
    SAVE_VERSION,
    CURRENT_THEME,
    GAUGE_MAX,
    GAUGE_CORRECT,
    GAUGE_DUPLICATE,
    RARITY_WEIGHTS,
    CARD_CATALOG,
    createReward,
    rewardOf,
    applyGauge,
    drawCardId,
    openPack,
    isValidReward,
    isValidRewards,
  };
}
