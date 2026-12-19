'use strict';

/* クイズずかん 銃編
   コア機能＋イラスト（全体像＋部品拡大）。カード・ゲージ・報酬・効果音・読み上げは入れない。 */

const SAVE_KEY = 'quiz-zukan-save-v1';
const SAVE_VERSION = 1;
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
  return { correct: correct };
}

function advance(state, questions, rng) {
  if (!state.answered) return false;
  presentNext(state, questions, rng);
  return true;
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
  return true;
}

/* 旧バージョンや stats だけ壊れた保存データは、進行状況を保って補正する。
   中核（現在の問題・順番・再出題待ち）が壊れている場合は null。 */
function migrateState(state, questions) {
  if (!isValidState(state, questions, { ignoreVersion: true, ignoreStats: true })) return null;
  const ids = new Set(questions.map((q) => q.id));
  state.version = SAVE_VERSION;
  if (!isValidStats(state.stats, ids)) {
    state.stats = { answered: 0, correct: 0, wrong: 0, byId: {} };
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
  const rng = Math.random;
  let questions = [];
  let byId = {};
  let state = null;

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
    if (state && byId[state.currentId]) {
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
  };
}
