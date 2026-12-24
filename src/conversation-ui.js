(() => {
  const byId = id => document.getElementById(id);
  const conversationWorkspace = byId('conversation-workspace');
  const missionsWorkspace = byId('mission-workspace');
  const conversationsNav = byId('conversations-nav');
  const missionsNav = byId('missions-nav');
  const list = byId('conversation-list');
  const search = byId('conversation-search');
  const listEmpty = byId('conversation-list-empty');
  const activeTab = byId('active-conversations-tab');
  const archivedTab = byId('archived-conversations-tab');
  const archiveAction = byId('archive-conversation');
  const createButton = byId('new-conversation');
  const title = byId('thread-title');
  const renameButton = byId('rename-conversation');
  const renameForm = byId('conversation-rename');
  const renameInput = byId('conversation-name');
  const renameSave = renameForm.querySelector('button[type="submit"]');
  const renameError = byId('rename-error');
  const target = byId('thread-target');
  const log = byId('conversation-log');
  const content = byId('thread-content');
  const newReplyAction = byId('new-reply-action');
  const jumpToReply = byId('jump-to-reply');
  const empty = byId('thread-empty');
  const transcript = byId('transcript');
  const status = byId('thread-state');
  const refreshStatus = byId('conversation-refresh-status');
  const errorBox = byId('conversation-error');
  const form = byId('conversation-form');
  const input = byId('conversation-input');
  const sendButton = byId('conversation-send');
  const stopButton = byId('stop-conversation-reply');
  const tabFallback = new Map();
  let selectedId;
  let selected = null;
  let renderedId;
  let renderedCount = 0;
  const missionRefs = new Map();
  let listKey;
  let threads = [];
  let showingArchived = false;
  activeTab.setAttribute('aria-selected', 'true');
  archivedTab.setAttribute('aria-selected', 'false');
  let loadVersion = 0;
  let busy = false;
  const stopping = new Set();
  const sendErrors = new Map();

  const conversationHash = id => `#conversation/${encodeURIComponent(id)}`;
  const draftKey = id => `steve.conversation.draft/${encodeURIComponent(id ?? '')}`;
  const attemptKey = id => `steve.conversation.send/${encodeURIComponent(id ?? '')}`;
  function tabValue(key) {
    if (tabFallback.has(key)) return tabFallback.get(key);
    try { return sessionStorage.getItem(key) ?? ''; }
    catch { return ''; }
  }
  function saveTabValue(key, value) {
    try {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
      tabFallback.delete(key);
    } catch {
      tabFallback.set(key, value);
    }
  }
  const draft = id => tabValue(draftKey(id));
  const saveDraft = (id, value) => saveTabValue(draftKey(id), value);
  function sendAttempt(id, value) {
    const key = attemptKey(id);
    let pending;
    try { pending = JSON.parse(tabValue(key) || 'null'); } catch { /* A corrupt attempt can be replaced. */ }
    if (pending?.value === value) return pending;
    const productQuestions = (selected?.missions ?? [])
      .filter(mission => mission.productQuestionId && missionRefs.has(mission.id)).slice(0, 100)
      .map(mission => ({ missionId: mission.id, questionId: mission.productQuestionId }));
    if (!globalThis.crypto?.randomUUID) return { id, productQuestions };
    const attempt = { value, id: id ?? globalThis.crypto.randomUUID(), requestId: globalThis.crypto.randomUUID(), productQuestions };
    saveTabValue(key, JSON.stringify(attempt));
    return attempt;
  }
  async function api(url, payload) {
    const options = { signal: requestSignal() };
    if (payload !== undefined) Object.assign(options, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const response = await fetch(url, options);
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error ?? 'The factory could not complete this request.'), {
      status: response.status
    });
    return value;
  }

  function updateControls() {
    const blocked = selected?.status === 'blocked';
    const pending = ['working', 'waiting-provider'].includes(selected?.status);
    stopButton.hidden = !pending;
    stopButton.disabled = stopping.has(selectedId) || selected?.cancelRequested === true;
    input.disabled = blocked;
    sendButton.disabled = busy || blocked || Boolean(selectedId && !selected) || pending;
  }

  function renderError(message, failure, canRetry = false) {
    const key = JSON.stringify([message, failure, canRetry]);
    if (errorBox.dataset.renderKey === key) return;
    errorBox.dataset.renderKey = key;
    errorBox.replaceChildren();
    if (!message) return;
    add(errorBox, 'p', message);
    if (failure) {
      const details = providerRejection(failure) ?? { heading: 'Model execution details', failure };
      renderProviderDetails(errorBox, details);
    }
    if (canRetry) {
      const id = selectedId;
      const button = add(errorBox, 'button', 'Retry reply');
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await api(`/api/conversations/${encodeURIComponent(id)}/retry`, {});
          if (id === selectedId) await load();
        } catch (error) {
          if (id === selectedId) renderError(error.message, failure, true);
        } finally { button.disabled = false; }
      });
    }
  }

  function linkEnd(text, start) {
    let depth = 0;
    for (let index = start; index < text.length; index++) {
      const character = text[index];
      if (character === ')' && depth === 0) return index;
      if (character === '(') depth++;
      if (character === ')') depth--;
      if (/\s/.test(character)) break;
    }
  }

  function bareLink(text, start) {
    const delimiters = { '(': ')', '[': ']', '{': '}' };
    const open = [];
    const citation = /\[[^\[\]\n]+\]\(/y;
    const closingQuote = text[start - 1] === "'" && /'[.,;:!?]*(?=$|[\s<>{}()\[\]"`“”‘’])/y;
    let end = start;
    for (; end < text.length; end++) {
      const character = text[end];
      if (/[\s<>\x60"“”‘’]/.test(character)) break;
      if (closingQuote && character === "'") {
        closingQuote.lastIndex = end;
        if (closingQuote.test(text)) break;
      }
      if (character === '[') {
        citation.lastIndex = end;
        if (citation.test(text)) break;
      }
      if (delimiters[character]) open.push(delimiters[character]);
      else if (')]}'.includes(character)) {
        if (open.pop() !== character) break;
      }
    }
    return text.slice(start, end).replace(/[.,;:!?]+$/, '');
  }

  function renderReply(parent, text) {
    const inline = /\x60([^\x60\n]+)\x60|\[([^\[\]\n]+)\]\(|(?<![\w@])(https?:\/\/)/gi;
    let offset = 0;
    let match;
    while ((match = inline.exec(text))) {
      if (match.index < offset) continue;
      if (match[3]) {
        const candidate = bareLink(text, match.index);
        const url = externalUrl(candidate);
        if (!url) continue;
        parent.append(text.slice(offset, match.index));
        externalLink(parent, candidate, url);
        offset = match.index + candidate.length;
        inline.lastIndex = offset;
        continue;
      }
      const start = match.index + match[0].length;
      const end = match[1] ? start : linkEnd(text, start);
      if (end === undefined) continue;
      parent.append(text.slice(offset, match.index));
      if (match[1]) add(parent, 'code', match[1]);
      else {
        const url = externalUrl(text.slice(start, end));
        if (url) externalLink(parent, match[2], url);
        else parent.append(text.slice(match.index, end + 1));
      }
      offset = match[1] ? end : end + 1;
      inline.lastIndex = offset;
    }
    parent.append(text.slice(offset));
  }

  function renderConversationError(thread) {
    const sendError = thread?.status === 'blocked' ? undefined : sendErrors.get(selectedId);
    renderError(sendError ?? thread?.error?.message, sendError ? undefined : thread?.error?.failure,
      ['failed', 'interrupted'].includes(thread?.status));
  }

  function renderLogLink(thread = threads.find(item => item.id === selectedId)) {
    log.hidden = !thread?.logAvailable;
    if (!log.hidden) log.href = `/api/conversations/${encodeURIComponent(thread.id)}/log`;
    else log.removeAttribute('href');
  }
  const nearLatestMessage = () => content.scrollHeight - content.scrollTop - content.clientHeight < 120;
  function showLatestMessage() {
    content.scrollTop = content.scrollHeight;
    newReplyAction.hidden = true;
  }
  content.addEventListener('scroll', () => {
    if (nearLatestMessage()) newReplyAction.hidden = true;
  }, { passive: true });
  jumpToReply.addEventListener('click', () => {
    showLatestMessage();
    const latest = transcript.lastElementChild;
    if (!latest) return;
    latest.tabIndex = -1;
    latest.focus({ preventScroll: true });
  });

  function renderConversation(thread) {
    const nearBottom = nearLatestMessage();
    const changedThread = renderedId !== thread?.id;
    selected = thread;
    title.textContent = thread?.title ?? (selectedId ? 'Loading conversation…' : 'Product Owner');
    renameButton.hidden = !thread || !renameForm.hidden;
    archiveAction.hidden = !thread;
    archiveAction.textContent = thread?.archived ? 'Unarchive conversation' : 'Archive conversation';
    target.hidden = !thread?.target?.repository;
    target.textContent = thread?.target ? `${thread.target.repository} · ${thread.target.base}` : '';
    renderLogLink(thread ?? undefined);
    if (thread?.status === 'working' && thread.cancelRequested) status.textContent = 'Stopping the reply…';
    else if (thread?.providerRetryAt && ['working', 'waiting-provider'].includes(thread.status)) {
      status.textContent = `Provider rate limit. Will retry at ${new Date(thread.providerRetryAt).toLocaleTimeString()}.`;
    } else status.textContent = thread?.status === 'working' ? 'Product Owner is working…' : '';
    empty.hidden = Boolean(thread?.messages.length);
    renderConversationError(thread);
    updateControls();
    if (changedThread || renderedCount > (thread?.messages.length ?? 0)) {
      renderedId = thread?.id;
      transcript.replaceChildren();
      missionRefs.clear();
      renderedCount = 0;
    }
    const newMessages = thread?.messages.slice(renderedCount) ?? [];
    for (const message of newMessages) {
      const item = add(transcript, 'li');
      item.className = 'message';
      item.dataset.role = message.role === 'Human' ? 'human' : 'product-owner';
      if (message.role !== 'Human') {
        const marker = add(item, 'span', 'PO');
        marker.className = 'message-marker';
        marker.setAttribute('aria-hidden', 'true');
      }
      const body = add(item, 'div');
      body.className = 'message-body';
      add(body, 'h3', message.role === 'Human' ? 'You' : 'Product Owner');
      if (message.role === 'Human') add(body, 'p', message.text);
      else renderReply(add(body, 'p'), message.text);
      if (message.missionId) {
        const reference = add(body, 'div');
        reference.className = 'mission-reference';
        const link = add(reference, 'a', 'Open commissioned mission');
        link.href = `#mission-${encodeURIComponent(message.missionId)}`;
        const badge = add(reference, 'span');
        badge.className = 'badge';
        const question = add(reference, 'p');
        question.className = 'mission-question';
        question.hidden = true;
        if (!missionRefs.has(message.missionId)) missionRefs.set(message.missionId, []);
        missionRefs.get(message.missionId).push({ link, badge, question });
      }
      renderedCount++;
    }
    for (const mission of thread?.missions ?? []) {
      const label = mission.status === 'awaiting-review' ? 'Awaiting review' : mission.status;
      const references = missionRefs.get(mission.id) ?? [];
      for (const { link, badge, question } of references) {
        if (mission.objective && mission.objective !== link.textContent) link.textContent = mission.objective;
        if (label !== badge.textContent) badge.textContent = label;
        badge.dataset.status = mission.status;
        const visibleQuestion = question === references.at(-1).question ? mission.productQuestion : undefined;
        question.textContent = visibleQuestion ?? '';
        question.hidden = !visibleQuestion;
      }
    }
    if (changedThread || nearBottom) showLatestMessage();
    else if (newMessages.some(message => message.role === 'Product Owner')) newReplyAction.hidden = false;
  }

  function renderList() {
    const query = search.value.trim().toLowerCase();
    const terms = query ? query.split(/\s+/) : [];
    const matches = threads.filter(thread => {
      const text = [thread.title, thread.target?.repository, thread.target?.base].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    const key = JSON.stringify([selectedId, Boolean(query), matches.map(({ id, title, status }) => [id, title, status])]);
    if (listKey === key) return;
    listKey = key;
    const active = document.activeElement;
    const focusedHref = list.contains(active) ? active.getAttribute('href') : undefined;
    list.replaceChildren();
    listEmpty.textContent = query ? 'No conversations match your search.' : showingArchived ? 'No archived conversations.' : 'No conversations yet.';
    listEmpty.hidden = matches.length > 0;
    for (const thread of matches) {
      const link = add(list, 'a', thread.title);
      link.href = conversationHash(thread.id);
      if (thread.id === selectedId) link.setAttribute('aria-current', 'page');
      if (thread.status === 'working') add(link, 'small', 'Product Owner is working');
      else if (thread.status === 'waiting-provider') add(link, 'small', 'Waiting for the provider');
      else if (['failed', 'interrupted', 'blocked'].includes(thread.status)) add(link, 'small', 'Needs attention');
      if (link.getAttribute('href') === focusedHref) link.focus({ preventScroll: true });
    }
  }

  async function load() {
    const version = ++loadVersion;
    const id = selectedId;
    const messages = selected?.id === id ? selected.messages : [];
    const offset = messages.length;
    const [summaryResult, threadResult] = await Promise.allSettled([
      api(`/api/conversations${showingArchived ? '?archived=true' : ''}`), id ? api(`/api/conversations/${encodeURIComponent(id)}${offset ? '?after=' + offset : ''}`) : null
    ]);
    if (version !== loadVersion || conversationWorkspace.hidden) return;
    if (summaryResult.status === 'fulfilled') {
      threads = summaryResult.value;
      renderList();
    }
    let message = '';
    if (threadResult.status === 'fulfilled' && (!offset || threadResult.value?.after === offset)) {
      const thread = threadResult.value;
      const history = thread?.messages?.length ? [...messages, ...thread.messages] : messages;
      renderConversation(offset ? { ...thread, messages: history } : thread);
    } else {
      const summary = summaryResult.status === 'fulfilled' ? threads.find(thread => thread.id === id) : undefined;
      if (summary && selected?.id === id) selected = { ...selected, logAvailable: summary.logAvailable };
      renderLogLink(summary ?? selected ?? undefined);
      const failure = threadResult.reason;
      message = failure?.status ? failure.message : 'Live conversation updates are unavailable. Retrying…';
    }
    if (!message && summaryResult.status === 'rejected') message = 'The conversation list could not refresh. Retrying…';
    setRefreshStatus(refreshStatus, message);
  }

  async function setArchiveView(archived) {
    showingArchived = archived;
    activeTab.setAttribute('aria-selected', String(!showingArchived));
    archivedTab.setAttribute('aria-selected', String(showingArchived));
    listEmpty.textContent = showingArchived ? 'No archived conversations.' : 'No conversations yet.';
    listKey = undefined;
    await load();
  }
  activeTab.addEventListener('click', () => setArchiveView(false));
  archivedTab.addEventListener('click', () => setArchiveView(true));
  archiveAction.addEventListener('click', async () => {
    if (!selectedId || !selected) return;
    const id = selectedId;
    await api(`/api/conversations/${encodeURIComponent(id)}/${selected.archived ? 'unarchive' : 'archive'}`, {});
    if (selectedId === id) {
      select(null);
      location.hash = '#conversations';
    }
    listKey = undefined;
    await load();
  });

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    input.value = draft(id);
    renameForm.hidden = true;
    renameError.textContent = '';
    renderConversation(null);
  }

  async function route() {
    const hash = location.hash;
    const showMissions = hash === '#missions' || hash.startsWith('#mission-');
    conversationWorkspace.hidden = showMissions;
    missionsWorkspace.hidden = !showMissions;
    const active = showMissions ? missionsNav : conversationsNav;
    const inactive = showMissions ? conversationsNav : missionsNav;
    active.setAttribute('aria-current', 'page');
    inactive.removeAttribute('aria-current');
    setMissionLink(hash);
    if (showMissions) {
      try { await refresh(); }
      catch (error) { byId('error').textContent = error.message; }
    } else {
      let id;
      try { id = hash.startsWith('#conversation/') ? decodeURIComponent(hash.slice('#conversation/'.length)) : null; }
      catch { id = null; }
      select(id);
      await load();
    }
  }

  createButton.addEventListener('click', () => {
    select(null);
    location.hash = '#conversations';
    input.focus();
  });
  search.addEventListener('input', renderList);

  function closeRename() {
    renameForm.hidden = true;
    renameError.textContent = '';
    renameButton.hidden = !selected;
    renameButton.focus();
  }
  renameButton.addEventListener('click', () => {
    renameInput.value = selected.title;
    renameForm.hidden = false;
    renameButton.hidden = true;
    renameInput.focus();
    renameInput.select();
  });
  byId('cancel-rename').addEventListener('click', closeRename);
  renameForm.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) closeRename();
  });
  renameForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!selectedId || renameSave.disabled) return;
    const id = selectedId;
    renameSave.disabled = true;
    renameError.textContent = '';
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}/title`, { title: renameInput.value });
      if (id === selectedId) {
        closeRename();
        await load();
      }
    } catch (error) {
      if (id === selectedId) renameError.textContent = error.message;
    } finally { renameSave.disabled = false; }
  });

  stopButton.addEventListener('click', async () => {
    const id = selectedId;
    if (!id || stopButton.disabled) return;
    stopping.add(id);
    updateControls();
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}/cancel`, {});
      if (id === selectedId) await load();
    } catch (error) {
      if (id === selectedId) renderError(error.message);
    } finally {
      stopping.delete(id);
      updateControls();
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || sendButton.disabled || !input.value.trim()) return;
    const originId = selectedId;
    const value = input.value;
    busy = true;
    sendErrors.delete(originId);
    renderError('');
    updateControls();
    try {
      const attempt = sendAttempt(originId, value);
      const id = originId ?? (await api('/api/conversations', { id: attempt.id })).id;
      const { requestId, productQuestions } = attempt;
      await api(`/api/conversations/${encodeURIComponent(id)}/messages`, { text: value, requestId, productQuestions });
      saveTabValue(attemptKey(originId), '');
      if (draft(originId) === value) saveDraft(originId, '');
      if (selectedId === originId) {
        if (input.value === value) input.value = '';
        if (!originId) {
          if (input.value) {
            saveDraft(id, input.value);
            saveDraft(originId, '');
          }
          input.value = '';
          location.hash = conversationHash(id);
        } else await load();
      }
    } catch (error) {
      sendErrors.set(originId, error.message);
      if (selectedId === originId) renderConversationError(selected);
    } finally {
      busy = false;
      updateControls();
    }
  });

  input.addEventListener('input', () => saveDraft(selectedId, input.value));
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  window.addEventListener('hashchange', route);
  void route();
  pollVisibleWorkspace(conversationWorkspace, load, refreshStatus, 'Live conversation updates are unavailable. Retrying…');
  pollVisibleWorkspace(missionsWorkspace, () => refresh({ reuseLookup: true }), missionRefreshStatus,
    'Live mission updates are unavailable. Retrying…');
})();
