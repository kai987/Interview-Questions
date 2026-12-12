(() => {
  const data = window.INTERVIEW_DATA || [];
  const searchInput = document.getElementById('searchInput');
  const suggestions = document.getElementById('searchSuggestions');
  const categoryNav = document.getElementById('categoryNav');
  const questionSections = document.getElementById('questionSections');
  const resultSummary = document.getElementById('resultSummary');
  const emptyState = document.getElementById('emptyState');
  const clearSearchButton = document.getElementById('clearSearchButton');
  const questionCount = document.getElementById('questionCount');
  const themeButton = document.getElementById('themeButton');
  const expandAllButton = document.getElementById('expandAllButton');
  const toast = document.getElementById('toast');
  const normalModeButton = document.getElementById('normalModeButton');
  const practiceModeButton = document.getElementById('practiceModeButton');
  const favoriteCount = document.getElementById('favoriteCount');
  const practicedCount = document.getElementById('practicedCount');
  const remainingCount = document.getElementById('remainingCount');
  const readingSizeButtons = [...document.querySelectorAll('[data-reading-size]')];
  const preferences = window.InterviewStorage.preferences;
  const { escapeHtml, highlight, matches, findMatch, matchExcerpt } = window.InterviewSearch;

  let activeCategory = 'all';
  let currentQuery = '';
  let activeSuggestion = -1;
  let speakingId = null;
  let toastTimer = null;
  let allExpanded = false;
  let practiceMode = preferences.getItem('interview-practice-mode') === 'true';
  let scrollActiveCategory = null;
  let scrollTicking = false;

  window.InterviewSearch.getQuery = () => currentQuery;
  const categories = [...new Set(data.map(item => item.category))];
  const favoriteIds = loadIdSet('interview-favorites');
  const practicedIds = loadIdSet('interview-practiced');
  const revealedIds = new Set();

  function loadIdSet(key) {
    let result = new Set();
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || '[]');
      result = new Set(Array.isArray(parsed) ? parsed.map(Number).filter(id => data.some(item => item.id === id)) : []);
    } catch {}
    const field = key === 'interview-favorites' ? 'favorite' : 'practiced';
    for (const item of data) {
      const state = window.InterviewPrivateStore?.getState?.(item.id);
      if (state) state[field] ? result.add(item.id) : result.delete(item.id);
    }
    return result;
  }

  function saveIdSet(key, set) {
    try {
      const stored = JSON.parse(localStorage.getItem(key) || '[]');
      const outside = Array.isArray(stored) ? stored.map(Number).filter(id => !data.some(item => item.id === id)) : [];
      localStorage.setItem(key, JSON.stringify([...new Set([...outside, ...set])]));
    } catch { /* The current action is still sent through the durable sync queue. */ }
  }

  function filteredItems() {
    return data.filter(item => (activeCategory === 'all' || item.category === activeCategory) && matches(item, currentQuery));
  }

  function renderNav() {
    const buttons = [
      `<button class="category-link ${activeCategory === 'all' ? 'is-active' : ''}" data-category="all"><span>すべて</span><span>${data.length}</span></button>`,
      ...categories.map(category => {
        const count = data.filter(item => item.category === category).length;
        const scrollClass = activeCategory === 'all' && scrollActiveCategory === category ? 'is-scroll-active' : '';
        return `<button class="category-link ${activeCategory === category ? 'is-active' : ''} ${scrollClass}" data-category="${escapeHtml(category)}"><span>${escapeHtml(category)}</span><span>${count}</span></button>`;
      })
    ];
    categoryNav.innerHTML = buttons.join('');
  }

  function updateStudyStats() {
    if (favoriteCount) favoriteCount.textContent = favoriteIds.size;
    if (practicedCount) practicedCount.textContent = practicedIds.size;
    if (remainingCount) remainingCount.textContent = Math.max(data.length - practicedIds.size, 0);
  }

  function updatePracticedCard(id) {
    const card = document.getElementById(`q-${id}`);
    const button = card?.querySelector('[data-practiced-id]');
    const practiced = practicedIds.has(id);
    card?.classList.toggle('is-practiced', practiced);
    button?.classList.toggle('is-active', practiced);
    button?.setAttribute('aria-pressed', String(practiced));
    const label = button?.querySelector('.state-button__label');
    const text = practiced ? '練習済み' : '未練習';
    if (label && label.textContent !== text) label.textContent = text;
  }

  function updateModeUI() {
    document.body.classList.toggle('practice-mode', practiceMode);
    normalModeButton?.classList.toggle('is-active', !practiceMode);
    practiceModeButton?.classList.toggle('is-active', practiceMode);
    normalModeButton?.setAttribute('aria-pressed', String(!practiceMode));
    practiceModeButton?.setAttribute('aria-pressed', String(practiceMode));
  }

  function updateSearchResults(items) {
    // Narrowing a search only changes highlights and which cards are present.
    // Keep editors, timers and audio controls mounted on surviving cards.
    const byId = new Map(items.map(item => ['q-' + item.id, item]));
    if (items.some(item => !document.getElementById('q-' + item.id))) return false;
    const highlightText = (element, text) => {
      if (!element) return;
      const html = highlight(text, currentQuery);
      if (element.innerHTML !== html) element.innerHTML = html;
    };
    for (const section of questionSections.querySelectorAll('.category-section')) {
      let count = 0;
      for (const card of section.querySelectorAll('.qa-card')) {
        const item = byId.get(card.id);
        if (!item) {
          card.remove();
          continue;
        }
        count++;
        card.open = true;
        card.classList.remove('show-matched-translation');
        highlightText(card.querySelector('.qa-question strong'), item.question);
        highlightText(card.querySelector('.qa-question small'), item.questionZh);
        highlightText(card.querySelector('.answer-text'), window.InterviewAnswers?.text(item) ?? item.answer);
        card.querySelectorAll('.tag').forEach((tag, index) => highlightText(tag, item.tags[index]));
      }
      if (!count) section.remove();
      else section.querySelector('.category-heading > span').textContent = count + ' questions';
    }
    return true;
  }

  function renderQuestions(searchChanged = false) {
    const items = filteredItems();
    if (!searchChanged || !currentQuery.trim() || !updateSearchResults(items)) renderList(items);
    if (searchChanged) questionSections.dispatchEvent(new Event('interview-search-changed'));
    emptyState.hidden = items.length !== 0;
    questionCount.textContent = data.length;
    resultSummary.textContent = currentQuery || activeCategory !== 'all' ? `${items.length}件の質問が一致しました` : 'すべての質問を表示しています';
    renderNav();
    updateStudyStats();
    updateModeUI();
    requestAnimationFrame(syncScrollCategory);
  }

  function renderList(items) {
    const grouped = categories.map(category => [category, items.filter(item => item.category === category)]).filter(([, categoryItems]) => categoryItems.length);
    questionSections.innerHTML = grouped.map(([category, categoryItems]) => `
      <section class="category-section" id="section-${slugify(category)}" data-category-section="${escapeHtml(category)}">
        <div class="category-heading"><h3>${escapeHtml(category)}</h3><span>${categoryItems.length} questions</span></div>
        <div class="qa-list">${categoryItems.map(item => renderCard(item)).join('')}</div>
      </section>
    `).join('');
  }

  function questionNumber(item) {
    return 'Q' + String(item.number).padStart(2, '0');
  }

  function renderCard(item) {
    const query = currentQuery.trim();
    const favorite = favoriteIds.has(item.id);
    const practiced = practicedIds.has(item.id);
    const revealed = revealedIds.has(item.id);
    const open = query || practiceMode ? 'open' : '';
    return `
      <details class="qa-card ${favorite ? 'is-favorite' : ''} ${practiced ? 'is-practiced' : ''} ${revealed ? 'practice-revealed' : ''}" id="q-${item.id}" ${open}>
        <summary>
          <span class="qa-index">${questionNumber(item)}</span>
          <span class="qa-question"><strong>${highlight(item.question, query)}</strong><small>${highlight(item.questionZh || '', query)}</small></span>
          <span class="qa-state-actions">
            <button class="state-button favorite-button ${favorite ? 'is-active' : ''}" type="button" data-favorite-id="${item.id}" aria-pressed="${favorite}" title="重点問題に追加">
              <span aria-hidden="true">${favorite ? '★' : '☆'}</span><span class="state-button__label">重点</span>
            </button>
            <button class="state-button practiced-button ${practiced ? 'is-active' : ''}" type="button" data-practiced-id="${item.id}" aria-pressed="${practiced}" title="練習済みにする">
              <span aria-hidden="true">✓</span><span class="state-button__label">${practiced ? '練習済み' : '未練習'}</span>
            </button>
          </span>
          <span class="qa-chevron" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></span>
        </summary>
        <div class="practice-reveal">
          <button class="practice-reveal-button" type="button" data-reveal-id="${item.id}">${revealed ? '回答例を隠す' : '回答例を見る'}</button>
        </div>
        <div class="qa-answer">
          <div class="qa-toolbar"><button class="speech-button" type="button" data-speech-id="${item.id}" aria-label="この問答を読み上げる"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12"/></svg><span>音声で練習</span></button><span class="audio-source-note">00:00 / --:--</span><span class="audio-seek-control"><span class="audio-seek-track" aria-hidden="true"></span><input class="audio-seek" type="range" min="0" max="0" step="0.1" value="0" aria-label="音声の再生位置" disabled /></span></div>
          <p class="answer-label">${item.category === '逆質問' ? '逆質問のねらい' : '回答例'}</p>
          <div class="answer-text">${highlight(window.InterviewAnswers?.text(item) || item.answerVariants?.full || item.answer, query)}</div>
          ${(item.tags || []).length ? `<div class="tags">${item.tags.map(tag => `<span class="tag">${highlight(tag, query)}</span>`).join('')}</div>` : ''}
        </div>
      </details>`;
  }

  function slugify(text) { return encodeURIComponent(text).replace(/%/g, '').toLowerCase(); }

  function renderSuggestions() {
    const query = currentQuery.trim();
    if (!query) { suggestions.hidden = true; suggestions.innerHTML = ''; activeSuggestion = -1; return; }
    const candidates = [];
    for (const item of data) {
      const match = findMatch(item, query, window.InterviewAnswers?.selected(item));
      if (!match) continue;
      const index = candidates.length;
      const excerpt = match.field === 'question' || match.field === 'number' || (practiceMode && !revealedIds.has(item.id))
        ? '' : `<span class="suggestion__excerpt">${matchExcerpt(match.text, query)}</span>`;
      candidates.push(`<button class="suggestion" type="button" role="option" data-suggestion-id="${item.id}" aria-selected="${index === activeSuggestion}">
        <span class="suggestion__meta"><span>${questionNumber(item)}</span><span>${escapeHtml(item.category)}</span><span>${escapeHtml(match.label)}で一致</span></span>
        <span class="suggestion__question">${highlight(item.question, query)}</span>${excerpt}</button>`);
      if (candidates.length === 8) break;
    }
    suggestions.innerHTML = candidates.join('') || '<div class="suggestion" aria-disabled="true">一致する質問がありません</div>';
    suggestions.hidden = false;
  }

  function selectSuggestion(id) {
    const item = data.find(entry => entry.id === Number(id));
    if (!item) return;
    const match = findMatch(item, currentQuery, window.InterviewAnswers?.selected(item));
    const card = document.getElementById(`q-${item.id}`);
    if (!card || !match) return;
    activeSuggestion = -1;
    suggestions.hidden = true;
    card.open = true;
    if (match.field === 'translation' && practiceMode) card.classList.add('show-matched-translation');
    if (['answer', 'outline', 'tag'].includes(match.field)) {
      if (practiceMode && !revealedIds.has(item.id)) card.querySelector('[data-reveal-id]')?.click();
      const version = [...card.querySelectorAll('[data-answer-length]')].find(button => button.dataset.answerLength === match.variant);
      if (version) version.click();
      else {
        const view = match.field === 'outline' ? 'outline' : 'full';
        document.querySelector(`[data-toggle-group="answer"][data-toggle-value="${view}"]`)?.click();
      }
    }
    const selectors = { number: '.qa-index', question: '.qa-question strong', translation: '.qa-question small', answer: '.answer-text', outline: '.answer-outline', tag: '.tags' };
    const section = card.querySelector(selectors[match.field]);
    const target = section?.querySelector('mark') || section || card.querySelector('summary');
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function getJapaneseVoice() {
    const voices = window.speechSynthesis?.getVoices?.() || [];
    return voices.find(v => v.lang === 'ja-JP') || voices.find(v => v.lang.startsWith('ja')) || null;
  }

  function stopSpeech() {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel(); speakingId = null;
    document.querySelectorAll('.speech-button').forEach(btn => { btn.classList.remove('is-speaking'); const span = btn.querySelector('span'); if (span) span.textContent = '音声で練習'; });
  }

  function speak(item, button) {
    if (!('speechSynthesis' in window)) { showToast('このブラウザは音声読み上げに対応していません'); return; }
    if (speakingId === item.id) { stopSpeech(); return; }
    stopSpeech();
    const utterance = new SpeechSynthesisUtterance(`質問。${item.question}。回答例。${item.answer}`);
    utterance.lang = 'ja-JP'; utterance.rate = 0.92; utterance.pitch = 1;
    const voice = getJapaneseVoice(); if (voice) utterance.voice = voice;
    speakingId = item.id; button.classList.add('is-speaking'); button.querySelector('span').textContent = '停止';
    utterance.onend = stopSpeech; utterance.onerror = stopSpeech; window.speechSynthesis.speak(utterance);
  }

  function showToast(message) { clearTimeout(toastTimer); toast.textContent = message; toast.classList.add('is-visible'); toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2200); }
  function applyTheme(theme) { document.documentElement.dataset.theme = theme; preferences.setItem('interview-theme', theme); }
  function initTheme() { const saved = preferences.getItem('interview-theme'); if (saved === 'light' || saved === 'dark') return applyTheme(saved); applyTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }

  function applyReadingSize(size, persist = true) {
    const allowed = ['small', 'medium', 'large'];
    const next = allowed.includes(size) ? size : 'medium';
    document.documentElement.dataset.readingSize = next;
    readingSizeButtons.forEach(button => {
      const active = button.dataset.readingSize === next;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (persist) preferences.setItem('interview-reading-size', next);
  }

  function initReadingSize() {
    applyReadingSize(preferences.getItem('interview-reading-size') || 'medium', false);
  }

  function setPracticeMode(enabled) {
    practiceMode = enabled;
    preferences.setItem('interview-practice-mode', String(enabled));
    revealedIds.clear();
    allExpanded = false;
    renderQuestions();
    updateExpandAllButton();
    showToast(enabled ? '面接練習モードに切り替えました' : '通常表示に戻しました');
  }

  function updateExpandAllButton() {
    const icon = expandAllButton.querySelector('svg');
    if (icon) {
      icon.style.transition = 'transform .2s ease';
      icon.style.transform = allExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    }
    expandAllButton.setAttribute('aria-pressed', String(allExpanded));
    expandAllButton.setAttribute('aria-label', allExpanded ? 'すべて閉じる' : 'すべて開く');
    expandAllButton.setAttribute('title', allExpanded ? 'すべて閉じる' : 'すべて開く');
  }

  function syncScrollCategory() {
    scrollTicking = false;
    if (activeCategory !== 'all') return;
    const sections = [...document.querySelectorAll('[data-category-section]')].filter(section => !section.hidden);
    if (!sections.length) {
      if (scrollActiveCategory !== null) { scrollActiveCategory = null; renderNav(); }
      return;
    }
    const anchor = Math.min(window.innerHeight * 0.3, 220);
    let current = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= anchor) current = section;
      else break;
    }
    const category = current?.dataset.categorySection || null;
    if (category !== scrollActiveCategory) {
      scrollActiveCategory = category;
      renderNav();
    }
  }

  function requestScrollSync() {
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(syncScrollCategory);
  }

  function applySearch(event) {
    if (event.isComposing) return;
    const query = searchInput.value;
    if (query && query === currentQuery && activeCategory === 'all') return;
    window.InterviewAudioPlayer?.cancelPending();
    currentQuery = query;
    activeCategory = 'all';
    activeSuggestion = -1;
    scrollActiveCategory = null;
    renderQuestions(true);
    renderSuggestions();
  }
  searchInput.addEventListener('compositionstart', () => { suggestions.hidden = true; });
  searchInput.addEventListener('compositionend', applySearch);
  searchInput.addEventListener('input', applySearch);
  searchInput.addEventListener('focus', () => { activeSuggestion = -1; renderSuggestions(); });
  searchInput.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (suggestions.hidden && ['ArrowDown', 'ArrowUp'].includes(event.key)) renderSuggestions();
    if (suggestions.hidden) return;
    if (event.key === 'Escape') {
      // Dismiss the list without also triggering the search field's native clear.
      event.preventDefault();
      activeSuggestion = -1;
      suggestions.hidden = true;
      return;
    }
    const buttons = [...suggestions.querySelectorAll('[data-suggestion-id]')];
    if (!buttons.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[activeSuggestion]?.setAttribute('aria-selected', 'false');
      if (event.key === 'ArrowDown') activeSuggestion = (activeSuggestion + 1) % buttons.length;
      else activeSuggestion = activeSuggestion <= 0 ? buttons.length - 1 : activeSuggestion - 1;
      buttons[activeSuggestion].setAttribute('aria-selected', 'true');
      buttons[activeSuggestion].scrollIntoView({ block: 'nearest' });
    }
    else if (event.key === 'Enter' && activeSuggestion >= 0) { event.preventDefault(); selectSuggestion(buttons[activeSuggestion].dataset.suggestionId); }
  });

  suggestions.addEventListener('click', event => { const button = event.target.closest('[data-suggestion-id]'); if (button) selectSuggestion(button.dataset.suggestionId); });

  categoryNav.addEventListener('click', event => {
    const button = event.target.closest('[data-category]');
    if (!button) return;
    activeCategory = button.dataset.category;
    scrollActiveCategory = activeCategory === 'all' ? categories[0] : activeCategory;
    currentQuery = ''; searchInput.value = '';
    renderQuestions();
    window.scrollTo({ top: document.getElementById('questions').offsetTop - 110, behavior: 'smooth' });
  });

  questionSections.addEventListener('click', event => {
    const favoriteButton = event.target.closest('[data-favorite-id]');
    if (favoriteButton) {
      event.preventDefault(); event.stopPropagation();
      const id = Number(favoriteButton.dataset.favoriteId);
      favoriteIds.has(id) ? favoriteIds.delete(id) : favoriteIds.add(id);
      saveIdSet('interview-favorites', favoriteIds);
      const favorite = favoriteIds.has(id);
      window.InterviewPrivateStore?.saveState(id, { favorite });
      // Keep the card and its controls mounted to preserve scroll and playback state.
      favoriteButton.closest('.qa-card').classList.toggle('is-favorite', favorite);
      favoriteButton.classList.toggle('is-active', favorite);
      favoriteButton.setAttribute('aria-pressed', String(favorite));
      favoriteButton.querySelector('[aria-hidden="true"]').textContent = favorite ? '★' : '☆';
      updateStudyStats();
      showToast(favorite ? '重点問題に追加しました' : '重点問題から外しました');
      return;
    }

    const practicedButton = event.target.closest('[data-practiced-id]');
    if (practicedButton) {
      event.preventDefault(); event.stopPropagation();
      const id = Number(practicedButton.dataset.practicedId);
      practicedIds.has(id) ? practicedIds.delete(id) : practicedIds.add(id);
      saveIdSet('interview-practiced', practicedIds);
      const practiced = practicedIds.has(id);
      const patch = practiced ? { practiced, last_practiced_at: new Date().toISOString() } : { practiced };
      window.InterviewPrivateStore?.saveState(id, patch);
      window.dispatchEvent(new Event('interview-practiced-changed'));
      updatePracticedCard(id);
      updateStudyStats();
      showToast(practicedIds.has(id) ? '練習済みにしました' : '未練習に戻しました');
      return;
    }

    const revealButton = event.target.closest('[data-reveal-id]');
    if (revealButton) {
      event.preventDefault(); event.stopPropagation();
      const id = Number(revealButton.dataset.revealId);
      const card = document.getElementById(`q-${id}`);
      if (!card) return;
      if (revealedIds.has(id)) revealedIds.delete(id); else revealedIds.add(id);
      card.classList.toggle('practice-revealed', revealedIds.has(id));
      revealButton.textContent = revealedIds.has(id) ? '回答例を隠す' : '回答例を見る';
      return;
    }

    const speechButton = event.target.closest('[data-speech-id]');
    if (speechButton) {
      event.preventDefault(); event.stopPropagation();
      const item = data.find(entry => entry.id === Number(speechButton.dataset.speechId));
      if (item) speak(item, speechButton);
    }
  });

  questionSections.addEventListener('click', event => {
    if (!practiceMode) return;
    const summary = event.target.closest('.qa-card > summary');
    if (summary && !event.target.closest('button')) event.preventDefault();
  });

  window.addEventListener('interview-session-rated', event => {
    practicedIds.add(Number(event.detail.id));
    saveIdSet('interview-practiced', practicedIds);
    updateStudyStats();
    updatePracticedCard(Number(event.detail.id));
  });
  window.addEventListener('interview-session-step', requestScrollSync);
  window.addEventListener('interview-session-start', () => { revealedIds.clear(); renderQuestions(); });

  clearSearchButton.addEventListener('click', () => { searchInput.value = ''; currentQuery = ''; activeCategory = 'all'; scrollActiveCategory = null; renderQuestions(); searchInput.focus(); });
  themeButton.addEventListener('click', () => { const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; applyTheme(next); showToast(next === 'dark' ? '夜間モードに切り替えました' : '昼間モードに切り替えました'); });
  normalModeButton?.addEventListener('click', () => { if (practiceMode) setPracticeMode(false); });
  practiceModeButton?.addEventListener('click', () => { if (!practiceMode) setPracticeMode(true); });
  readingSizeButtons.forEach(button => button.addEventListener('click', () => applyReadingSize(button.dataset.readingSize)));

  expandAllButton.addEventListener('click', () => {
    if (practiceMode) {
      const revealAll = revealedIds.size !== filteredItems().length;
      filteredItems().forEach(item => revealAll ? revealedIds.add(item.id) : revealedIds.delete(item.id));
      renderQuestions();
      showToast(revealAll ? 'すべての回答例を表示しました' : 'すべての回答例を隠しました');
      return;
    }
    allExpanded = !allExpanded;
    document.querySelectorAll('.qa-card').forEach(card => { card.open = allExpanded; });
    updateExpandAllButton();
    showToast(allExpanded ? 'すべての回答を開きました' : 'すべての回答を閉じました');
  });

  document.addEventListener('click', event => { if (!event.target.closest('.search')) suggestions.hidden = true; });
  document.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); searchInput.focus(); searchInput.select(); } });
  window.addEventListener('scroll', requestScrollSync, { passive: true });
  window.addEventListener('resize', requestScrollSync, { passive: true });
  window.addEventListener('beforeunload', stopSpeech);

  initTheme();
  initReadingSize();
  updateModeUI();
  updateExpandAllButton();
  updateStudyStats();
  renderQuestions();
})();
