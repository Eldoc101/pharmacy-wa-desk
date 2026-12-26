'use strict';

const byId = id => document.getElementById(id);
const columns = Array.from(document.querySelectorAll('.column'));
const dialog = byId('ticket');
const history = byId('history');
const reply = byId('reply-text');
const noteText = byId('note-text');
const drafts = new Map();
const shortageDrafts = new Map();
const noteDrafts = new Map();
const elapsed = new Intl.RelativeTimeFormat('ar', { numeric: 'auto' });
const dateTime = new Intl.DateTimeFormat('ar-EG', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Cairo',
});
const clock = new Intl.DateTimeFormat('ar-EG', { timeStyle: 'short', timeZone: 'Africa/Cairo' });
const stages = { reception: 'الاستقبال', preparing: 'التجهيز والرد', done: 'الانتهاء' };
const labels = {
  connected: 'متصل', awaiting_scan: 'مستني مسح الباركود', connecting: 'جارٍ الاتصال',
  disconnected: 'مفصول', logged_out: 'اتسجل خروج',
};
const media = {
  image: '[صورة]', voice: '[فويس]', audio: '[فويس]', document: '[ملف]',
  sticker: '[ملصق]', location: '[موقع]', video: '[فيديو]',
};

let selected = null;
let currentTicket = null;
let account = null;
let ticketUsers = [];
let ownerFilter = 'all';
let ticketView = 0;
let replyRevision = null;
let presenceVersion = 0;
let typers = [];
let lastTyping = 0;
let typingTimer;
let noteSaving = false;
let older = new URLSearchParams(location.search).get('older') === '1';
let channelList = [];
let dragged = null;
let boardKey = '';
let historyKey = '';
let profileDirty = false;
let profileSaving = false;
let moving = false;
const sending = new Set();

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function loading(text) {
  const status = productViews.skeleton();
  status.classList.add('loading');
  status.setAttribute('aria-label', text);
  return status;
}

function chip(text, color, extra = '') {
  const badge = node('span', '', 'chip chip--secondary chip--' + color + (extra ? ' ' + extra : ''));
  badge.append(node('bdi', text, 'chip__label'));
  return badge;
}

function feedback(id, text, isError = true) {
  const element = byId(id);
  element.textContent = text;
  element.className = isError ? 'error alert alert--danger' : 'alert alert--success';
  element.hidden = !text;
}

async function request(path, data) {
  const response = await fetch('/api' + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  }).catch(() => {
    checkServer();
    throw new Error('تعذر الاتصال بالخادم. تحقق من الشبكة وحاول مرة أخرى.');
  });
  if (response.status >= 500) checkServer();
  if (response.status === 401) {
    const login = byId('login-again');
    login.href = '/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
    login.hidden = false;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || 'تعذر تنفيذ الطلب.');
    error.status = response.status;
    if (response.status === 409) error.outgoing = body.outgoing;
    throw error;
  }
  byId('login-again').hidden = true;
  if (response.status !== 204) return response.json();
}

function channelName(id) {
  const channel = channelList.find(item => item.id === id);
  return channel ? channel.label : id;
}

function showChannels(channels) {
  const group = byId('channels');
  const unchanged = JSON.stringify(channelList) === JSON.stringify(channels);
  channelList = channels;
  if (unchanged && !group.querySelector('.loading')) return;
  const banner = byId('channel-alert');
  const unavailable = channels.filter(channel => channel.state === 'disconnected' || channel.state === 'logged_out');
  banner.hidden = unavailable.length === 0;
  banner.replaceChildren();
  if (unavailable.length) {
    banner.append(icon('phone'), ' مشكلة في اتصال واتساب · ');
    unavailable.forEach((channel, index) => {
      if (index) banner.append('، ');
      banner.append(node('bdi', channel.label), ' (' + labels[channel.state] + ')');
    });
  }
  group.replaceChildren(...channels.map(channel => {
    const status = node('span', '', 'chip chip--secondary chip--default channel ' + channel.state);
    status.append(node('bdi', channel.label, 'chip__label'), node('span', labels[channel.state] || labels.disconnected));
    return status;
  }));
}

function messageText(message, includeCaption) {
  if (message.type === 'text') return message.text || '';
  const label = Object.hasOwn(media, message.type) ? media[message.type] : '[رسالة]';
  return includeCaption && message.text ? label + '\n' + message.text : label;
}

function timeSince(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  if (seconds < 60) return 'الآن';
  if (seconds < 3600) return elapsed.format(-Math.floor(seconds / 60), 'minute');
  if (seconds < 86400) return elapsed.format(-Math.floor(seconds / 3600), 'hour');
  return elapsed.format(-Math.floor(seconds / 86400), 'day');
}

function renderCard(ticket) {
  const card = node('button', '', 'card card--default ticket-card');
  card.type = 'button';
  card.dataset.id = ticket.id;
  card.draggable = true;
  const name = node('strong', ticket.name || ticket.customer_wa_id, 'card-name card__title');
  name.dir = 'auto';
  const preview = node('span', messageText(ticket, false), 'preview card__description');
  const meta = node('span', '', 'card-meta card__footer muted');
  const channel = chip(channelName(ticket.channel_id), 'default');
  channel.prepend(productViews.icon('phone'));
  meta.append(channel);
  if (ticket.owner_name) {
    const owner = chip(ticket.owner_name, 'default', 'owner-name assignee-chip');
    owner.prepend(productViews.icon('person'));
    meta.append(owner);
  }
  if (ticket.unread) meta.append(chip('غير مقروءة', 'accent', 'unread'));
  meta.append(...conversationViews.badges(ticket));
  const time = node('time', timeSince(ticket.last_customer_message_at), 'time');
  time.dateTime = ticket.last_customer_message_at;
  time.title = 'وقت آخر رسالة من العميل';
  meta.append(time);
  const heading = node('span', '', 'avatar-label');
  heading.append(conversationViews.customerAvatar(name.textContent, ticket.contact_id, ticket.avatar_version), name);
  card.append(heading, preview, meta);
  const entry = node('article', '', 'ticket-item');
  entry.append(card, conversationViews.cardActions(ticket));
  return entry;
}

function renderBoard(tickets) {
  const key = JSON.stringify([tickets, channelList.map(channel => channel.label)]);
  if (boardKey === key || dragged !== null) return;
  boardKey = key;
  const focused = document.activeElement.closest('.card[data-id]')?.dataset.id;
  const action = byId('board').contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  for (const column of columns) {
    const cards = document.createDocumentFragment();
    for (const ticket of tickets) {
      if (ticket.stage === column.dataset.stage) cards.append(renderCard(ticket));
    }
    if (!cards.childNodes.length) {
      cards.append(productViews.empty('inbox', 'مفيش تذاكر في المرحلة دي.',
        productViews.link('المحادثات', '#inbox-page', null, 'button button--sm button--primary')));
    }
    column.querySelector('.cards').replaceChildren(cards);
  }
  if (focused) document.querySelector('.card[data-id="' + focused + '"]')?.focus({ preventScroll: true });
  if (action) byId('board').querySelector('[data-focus-key="' + action + '"]')?.focus({ preventScroll: true });
}

function actionText(action) {
  const who = action.actor_name || (action.system_actor ? 'النظام' : 'مستخدم غير معروف');
  switch (action.kind) {
    case 'shortage': return shortageViews.activity(action);
    case 'reply': return 'أرسل ' + who + ' ردًا';
    case 'stage':
      return action.closing_category
        ? 'قفلها ' + who + ' — النوع ' + action.closing_category + (action.closing_note ? ' · ' + action.closing_note : '')
        : action.detail === 'done' ? 'قفلها ' + who : 'اتنقلت إلى ' + stages[action.detail] + ' · ' + who;
    case 'owner': return action.owner_name
      ? 'اتسلمت لـ ' + action.owner_name : 'اتشال صاحب المحادثة · ' + who;
    case 'customer': return 'عدّل ' + who + ' بطاقة العميل';
    case 'note': return 'ملاحظة داخلية · ' + who;
    case 'snooze': return 'اتأجلت لحد ' + dateTime.format(new Date(action.snoozed_until)) + ' · ' + who;
    case 'wake': return action.detail === 'customer' ? 'رجعت برسالة من العميل'
      : action.detail === 'manual' ? 'اتلغى التأجيل · ' + who : 'انتهى التأجيل';
    case 'opened': return 'فتح العميل المحادثة';
  }
}

const historyDay = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeZone: 'Africa/Cairo' });

function renderTimelineEvent(entry, date, timestamp) {
  const time = node('time', clock.format(date));
  time.dateTime = timestamp;
  time.dir = 'auto';
  if (entry.kind !== 'stage' || entry.detail !== 'done') {
    const line = node('p', '', 'timeline-event timeline-update muted');
    line.dir = 'rtl';
    const glyph = { stage: 'handover', owner: 'person', customer: 'tag', snooze: 'clock', wake: 'clock', opened: 'inbox', shortage: 'box' };
    if (entry.kind === 'stage') line.dataset.stage = entry.detail;
    line.append(productViews.icon(glyph[entry.kind] || 'chat'), actionText(entry), ' · ', time);
    return line;
  }
  const box = node('article', '', 'timeline-event timeline-closed');
  const details = node('div');
  details.dir = 'rtl';
  const actor = node('bdi', entry.actor_name || (entry.system_actor ? 'النظام' : 'مستخدم غير معروف'));
  const title = node('strong', 'قفلها ');
  title.append(actor);
  details.append(title);
  if (entry.closing_category) details.append(node('span', 'النوع ' + entry.closing_category));
  if (entry.closing_note) {
    const note = node('span', entry.closing_note);
    note.dir = 'auto';
    details.append(note);
  }
  box.append(productViews.icon('check'), details, time);
  return box;
}

function messageButton(text, glyph, action, visibleLabel = false) {
  const button = node('button', '', 'button button--tertiary button--sm');
  button.type = 'button';
  button.title = text;
  button.setAttribute('aria-label', text);
  button.append(productViews.icon(glyph));
  if (visibleLabel) button.append(node('span', text, 'message-action-label'));
  button.addEventListener('click', action);
  return button;
}

function setMessageActions(bubble, expanded) {
  bubble.toggleAttribute('data-actions-open', expanded);
  bubble.querySelector('.message-action-trigger').setAttribute('aria-expanded', String(expanded));
}

function messageControls(bubble, metadata, entry, ticket) {
  const actions = node('div', '', 'message-actions');
  const messageTicket = entry.ticket_id ?? ticket.id;
  actions.id = 'message-actions-' + entry.id;
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', 'إجراءات الرسالة');
  const trigger = messageButton('إجراءات الرسالة', 'more', () => {
    const opened = history.querySelector('.message[data-actions-open]');
    if (opened && opened !== bubble) setMessageActions(opened, false);
    setMessageActions(bubble, !bubble.hasAttribute('data-actions-open'));
  });
  trigger.classList.add('message-action-trigger');
  trigger.setAttribute('aria-controls', actions.id);
  trigger.setAttribute('aria-expanded', 'false');
  metadata.append(trigger);
  actions.append(messageButton('مهمة من الرسالة دي', 'tasks', () => {
    setMessageActions(bubble, false);
    workViews.openFromMessage(messageTicket, entry.id);
  }, true), messageButton('ضيف للنواقص', entry.added_to_shortages ? 'check' : 'box', () => {
    setMessageActions(bubble, false);
    shortageViews.openFromMessage(messageTicket, entry);
  }, true));
  bubble.append(actions);
  bubble.tabIndex = 0;
}

dialog.addEventListener('click', event => {
  const opened = history.querySelector('.message[data-actions-open]');
  if (opened && !opened.contains(event.target)) setMessageActions(opened, false);
});

history.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const opened = history.querySelector('.message[data-actions-open]');
  if (!opened) return;
  event.preventDefault();
  setMessageActions(opened, false);
  opened.querySelector('.message-action-trigger').focus();
});

function renderHistory(ticket) {
  const key = JSON.stringify([ticket.customer_wa_id, ticket.channel_id, ticket.avatar_version, ticket.tickets,
    ticket.messages, ticket.actions, ticket.shortage_events]);
  if (historyKey === key) return conversationViews.revealMessage();
  const firstRender = !historyKey;
  historyKey = key;
  const nearEnd = history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  const focused = document.activeElement;
  const focusedPick = focused?.closest('.shortage-message-pick')?.parentElement.querySelector('.message')?.dataset.messageId;
  const focusedId = history.contains(focused) ? focused.closest('[data-message-id]')?.dataset.messageId : null;
  const openId = history.querySelector('.message[data-actions-open]')?.dataset.messageId;
  const openings = (ticket.tickets || []).map(entry => ({
    kind: 'opened', ticket_id: entry.id, created_at: entry.opened_at,
  }));
  const entries = [...openings, ...(ticket.messages || []), ...(ticket.actions || []).filter(entry => entry.kind !== 'reply'),
    ...(ticket.shortage_events || [])];
  entries.sort((a, b) => Date.parse(a.timestamp || a.created_at) - Date.parse(b.timestamp || b.created_at));
  const fragment = document.createDocumentFragment();
  let day;
  for (const entry of entries) {
    const timestamp = entry.timestamp || entry.created_at;
    const date = new Date(timestamp);
    const currentDay = historyDay.format(date);
    if (currentDay !== day) {
      day = currentDay;
      const divider = node('h3', '', 'timeline-date');
      const dayText = node('span', day);
      dayText.dir = 'rtl';
      divider.append(dayText);
      fragment.append(divider);
    }
    if (entry.kind && entry.kind !== 'note') {
      fragment.append(renderTimelineEvent(entry, date, timestamp));
      continue;
    }
    const note = entry.kind === 'note';
    const kind = note ? 'internal' : entry.direction;
    const row = node('div', '', 'message-line ' + kind);
    const bubble = node('article', '', 'message ' + kind);
    bubble.dir = 'rtl';
    if (note) bubble.append(node('strong', actionText(entry)));
    const content = node('p');
    if (note) conversationViews.mentions(entry.detail, content);
    else {
      content.textContent = messageText(entry, true);
      bubble.dataset.messageId = entry.id;
    }
    content.dir = 'auto';
    const time = node('time', clock.format(date), 'muted');
    time.dateTime = timestamp;
    time.setAttribute('aria-label', dateTime.format(date));
    const metadata = node('div', '', 'message-meta');
    metadata.append(time);
    bubble.append(content, metadata);
    if (entry.direction) messageControls(bubble, metadata, entry, ticket);
    const author = kind === 'incoming' ? ticket.display_name || ticket.whatsapp_name || ticket.mobile || ticket.customer_wa_id
      : entry.actor_name || channelName(ticket.channel_id);
    row.append(kind === 'incoming' ? conversationViews.customerAvatar(author, ticket.contact_id, ticket.avatar_version)
      : conversationViews.avatar(author, entry.actor_id), bubble);
    if (kind === 'incoming') row.prepend(shortageViews.selectionControl(entry));
    if (kind === 'outgoing') row.append(conversationViews.ticks(entry.receipt));
    fragment.append(row);
  }
  history.replaceChildren(fragment);
  shortageViews.syncSelection();
  if (focusedPick) history.querySelector('[data-message-id="' + focusedPick + '"]')
    ?.parentElement.querySelector('.shortage-message-pick input')?.focus({ preventScroll: true });
  if (openId) {
    const bubble = history.querySelector('[data-message-id="' + openId + '"]');
    if (bubble) setMessageActions(bubble, true);
  }
  if (focusedId) {
    const bubble = history.querySelector('[data-message-id="' + focusedId + '"]');
    const action = focused.getAttribute('aria-label');
    const control = action && bubble && Array.from(bubble.querySelectorAll('button'))
      .find(button => button.getAttribute('aria-label') === action);
    (control || bubble)?.focus({ preventScroll: true });
  }
  if (firstRender || nearEnd) history.scrollTop = history.scrollHeight;
  conversationViews.revealMessage();
}

function updateControls() {
  byId('send').disabled = !currentTicket || currentTicket.blocked || sending.has(selected);
  byId('header-quick').disabled = !currentTicket;
  byId('select-shortage-messages').disabled = !currentTicket?.messages?.some(message => message.direction === 'incoming');
  byId('shortage-reply-context').hidden = !shortageDrafts.has(selected);
  byId('shortage-reply-cancel').disabled = sending.has(selected);
  if (!currentTicket) byId('header-close').disabled = byId('header-snooze').disabled = true;
  byId('save-note').disabled = !currentTicket || noteSaving;
  byId('save-profile').disabled = !currentTicket || profileSaving;
}

function syncProfile(ticket, tags) {
  if (profileDirty || profileSaving) return;
  byId('customer-name').value = ticket.display_name ?? ticket.whatsapp_name ?? '';
  byId('customer-notes').value = ticket.notes;
  productViews.tagPicker(byId('customer-tags'), tags, ticket.tags);
}

function renderPresence() {
  const status = typers.filter(person => person.id !== account?.id).map(person => person.name + ' بيكتب رد…');
  byId('typing-status').textContent = status.join('، ');
  byId('typing-status').hidden = !status.length;
}

async function loadTicket(id) {
  const view = ticketView;
  const presenceAtStart = presenceVersion;
  try {
    const [ticket, users, tags] = await Promise.all([request('/tickets/' + id), request('/users'), request('/tags')]);
    if (selected !== id || view !== ticketView) return;
    currentTicket = ticket;
    ticketUsers = users;
    if (replyRevision === null) replyRevision = ticket.outgoing_revision;
    if (presenceAtStart === presenceVersion) typers = ticket.typing;
    renderPresence();
    byId('ticket-channel').textContent = channelName(ticket.channel_id);
    productViews.ticketProfile(ticket);
    conversationViews.titleFields(ticket, tags);
    conversationViews.refreshPanel(ticket);
    renderHistory(ticket);
    workViews.linked(ticket.tasks);
    shortageViews.linked(ticket.shortages);
    syncProfile(ticket, tags);
    updateControls();
    if (ticket.incoming_count > ticket.read_count || ticket.marked_unread) {
      await request('/tickets/' + id + '/read', { count: ticket.incoming_count });
    }
  } catch (error) {
    if (selected === id && view === ticketView) {
      history.querySelector('.loading')?.remove();
      feedback('ticket-error', error.message);
    }
  }
}

let refreshPending = false;
let refreshing = false;
async function refresh() {
  refreshPending = true;
  if (refreshing) return;
  refreshing = true;
  while (refreshPending) {
    refreshPending = false;
    const showOlder = older;
    const filter = ownerFilter;
    const id = selected;
    const params = new URLSearchParams({ older: showOlder ? '1' : '0', owner: filter });
    const board = request('/board?' + params).then(data => {
      if (older !== showOlder || ownerFilter !== filter) return;
      account = data.user;
      if (currentTicket) shortageViews.linked(currentTicket.shortages);
      const alerts = data.counts.mentions + data.counts.reminders + (data.counts.snoozes || 0) +
        (data.counts.channel_alerts || 0) + (data.counts.shortage_alerts || 0);
      const unread = data.counts.unread + alerts;
      byId('mention-count').textContent = alerts;
      byId('mention-count').hidden = !alerts;
      document.title = (unread ? '(' + unread + ') ' : '') + 'محادثات الصيدلية';
      showChannels(data.channels);
      renderBoard(data.tickets);
      renderPresence();
      updateControls();
      feedback('board-error', '');
    }).catch(error => {
      for (const placeholder of byId('board-page').querySelectorAll('.loading, .ticket-skeleton')) {
        placeholder.remove();
      }
      feedback('board-error', error.message);
    });
    await Promise.all([board.then(workViews.refresh), board.then(shortageViews.refresh), board.then(groupViews.load), productViews.refresh(),
      id === null ? Promise.resolve() : loadTicket(id)]);
  }
  refreshing = false;
}

function openTicket(id) {
  groupViews.close();
  shortageViews.resetSelection();
  stopTyping();
  ticketView++;
  selected = id;
  currentTicket = null;
  ticketUsers = [];
  replyRevision = null;
  lastTyping = 0;
  typers = [];
  renderPresence();
  historyKey = '';
  profileDirty = false;
  byId('profile').reset();
  conversationViews.resetTicket();
  byId('ticket-name').textContent = 'التذكرة';
  byId('ticket-channel').textContent = '';
  byId('customer-id').textContent = '';
  history.replaceChildren(loading('جارٍ تحميل المحادثة…'));
  workViews.linked([]);
  shortageViews.linked([]);
  feedback('linked-shortages-error', '');
  reply.value = drafts.get(id) || '';
  byId('note-form').reset();
  noteText.value = noteDrafts.get(id) || '';
  conversationViews.mentionPreview();
  byId('snippet-options').hidden = byId('mention-options').hidden = true;
  for (const name of ['ticket-error', 'reply-error', 'profile-message', 'note-error']) feedback(name, '');
  updateControls();
  productViews.mountTicket(dialog);
  refresh();
}

async function moveTicket(id, stage) {
  if (moving) return;
  if (stage === 'done') return productViews.closing(id);
  const errorId = selected === id ? 'ticket-error' : 'board-error';
  feedback(errorId, '');
  moving = true;
  updateControls();
  try {
    await request('/tickets/' + id + '/move', { stage });
    await refresh();
  } catch (error) {
    feedback(errorId, error.message);
  } finally {
    moving = false;
    updateControls();
  }
}

byId('board').addEventListener('click', event => {
  const card = event.target.closest('.card[data-id]');
  if (card) openTicket(Number(card.dataset.id));
});
byId('owner-filter').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  ownerFilter = button.dataset.filter;
  for (const choice of byId('owner-filter').querySelectorAll('button')) {
    choice.setAttribute('aria-pressed', String(choice === button));
  }
  refresh();
});
byId('board').addEventListener('dragstart', event => {
  const card = event.target.closest('.card[data-id]');
  if (!card) return;
  dragged = Number(card.dataset.id);
  event.dataTransfer.setData('text/plain', card.dataset.id);
  event.dataTransfer.effectAllowed = 'move';
});
function finishDrag() {
  if (dragged === null) return;
  dragged = null;
  for (const column of columns) column.classList.remove('drag-over');
}
byId('board').addEventListener('dragend', () => {
  finishDrag();
  refresh();
});
for (const column of columns) {
  column.addEventListener('dragover', event => {
    if (dragged === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    column.classList.add('drag-over');
  });
  column.addEventListener('dragleave', event => {
    if (!column.contains(event.relatedTarget)) column.classList.remove('drag-over');
  });
  column.addEventListener('drop', event => {
    if (dragged === null) return;
    event.preventDefault();
    const id = dragged;
    finishDrag();
    moveTicket(id, column.dataset.stage);
  });
}

const archive = byId('older');
function updateArchive() {
  archive.textContent = older ? 'عرض تذاكر اليوم فقط' : 'عرض التذاكر الأقدم';
  archive.href = older ? '/' : '?older=1';
}
updateArchive();
archive.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  older = !older;
  window.history.pushState(null, '', older ? '?older=1' : '/');
  updateArchive();
  refresh();
});
window.addEventListener('popstate', () => {
  older = new URLSearchParams(location.search).get('older') === '1';
  updateArchive();
  refresh();
});

function closeTicket() {
  const id = selected;
  stopTyping();
  shortageViews.resetSelection();
  selected = null;
  currentTicket = null;
  ticketView++;
  if (dialog.open) dialog.close();
  productViews.ticketClosed(id);
}
dialog.addEventListener('close', () => {
  if (!dialog.open && selected !== null) closeTicket();
});
byId('close-ticket-view').addEventListener('click', closeTicket);
function sendTyping() {
  if (!currentTicket || !reply.value.trim()) return;
  lastTyping = Date.now();
  request('/tickets/' + selected + '/typing', { typing: true }).catch(() => {});
}

function stopTyping() {
  clearTimeout(typingTimer);
  if (lastTyping && selected !== null) request('/tickets/' + selected + '/typing', { typing: false }).catch(() => {});
  lastTyping = 0;
}

reply.addEventListener('input', () => {
  if (reply.value) drafts.set(selected, reply.value);
  else {
    drafts.delete(selected);
    if (shortageDrafts.delete(selected)) updateControls();
  }
  if (!reply.value.trim()) return stopTyping();
  clearTimeout(typingTimer);
  const wait = 1200 - (Date.now() - lastTyping);
  if (wait > 0) typingTimer = setTimeout(sendTyping, wait);
  else sendTyping();
});
function openShortageDraft(prepared) {
  const id = prepared.ticket_id;
  if (sending.has(id)) return false;
  const previous = drafts.get(id);
  if (previous && previous !== prepared.text && !window.confirm('فيه مسودة رد موجودة. تستبدلها بمسودة تبليغ النواقص؟')) return false;
  drafts.set(id, prepared.text);
  shortageDrafts.set(id, { ...prepared.draft, original: prepared.text });
  productViews.openInboxTicket(id);
  reply.focus({ preventScroll: true });
  return true;
}
byId('shortage-reply-cancel').addEventListener('click', () => {
  const draft = shortageDrafts.get(selected);
  shortageDrafts.delete(selected);
  if (draft && reply.value === draft.original) {
    reply.value = '';
    drafts.delete(selected);
  }
  updateControls();
  reply.focus({ preventScroll: true });
});
byId('reply').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  const view = ticketView;
  const text = reply.value;
  const shortage = shortageDrafts.get(id);
  if (conversationViews.noteMode() || !currentTicket || sending.has(id) || !text.trim()) return;
  drafts.set(id, text);
  sending.add(id);
  feedback('reply-error', '');
  updateControls();
  try {
    let revision = replyRevision;
    let sent;
    while (!sent) {
      try {
        sent = await request('/tickets/' + id + '/reply', { text, revision, mode: 'reply',
          shortage_draft: shortage && { card_id: shortage.card_id, items: shortage.items } });
      } catch (error) {
        if (!error.outgoing || selected !== id || view !== ticketView || reply.value !== text) throw error;
        const warning = error.message + '\n\n' + messageText(error.outgoing, true) + '\n\nتبعت ردك برضه؟';
        if (!window.confirm(warning)) return;
        revision = error.outgoing.revision;
      }
    }
    if (selected === id && view === ticketView) {
      replyRevision = sent.revision ?? revision;
      if (reply.value === text) stopTyping();
    }
    if (drafts.get(id) === text && (selected !== id || view === ticketView)) {
      drafts.delete(id);
      if (selected === id) reply.value = '';
    }
    if (shortage && shortageDrafts.get(id) === shortage) shortageDrafts.delete(id);
    if (sent.shortage_updated === false && selected === id && view === ticketView) {
      feedback('reply-error', 'الرسالة اتبعتت، وفيه أصناف اتغيّرت أثناء الإرسال. راجع كارت النواقص.');
    }
    refresh();
  } catch (error) {
    if (selected === id && view === ticketView) feedback('reply-error', error.message);
  } finally {
    sending.delete(id);
    updateControls();
  }
});

function composerSuggestions(input, list, pattern, search, label, replacement) {
  let sequence = 0;
  let composing = false;
  let pending = false;
  const usingIME = event => composing || event.isComposing || event.keyCode === 229;
  function activeToken() {
    if (input.selectionStart !== input.selectionEnd) return null;
    const prefix = input.value.slice(0, input.selectionStart);
    const token = prefix.match(pattern);
    return token && token.index + token[0].length === prefix.length ? token : null;
  }
  function close() {
    sequence++;
    pending = false;
    list.hidden = true;
  }
  async function show() {
    close();
    if (composing) return;
    const token = activeToken();
    if (!token) return;
    const before = sequence;
    const caret = input.selectionStart;
    const value = input.value;
    pending = true;
    const items = await search(token[2].toLowerCase()).catch(() => []);
    if (before !== sequence) return;
    pending = false;
    if (document.activeElement !== input ||
        input.selectionStart !== caret || input.value !== value || !items.length) return;
    list.replaceChildren(...items.slice(0, 8).map(item => {
      const button = node('button', label(item), 'button button--ghost');
      button.type = 'button';
      button.addEventListener('click', () => {
        if (input.value !== value) return close();
        const start = caret - token[0].length + token[1].length;
        const insert = replacement(item);
        if (value.length - (caret - start) + insert.length > input.maxLength) return;
        input.setRangeText(insert, start, caret, 'end');
        close();
        input.focus();
        input.dispatchEvent(new Event('input'));
        close();
      });
      return button;
    }));
    list.hidden = false;
  }
  input.addEventListener('input', show);
  input.addEventListener('click', show);
  input.addEventListener('compositionstart', () => {
    composing = true;
    close();
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    show();
  });
  input.addEventListener('keydown', event => {
    if (event.defaultPrevented || usingIME(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (event.repeat || pending) return;
      if (!list.hidden) list.firstElementChild?.click();
      else if (input.value.trim()) input.form.requestSubmit();
      return;
    }
    if (event.key === 'Escape' && (pending || !list.hidden)) {
      event.preventDefault();
      close();
      return;
    }
    if (list.hidden) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      list.firstElementChild.focus();
    }
  });
  for (const element of [input, list]) {
    element.addEventListener('focusout', event => {
      if (event.relatedTarget !== input && !list.contains(event.relatedTarget)) close();
    });
  }
  list.addEventListener('keydown', event => {
    if (event.defaultPrevented || usingIME(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.repeat || event.altKey || event.metaKey) return;
      if (!event.shiftKey) event.target.closest('button')?.click();
      else {
        close();
        input.focus();
        if (input.value.length - (input.selectionEnd - input.selectionStart) < input.maxLength) {
          input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
          input.dispatchEvent(new Event('input'));
        }
      }
      return;
    }
    const next = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling;
    if (event.key === 'Escape' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (event.key === 'Escape') close();
      (event.key !== 'Escape' && next || input).focus();
    }
  });
}

composerSuggestions(reply, byId('snippet-options'), /(^|\s)\/([^/\n]*)$/,
  async query => (await request('/snippets')).filter(item => (item.title + ' ' + item.text).toLowerCase().includes(query)),
  item => item.title, item => item.text);
composerSuggestions(noteText, byId('mention-options'), /(^|[^\p{L}\p{N}\p{M}_@-])@([\p{L}\p{N}\p{M}_-]*)$/u,
  async query => ticketUsers.filter(person => (person.username + ' ' + person.display_name).toLowerCase().includes(query)),
  person => person.display_name + ' (@' + person.username + ')', person => '@' + person.username + ' ');

noteText.addEventListener('input', () => {
  if (noteText.value) noteDrafts.set(selected, noteText.value);
  else noteDrafts.delete(selected);
  conversationViews.mentionPreview();
});
byId('note-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  const view = ticketView;
  const text = noteText.value;
  if (!conversationViews.noteMode() || !currentTicket || noteSaving || !text.trim()) return;
  noteSaving = true;
  updateControls();
  feedback('note-error', '');
  try {
    await request('/tickets/' + id + '/notes', { text });
    if (noteDrafts.get(id) === text) noteDrafts.delete(id);
    if (view === ticketView && selected === id && noteText.value === text) {
      noteText.value = '';
      conversationViews.mentionPreview();
    }
    refresh();
  } catch (error) {
    if (view === ticketView && selected === id) feedback('note-error', error.message);
  } finally {
    noteSaving = false;
    updateControls();
  }
});
byId('profile').addEventListener('input', () => { profileDirty = true; });
byId('profile').addEventListener('submit', async event => {
  event.preventDefault();
  if (!currentTicket || profileSaving) return;
  const id = selected;
  const name = byId('customer-name');
  const notes = byId('customer-notes');
  const tags = byId('customer-tags');
  const inputs = [name, notes];
  profileSaving = true;
  for (const input of inputs) input.readOnly = true;
  feedback('profile-message', '');
  updateControls();
  try {
    await request('/contacts/' + currentTicket.contact_id, {
      name: name.value, notes: notes.value, tags: productViews.selectedTags(tags),
    });
    if (selected === id) {
      profileDirty = false;
      feedback('profile-message', 'تم حفظ بطاقة العميل.', false);
    }
  } catch (error) {
    if (selected === id) feedback('profile-message', error.message);
  } finally {
    profileSaving = false;
    for (const input of inputs) input.readOnly = false;
    updateControls();
    refresh();
  }
});

const notifications = byId('notifications');
const bell = byId('bell');
function positionNotifications() {
  if (!notifications.open) return;
  const anchor = bell.getBoundingClientRect();
  notifications.style.setProperty('--popover-left', anchor.right + 6 + 'px');
  notifications.style.setProperty('--popover-bottom', Math.max(0, innerHeight - anchor.bottom + 6) + 'px');
}

function notificationText(item) {
  if (item.kind === 'channel') return 'قناة واتساب فصلت. راجع حالة القنوات.';
  if (item.kind === 'snooze') return 'رجعت محادثة مؤجلة · ' + (item.customer_name || 'تذكرة ' + item.ticket_id);
  if (item.kind === 'shortage') return 'فيه أصناف اتوفرت في كارت نواقص عملته.';
  return item.kind === 'reminder'
    ? 'حان موعد المهمة ' + item.task_title
    : item.actor_name + ' أشار إليك في ' + (item.customer_name || 'تذكرة ' + item.ticket_id);
}

async function showNotifications() {
  const list = byId('notification-list');
  try {
    const items = await request('/notifications');
    const choices = node('div', '', 'notification-list');
    for (const item of items) {
      const button = node('button', notificationText(item) + ' • ' + dateTime.format(new Date(item.created_at)), 'button button--ghost');
      button.type = 'button';
      if (!item.read_at) button.classList.add('unread');
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const opened = await request('/notifications/' + item.id + '/read', { kind: item.kind });
          if (notifications.open) {
            notifications.close();
            if (item.kind === 'channel') location.hash = '#settings-page?panel=channels';
            else if (item.kind === 'reminder') workViews.openFromNotification(opened.task_id);
            else if (item.kind === 'shortage') location.hash = '#shortages-page?card=' + opened.card_id;
            else openTicket(opened.ticket_id);
          }
          refresh();
        } catch (error) {
          const alert = node('p', error.message, 'error alert alert--danger');
          alert.setAttribute('role', 'alert');
          list.prepend(alert);
          button.disabled = false;
        }
      });
      choices.append(button);
    }
    list.replaceChildren(items.length ? choices : node('p', 'لا توجد تنبيهات.', 'empty-state'));
  } catch (error) {
    const alert = node('p', error.message, 'error alert alert--danger');
    alert.setAttribute('role', 'alert');
    list.replaceChildren(alert);
  }
}

bell.addEventListener('click', () => {
  byId('notification-list').replaceChildren(loading('جارٍ تحميل التنبيهات…'));
  notifications.showModal();
  bell.setAttribute('aria-expanded', 'true');
  positionNotifications();
  showNotifications();
});
notifications.addEventListener('close', () => bell.setAttribute('aria-expanded', 'false'));
addEventListener('resize', positionNotifications);

const passwordForm = byId('password-form');
byId('change-password').addEventListener('click', () => {
  byId('account-menu').close();
  passwordForm.reset();
  feedback('password-error', '');
  byId('password-dialog').showModal();
});
passwordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = passwordForm.querySelector('button');
  submit.disabled = true;
  feedback('password-error', '');
  try {
    await request('/password', { current: byId('current-password').value, password: byId('new-password').value });
    location.assign('/login');
  } catch (error) {
    feedback('password-error', error.message);
  } finally {
    submit.disabled = false;
  }
});

let soundEnabled = false;
let audioContext;
let chime;

function unlockChime() {
  if (!soundEnabled) return;
  if (!audioContext) audioContext = new AudioContext();
  audioContext.resume().catch(() => {});
  if (!chime) {
    chime = fetch('/assets/chime.wav').then(response => response.arrayBuffer())
      .then(buffer => audioContext.decodeAudioData(buffer)).catch(() => { chime = null; });
  }
}

function playChime() {
  if (!soundEnabled || audioContext?.state !== 'running') return;
  chime?.then(buffer => {
    if (!soundEnabled || !buffer) return;
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    source.start();
  });
}

document.addEventListener('click', unlockChime, true);

function listen() {
  const stream = new EventSource('/api/events');
  stream.addEventListener('update', event => {
    if (JSON.parse(event.data).incoming) playChime();
    refresh();
    if (notifications.open) showNotifications();
  });
  stream.addEventListener('reminder', playChime);
  stream.addEventListener('presence', event => {
    const data = JSON.parse(event.data);
    if (data.ticket_id !== selected) return;
    presenceVersion++;
    typers = data.users;
    renderPresence();
  });
  stream.addEventListener('channels', event => {
    showChannels(JSON.parse(event.data));
    productViews.refreshChannels();
  });
  stream.addEventListener('expired', () => refresh());
  stream.onerror = () => {
    checkServer();
    if (stream.readyState === EventSource.CLOSED) {
      refresh();
      setTimeout(listen, 3000);
    }
  };
}
productViews.init();
listen();
shortageViews.init();
workViews.init();
setInterval(() => {
  for (const clock of document.querySelectorAll('.card time')) clock.textContent = timeSince(clock.dateTime);
}, 30_000);
const cairoDay = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'short', timeZone: 'Africa/Cairo' });
let lastDay = cairoDay.format();
setInterval(() => {
  const day = cairoDay.format();
  if (day !== lastDay || selected !== null || location.hash && location.hash !== '#board-page') {
    lastDay = day;
    refresh();
  }
}, 30_000);
