'use strict';

const productViews = (() => {
  const svgNs = 'http://www.w3.org/2000/svg';
  const stageIcons = { reception: 'inbox', preparing: 'chat', done: 'check' };
  const folderLabels = { all: 'الكل', mine: 'بتاعتي', owned: 'عليها صاحب', unowned: 'من غير صاحب',
    unreplied: 'مااترديش عليها', snoozed: 'مؤجلة', groups: 'الجروبات', 'hidden-groups': 'الجروبات المخفية' };
  const searchTypes = {
    contact: ['العملاء', 'person'], message: ['الرسائل', 'chat'], ticket: ['التذاكر', 'inbox'],
    task: ['المهام', 'tasks'], shortage: ['النواقص', 'box'],
  };
  const segmentLabels = { all: 'كل العملاء', new: 'جدد آخر ٧ أيام', inactive: 'مبعتوش من ٣٠ يوم', open: 'عندهم تذكرة مفتوحة', tagged: 'عليهم علامة', blocked: 'محظورين' };
  const settingLabels = {
    view: ['الملف الشخصي', 'person'], notifications: ['التنبيهات', 'bell'], security: ['التحقق بخطوتين', 'shield'],
    people: ['إدارة الفريق', 'people'], tags: ['الوسوم', 'tag'], categories: ['فئات الإغلاق', 'check'],
    snippets: ['الردود المحفوظة', 'chat'], auto: ['القفل التلقائي', 'clock'],
    channels: ['القنوات', 'phone'], data: ['استيراد وتصدير العملاء', 'download'],
  };
  const arabicNumber = new Intl.NumberFormat('ar-EG');
  const dateOnly = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeZone: 'Africa/Cairo' });
  const renderKeys = new WeakMap();
  const closedGroups = new Set();
  let page = '#dashboard-page';
  let routeKey;
  let profile;
  let settingsPanel;
  let inboxFolder = 'all';
  let inboxDate = {};
  let inboxRows = [];
  let inboxChannelChoices = [];
  let inboxFolders = [];
  let inboxFilters = {};
  let searchPrefs = {};
  let searchWrite = Promise.resolve();
  let folderDraft;
  let segment = 'all';
  let contactId = null;
  let contactDirty = false;
  let contactTag = '';
  let closeId = null;
  let refreshVersion = 0;
  let settingsVersion = 0;
  let searchTimer;
  let activeProfileRequest = false;
  const groupFolder = key => key === 'groups' || key === 'hidden-groups';

  function svgNode(tag, attributes = {}) {
    const element = document.createElementNS(svgNs, tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  }

  function icon(name) {
    const element = svgNode('svg', {
      class: 'desk-icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    });
    element.append(svgNode('use', { href: '/assets/icons.svg#' + name }));
    return element;
  }

  function button(label, glyph, action, variant = 'secondary') {
    const control = node('button', label, 'button button--sm button--' + variant);
    control.type = 'button';
    if (glyph) control.prepend(icon(glyph));
    control.addEventListener('click', () => action(control));
    return control;
  }

  function link(label, href, glyph, classes = 'link') {
    const anchor = node('a', label, classes);
    anchor.href = href;
    if (glyph) anchor.prepend(icon(glyph));
    return anchor;
  }

  function label(text, input) {
    const wrapper = node('label', text, 'label');
    wrapper.append(input);
    return wrapper;
  }

  function input(name, type = 'text', value = '') {
    const field = node('input', '', 'input');
    field.name = name;
    field.type = type;
    field.value = value;
    return field;
  }

  function skeleton() {
    const rows = node('div', '', 'desk-skeletons');
    rows.setAttribute('role', 'status');
    rows.setAttribute('aria-label', 'جارٍ التحميل');
    for (let index = 0; index < 3; index++) rows.append(node('span', '', 'skeleton skeleton--shimmer'));
    return rows;
  }

  function empty(glyph, message, action) {
    const box = node('div', '', 'desk-empty');
    const mark = node('span', '', 'empty-mark');
    mark.append(icon(glyph));
    box.append(mark, node('p', message));
    if (action) box.append(action);
    return box;
  }

  function workspaceEmpty(glyph, title, description, ...actions) {
    const panel = empty(glyph, title);
    panel.classList.add('workspace-empty');
    if (description) panel.append(node('p', description, 'muted'));
    if (actions.length) {
      const controls = node('div', '', 'reply-actions');
      controls.append(...actions);
      panel.append(controls);
    }
    return panel;
  }

  function update(element, data, render) {
    const key = JSON.stringify(data);
    if (renderKeys.get(element) === key) return;
    const active = element.contains(document.activeElement) ? document.activeElement : null;
    element.replaceChildren(render());
    renderKeys.set(element, key);
    if (active?.dataset.focusKey) {
      Array.from(element.querySelectorAll('[data-focus-key]')).find(item =>
        item.dataset.focusKey === active.dataset.focusKey)?.focus({ preventScroll: true });
    }
  }

  function titlePanel(title, content) {
    const panel = node('section', '', 'contact-section stack card card--default');
    panel.append(node('h3', title), content);
    return panel;
  }

  function timestamp(value, formatter = dateTime) {
    if (!value) return node('span', '—', 'muted');
    const time = node('time', formatter.format(new Date(value)));
    time.dateTime = value;
    time.dir = 'auto';
    return time;
  }

  function statusDot(active) {
    const dot = node('span', '', 'status-dot');
    dot.dataset.online = String(Boolean(active));
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  function ownerLabel(person) {
    return person.display_name + (person.online ? ' · متصل' : ' · بعيد');
  }

  function stageChip(stage, label = stages[stage]) {
    const mark = chip(label, 'default', 'stage-chip');
    mark.dataset.stage = stage;
    mark.prepend(icon(stageIcons[stage]));
    return mark;
  }

  function tagMark(tag) {
    const dot = node('span', '', 'tag-dot');
    if (tag.colour) dot.style.setProperty('--tag-colour', tag.colour);
    return dot;
  }

  function tagPicker(box, items, current) {
    update(box, [items, current], () => {
      const fragment = document.createDocumentFragment();
      if (!items.length) fragment.append(node('small', 'مفيش وسوم جاهزة.'));
      for (const tag of items) {
        const outer = node('label', '', 'tag-option');
        const check = input('tag', 'checkbox', tag.name);
        check.className = '';
        check.checked = current.includes(tag.name);
        check.dataset.focusKey = tag.name;
        outer.append(check, tagMark(tag), node('span', tag.name));
        fragment.append(outer);
      }
      return fragment;
    });
  }

  const selectedTags = box => Array.from(box.querySelectorAll('input:checked'), item => item.value);
  const withQuery = (hash, values) => {
    const query = new URLSearchParams(Object.entries(values).filter(([, value]) =>
      value !== null && value !== undefined && value !== '')).toString();
    return hash + (query ? '?' + query : '');
  };
  const inboxLink = (folder, date, metric) => withQuery('#inbox-page', { folder, date, metric });
  const contactLink = id => withQuery('#contacts-page', { contact: id });

  function go(hash) {
    if (location.hash === hash && !location.search) return;
    window.history.pushState(null, '', '/' + hash);
    dispatchEvent(new Event('hashchange'));
  }

  function route(focus) {
    const [hash, raw] = location.hash.split('?', 2);
    const params = new URLSearchParams(raw);
    const deep = new URLSearchParams(location.search);
    const links = Array.from(byId('workspace-nav').querySelectorAll('a'));
    const section = links.find(item => item.hash === hash) ||
      links.find(item => item.hash === (deep.has('ticket') ? '#inbox-page' : deep.has('older') ? '#board-page' : '#dashboard-page'));
    const next = section.hash;
    if (routeKey === location.href) return page;
    routeKey = location.href;
    if (page !== next) {
      if (selected !== null) closeTicket();
      groupViews.close();
    }
    page = next;
    document.body.dataset.section = section.hash.slice(1, -5);
    for (const item of links) {
      const active = item === section;
      byId(item.hash.slice(1)).hidden = !active;
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    byId('section-title').textContent = section.dataset.label;
    if (page === '#inbox-page') {
      if (inboxFolder !== (params.get('folder') || 'all')) groupViews.close();
      inboxFolder = params.get('folder') || 'all';
      inboxDate = params.has('date') ? { date: params.get('date'), metric: params.get('metric') } : {};
      if (params.has('folder')) byId('inbox-page').dataset.pane =
        selected === null && groupViews.active() === null ? 'list' : 'thread';
    } else if (page === '#contacts-page') {
      showContact(Number(params.get('contact')) || null);
    } else if (page === '#settings-page') {
      settingsPanel = params.get('panel') || 'view';
      openSettings(settingsPanel);
    } else if (page === '#shortages-page') {
      shortageViews.navigate(params);
    }
    if (focus) {
      byId('section-title').tabIndex = -1;
      byId('section-title').focus({ preventScroll: true });
    }
    refreshPage();
    return page;
  }

  function folder(glyph, name, count, key, active, action) {
    const entry = button('', glyph, action, 'ghost');
    entry.classList.add('desk-folder');
    entry.dataset.icon = glyph;
    entry.dataset.focusKey = key;
    entry.title = name;
    const title = node('span', name, 'desk-folder-label');
    title.dir = 'auto';
    entry.append(title);
    if (count !== null) entry.dataset.counted = '';
    if (count > 0) {
      const formatted = arabicNumber.format(count);
      const pill = node('span', formatted, 'desk-count');
      pill.title = formatted;
      entry.append(pill);
    }
    if (active) entry.setAttribute('aria-current', 'true');
    return entry;
  }

  function group(title, key, children) {
    const section = node('details', '', 'desk-group');
    const summary = node('summary', title);
    summary.prepend(icon('chevron'));
    const contents = node('div', '', 'desk-group-body');
    contents.append(...children);
    section.open = !closedGroups.has(key);
    section.append(summary, contents);
    section.addEventListener('toggle', () => {
      if (section.open) closedGroups.delete(key);
      else closedGroups.add(key);
    });
    return section;
  }

  function selectFolder(key) {
    inboxFolder = key;
    inboxDate = {};
    byId('inbox-page').dataset.pane = 'list';
    if (selected !== null) closeTicket();
    groupViews.close();
    if (location.hash.includes('?')) go('#inbox-page');
    inboxFolder = key;
    refreshPage();
    byId('inbox-folder-title').focus();
  }

  function visibleFilters() {
    if (inboxFolder.startsWith('custom:')) {
      return { ...(inboxFolders.find(item => 'custom:' + item.id === inboxFolder)?.filters || {}) };
    }
    const filters = { ...inboxFilters };
    if (inboxFolder.startsWith('stage:')) filters.stage = inboxFolder.slice(6);
    if (inboxFolder.startsWith('channel:')) filters.channel = inboxFolder.slice(8);
    if (inboxFolder.startsWith('owner:')) filters.owner = inboxFolder.slice(6);
    if (['mine', 'unowned', 'owned'].includes(inboxFolder)) filters.owner = inboxFolder;
    if (inboxFolder === 'unreplied') filters.unreplied = true;
    if (inboxFolder === 'snoozed') filters.snoozed = 'snoozed';
    return filters;
  }

  function saveSearch(patch) {
    searchPrefs = { ...searchPrefs, ...patch };
    searchWrite = searchWrite.catch(() => {}).then(() => request('/profile', { search_state: patch }));
    searchWrite.catch(error => feedback('board-error', error.message));
  }

  function clearInboxSearch() {
    inboxFilters = {};
    byId('inbox-search').value = '';
    byId('inbox-sort').value = 'newest';
    saveSearch({ inbox_q: '', inbox_sort: 'newest', inbox_filters: {} });
    if (page === '#inbox-page') selectFolder(groupFolder(inboxFolder) ? inboxFolder : 'all');
  }

  function openFolderDraft(existing) {
    const form = byId('folder-form');
    folderDraft = { id: existing?.id, filters: existing ? existing.filters : visibleFilters() };
    form.elements.name.value = existing?.name || '';
    form.elements.shared.checked = existing?.shared || false;
    feedback('folder-error', '');
    byId('folder-dialog').showModal();
  }

  function renderFilterSummary(data) {
    const groups = groupFolder(inboxFolder);
    const filters = groups ? {} : visibleFilters();
    const summary = byId('inbox-refinement-summary');
    byId('inbox-filter-open').hidden = groups;
    const isRefined = Object.keys(filters).length > 0;
    byId('inbox-clear').hidden = !(isRefined || byId('inbox-search').value || byId('inbox-sort').value !== 'newest');
    const tags = [];
    if (filters.stage) tags.push(stages[filters.stage]);
    if (filters.owner) tags.push(folderLabels[filters.owner] || 'صاحب محدد');
    if (filters.channel) tags.push(data.channels.find(item => item.id === filters.channel)?.label || filters.channel);
    if (filters.tag) tags.push(filters.tag);
    if (filters.unreplied) tags.push(folderLabels.unreplied);
    if (filters.snoozed === 'snoozed') tags.push('المؤجلة بس');
    if (filters.snoozed === 'any') tags.push('شامل المؤجلة');
    summary.textContent = tags.join(' · ');
    summary.hidden = !tags.length;
  }

  function renderInbox(data) {
    const groups = groupFolder(inboxFolder);
    inboxRows = groups ? data.groups ?? [] : data.tickets;
    const groupCounts = data.group_counts ?? { unread: 0, hidden: 0 };
    inboxFolders = data.folders;
    const counts = data.counts;
    const allChannels = new Map(data.channels.map(item => [item.id, item.label]));
    for (const item of data.channel_counts) if (!allChannels.has(item.channel_id)) allChannels.set(item.channel_id, item.channel_id);
    inboxChannelChoices = [...allChannels];
    const stage = inboxFolder.startsWith('stage:') ? inboxFolder.slice(6) : null;
    const channel = inboxFolder.startsWith('channel:') ? inboxFolder.slice(8) : null;
    const custom = inboxFolders.find(item => 'custom:' + item.id === inboxFolder);
    const title = custom?.name || folderLabels[inboxFolder] || stages[stage] || allChannels.get(channel) ||
      (inboxFolder.startsWith('owner:') ? 'تذاكر الموظف' : 'المحادثات');
    byId('inbox-folder-title').textContent = title +
      (inboxDate.date ? ' · ' + dateOnly.format(new Date(inboxDate.date + 'T12:00:00Z')) : '');
    renderFilterSummary(data);
    const hasChannel = data.channels.some(item => item.state === 'connected');
    const canManage = profile?.role === 'admin';
    update(byId('inbox-prompt'), [Boolean(inboxRows.length), hasChannel, inboxFolder, canManage], () => {
      if (groups) return workspaceEmpty('people', inboxRows.length
        ? 'اختار جروب علشان تشوف الرسائل.' : 'مفيش جروبات هنا.');
      if (inboxRows.length) return workspaceEmpty('chat', 'اختار محادثة علشان تشوف الرسائل.');
      if (!hasChannel) return workspaceEmpty('chat', 'وصّل واتساب علشان تستقبل المحادثات.', '',
        canManage ? link('القنوات', '#settings-page?panel=channels', 'phone', 'button button--primary')
          : button('حدّث القائمة', 'handover', refreshPage, 'primary'));
      return workspaceEmpty('chat', 'مفيش محادثات في الفولدر ده.', '',
        ...(inboxFolder !== 'all' ? [button('عرض كل المحادثات', 'folder', clearInboxSearch, 'primary')] : []));
    });
    update(byId('inbox-folders'), [counts, groupCounts, data.channels, data.channel_counts, inboxFolder, inboxFolders, profile?.id], () => {
      const view = document.createDocumentFragment();
      const make = (key, label, glyph, count) => folder(glyph, label, count, key, inboxFolder === key, () => selectFolder(key));
      view.append(node('h2', 'المحادثات'));
      view.append(...['all', 'mine', 'unowned', 'unreplied', 'snoozed'].map((key, index) =>
        make(key, folderLabels[key], ['folder', 'person', 'people', 'chat', 'clock'][index], counts[key])));
      view.append(group('المراحل', 'stages', Object.entries(stages).map(([key, label]) => {
        const entry = make('stage:' + key, label, stageIcons[key], counts[key]);
        entry.dataset.stage = key;
        return entry;
      })));
      const states = new Map(data.channels.map(item => [item.id, item.state]));
      const channelFolders = [...allChannels].map(([id, label]) => {
        const state = states.get(id);
        const glyph = { awaiting_scan: 'clock', connecting: 'clock', logged_out: 'lock', disconnected: 'close' }[state] || 'phone';
        const entry = make('channel:' + id, label, glyph, data.channel_counts.find(item => item.channel_id === id)?.count || 0);
        if (state) {
          entry.dataset.channelState = state;
          entry.title = label + ' · ' + labels[state];
          entry.setAttribute('aria-label', entry.title + (entry.lastElementChild.matches('.desk-count') ? ' · ' + entry.lastElementChild.textContent : ''));
        }
        return entry;
      });
      channelFolders.push(make('groups', folderLabels.groups, 'people', groupCounts.unread));
      if (groupCounts.hidden || inboxFolder === 'hidden-groups') {
        channelFolders.push(make('hidden-groups', folderLabels['hidden-groups'], 'lock', null));
      }
      view.append(group('القنوات', 'channels', channelFolders));
      const customFolder = item => {
        const key = 'custom:' + item.id;
        const container = node('div', '', 'saved-folder');
        const entry = make(key, item.name, item.shared ? 'people' : 'lock', item.count);
        entry.title = item.name + ' · ' + (item.shared ? 'مشترك · ' + item.creator_name : 'خاص');
        container.append(entry);
        if (item.creator_id === (profile?.id ?? account?.id) && inboxFolder === key) {
          const actions = node('div', '', 'saved-folder-actions');
          const edit = button('عدّل', 'settings', () => openFolderDraft(item), 'ghost');
          const remove = button('احذف', 'close', async control => {
            if (!confirm('تحذف الفولدر ده؟')) return;
            await perform(control, byId('board-error'), async () => {
              await request('/inbox/folders/' + item.id + '/delete', {});
              selectFolder('all');
            });
          }, 'ghost');
          actions.append(edit, remove);
          container.append(actions);
        }
        return container;
      };
      const user = profile?.id ?? account?.id;
      const own = inboxFolders.filter(item => item.creator_id === user);
      const shared = inboxFolders.filter(item => item.creator_id !== user);
      const addFolder = button('احفظ الفلاتر كفولدر', 'plus', () => openFolderDraft(), 'ghost');
      addFolder.classList.add('desk-folder-add');
      const subgroups = [
        ['عملتها أنا', 'own-folders', own, 'مفيش فولدرات محفوظة'],
        ['عملها غيري', 'shared-folders', shared, 'مفيش فولدرات مشتركة'],
      ].map(([label, key, items, message]) => {
        const empty = node('small', message, 'desk-folder-empty');
        empty.title = message;
        const subgroup = group(label, key, items.length ? items.map(customFolder) : [empty]);
        subgroup.classList.add('desk-subgroup');
        return subgroup;
      });
      view.append(group('فولدرات خاصة', 'saved-folders', [addFolder, ...subgroups]));
      return view;
    });
    update(byId('inbox-results'), [inboxFolder, inboxRows, selected, groupViews.active(), profile?.id, inboxChannelChoices], () => {
      if (!inboxRows.length) return empty('inbox', 'مفيش محادثات هنا.');
      const list = document.createDocumentFragment();
      if (groups) {
        list.append(...inboxRows.map(groupViews.row));
        return list;
      }
      for (const ticket of inboxRows) {
        const row = node('button', '', 'inbox-row');
        row.dir = 'ltr';
        row.type = 'button';
        row.dataset.focusKey = 'inbox-' + ticket.id;
        if (ticket.id === selected) row.setAttribute('aria-current', 'true');
        const name = node('strong', ticket.name || ticket.mobile || ticket.customer_wa_id);
        name.dir = 'auto';
        if (ticket.unread || ticket.marked_unread) {
          const dot = node('span', '', 'unread-dot');
          dot.setAttribute('aria-label', 'جديدة');
          name.prepend(dot, ' ');
        }
        const preview = node('span', '', 'inbox-preview muted');
        const direction = node('span', '', 'inbox-direction');
        direction.dir = 'rtl';
        direction.setAttribute('aria-label', ticket.last_direction === 'incoming' ? 'واردة' : 'صادرة');
        if (ticket.last_direction) direction.append(icon(ticket.last_direction === 'incoming' ? 'arrive' : 'depart'));
        const excerpt = node('span', messageText(ticket, true), 'inbox-excerpt');
        excerpt.dir = 'auto';
        if (ticket.last_direction === 'outgoing') preview.append(conversationViews.ticks(ticket.receipt));
        preview.append(excerpt);
        const details = node('span', '', 'inbox-row-details');
        for (const badge of conversationViews.badges(ticket, true)) {
          badge.dir = 'rtl';
          details.append(badge);
        }
        if (ticket.last_direction) details.append(direction);
        row.append(conversationViews.customerAvatar(name.textContent, ticket.contact_id, ticket.avatar_version), name,
          timestamp(ticket.last_message_at || ticket.activity_at, clock), preview, details);
        row.addEventListener('click', () => openTicket(ticket.id));
        const entry = node('article', '', 'ticket-item inbox-item');
        entry.append(row, conversationViews.cardActions(ticket));
        list.append(entry);
      }
      return list;
    });
  }

  function renderChart(series) {
    const chart = svgNode('svg', { viewBox: '0 0 640 192', class: 'chart', dir: 'ltr', role: 'group', 'aria-label': 'تذاكر اتفتحت واتقفلت خلال ١٤ يوم' });
    const max = Math.max(1, ...series.flatMap(day => [day.opened, day.closed]));
    const step = Math.ceil(max / 4);
    const ceiling = step * 4;
    for (let mark = 0; mark <= 4; mark++) {
      const y = 154 - mark * 33;
      chart.append(svgNode('path', { d: 'M42 ' + y + 'h581', class: 'chart-grid' }));
      const label = svgNode('text', { x: 34, y: y + 3, 'text-anchor': 'end', class: 'chart-label' });
      label.textContent = arabicNumber.format(mark * step);
      chart.append(label);
    }
    series.forEach((day, index) => {
      const date = new Date(day.date + 'T12:00:00Z');
      const x = 52 + index * 41;
      for (const [seriesKey, seriesLabel, offset] of [['opened', 'اتفتحت', 0], ['closed', 'اتقفلت', 12]]) {
        const count = day[seriesKey];
        const height = Math.max(2, count / ceiling * 132);
        const text = dateOnly.format(date) + ' · ' + seriesLabel + ' ' + arabicNumber.format(count);
        const anchor = svgNode('a', { href: inboxLink('all', day.date, seriesKey), 'aria-label': text, tabindex: '0' });
        const title = svgNode('title');
        title.textContent = text;
        anchor.append(title, svgNode('rect', {
          x: x + offset, y: 154 - height, width: 10, height, rx: 2,
          class: seriesKey === 'opened' ? 'chart-open' : 'chart-closed',
        }));
        chart.append(anchor);
      }
      const tick = svgNode('text', { x: x + 11, y: 176, 'text-anchor': 'middle', class: 'chart-label' });
      tick.textContent = arabicNumber.format(Number(day.date.slice(8, 10)));
      chart.append(tick);
    });
    const content = node('div', '', 'stack');
    const legend = node('div', '', 'chart-legend');
    for (const [kind, label] of [['open', 'اتفتحت'], ['closed', 'اتقفلت']]) {
      const item = node('small', label);
      item.prepend(node('span', '', 'tag-dot chart-' + kind), ' ');
      legend.append(item);
    }
    content.append(legend, chart);
    return content;
  }

  function renderDashboard(data) {
    update(byId('dashboard-body'), data, () => {
      const whole = document.createDocumentFragment();
      const stagesSection = node('section', '', 'dashboard-stages stack');
      stagesSection.append(node('h2', 'مراحل المحادثات'));
      const stats = node('div', '', 'dashboard-stats');
      for (const [key, name] of Object.entries(stages)) {
        const stat = link('', inboxLink('stage:' + key), null, 'stat stack card card--default');
        stat.dir = 'rtl';
        stat.dataset.stage = key;
        const caption = node('span', name, 'muted');
        caption.prepend(icon(stageIcons[key]));
        stat.append(caption, node('strong', arabicNumber.format(data.counts[key])));
        stats.append(stat);
      }
      stagesSection.append(stats);
      const queue = node('div', '', 'dashboard-queue');
      for (const [name, count, glyph, href] of [
        [folderLabels.unreplied, data.counts.unreplied, 'chat', inboxLink('unreplied')],
        [folderLabels.owned, data.counts.owned, 'person', inboxLink('owned')],
        [folderLabels.unowned, data.counts.unowned, 'people', inboxLink('unowned')],
        [folderLabels.snoozed, data.counts.snoozed, 'clock', inboxLink('snoozed')],
        ['مهام متأخرة', data.overdue, 'tasks', '#tasks-page?filter=overdue'],
        ['كروت نواقص مفتوحة', data.shortages, 'box', '#shortages-page?filter=open'],
        ['اتوفرت ومستنية تبليغ', data.shortages_awaiting_notice ?? 0, 'box', '#shortages-page?filter=available'],
      ]) {
        const row = link('', href, null, 'dashboard-queue-row');
        const caption = node('span', name);
        caption.prepend(icon(glyph));
        row.append(caption, node('strong', arabicNumber.format(count)));
        queue.append(row);
      }
      const grid = node('div', '', 'dashboard-grid');
      const team = node('div', '', 'team-list');
      for (const member of data.team) {
        const row = node('div', '', 'team-row');
        const name = node('span', member.display_name);
        name.dir = 'auto';
        row.append(conversationViews.avatar(member.display_name, member.id), name, statusDot(member.online),
          link((member.online ? 'متصل' : 'بعيد') + ' · ' + arabicNumber.format(member.open),
            withQuery('#inbox-page', { folder: 'owner:' + member.id })));
        team.append(row);
      }
      const latest = node('div', '', 'stack');
      if (data.handover) {
        const handover = data.handover;
        const note = node('p', handover.note, 'handover-note');
        note.dir = 'auto';
        latest.append(node('strong', handover.author), timestamp(handover.created_at), note,
          link('عرض التسليم', withQuery('#handover-page', { handover: handover.id }), 'handover'));
      } else latest.append(empty('handover', 'مفيش تسليم وردية لسه.',
        link('تسليم الوردية', '#handover-page', null, 'button button--primary')));
      const operations = titlePanel('متابعة الشغل', queue);
      operations.dir = 'rtl';
      const people = titlePanel('الفريق · التذاكر المفتوحة', team);
      people.dir = 'rtl';
      grid.append(operations, people);
      const chartPanel = titlePanel('المحادثات', renderChart(data.series));
      const chartHeading = node('div', '', 'dashboard-card-head');
      chartHeading.append(chartPanel.firstElementChild, chip('آخر ١٤ يوم', 'default'));
      chartPanel.prepend(chartHeading);
      whole.append(stagesSection, grid, chartPanel, titlePanel('آخر تسليم وردية', latest));
      return whole;
    });
  }

  function renderContacts(data, tags) {
    const selectTag = byId('contact-tag-filter');
    const tagsKey = JSON.stringify(tags);
    if (selectTag.dataset.key !== tagsKey) {
      selectTag.dataset.key = tagsKey;
      selectTag.replaceChildren(new Option('كل الوسوم', ''), ...tags.map(tag => new Option(tag.name, tag.name)));
      selectTag.value = contactTag;
      contactTag = selectTag.value;
    }
    update(byId('contact-segments'), [data.counts, segment, contactTag], () => {
      const view = document.createDocumentFragment();
      view.append(node('h2', 'العملاء'), group('المجموعات', 'segments', Object.entries(segmentLabels)
        .map(([key, title], index) => folder(['people', 'plus', 'clock', 'inbox', 'tag', 'shield'][index],
          key === 'tagged' && contactTag ? title + ' ' + contactTag : title, data.counts[key], key, segment === key, () => {
            segment = key;
            if (contactId) go('#contacts-page');
            byId('contacts-page').dataset.pane = 'list';
            refreshPage();
            byId('contact-search').focus();
          }))));
      return view;
    });
    const admin = (profile?.role ?? account?.role) === 'admin';
    const filtered = segment !== 'all' || Boolean(contactTag || byId('contact-search').value.trim());
    update(byId('contacts-results'), [data.contacts, tags, admin, filtered], () => {
      if (!data.contacts.length) {
        if (filtered) return workspaceEmpty('people', 'مفيش عملاء مطابقين', 'جرّب اسم أو رقم تاني أو امسح الفلاتر.',
          button('امسح الفلاتر', 'close', () => {
            segment = 'all';
            contactTag = '';
            byId('contact-search').value = '';
            selectTag.value = '';
            refreshPage();
          }, 'primary'));
        const actions = [button('ضيف عميل', 'plus', openAdd, 'primary')];
        if (admin) actions.push(link('استورد عملاء', '#settings-page?panel=data', 'upload', 'button button--secondary'));
        return workspaceEmpty('people', 'مفيش عملاء لسه', 'ضيف عميل يدويًا أو استقبل أول رسالة علشان يظهر هنا.', ...actions);
      }
      const wrap = node('div', '', 'contact-table-wrap');
      const table = node('table', '', 'contacts-table');
      const heading = table.createTHead().insertRow();
      for (const name of ['الاسم', 'الموبايل', 'الوسوم', 'آخر رسالة', 'تذكرة مفتوحة']) {
        const cell = node('th', name);
        cell.scope = 'col';
        heading.append(cell);
      }
      const body = table.createTBody();
      for (const item of data.contacts) {
        const row = body.insertRow();
        const label = item.name || item.mobile || 'عميل';
        const person = link('', contactLink(item.id));
        person.classList.add('avatar-label');
        person.append(conversationViews.customerAvatar(label, item.id, item.avatar_version), node('bdi', label));
        row.insertCell().append(person);
        if (item.blocked) row.cells[0].append(' ', chip('محظور', 'danger'));
        row.insertCell().append(node('bdi', item.mobile || '—'));
        const badges = node('div', '', 'tag-strip');
        for (const name of item.tags) {
          const badge = chip(name, 'default', 'tag-chip');
          badge.prepend(tagMark(tags.find(tag => tag.name === name) || {}));
          badges.append(badge);
        }
        row.insertCell().append(badges);
        row.insertCell().append(timestamp(item.last_message));
        row.insertCell().append(item.open_ticket ? ticketLink(item.open_ticket) : node('span', '—'));
      }
      wrap.append(table);
      return wrap;
    });
  }

  function ticketLink(id, text = 'تذكرة ' + arabicNumber.format(id)) {
    const anchor = link(text, '/?ticket=' + id, 'chat');
    anchor.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openInboxTicket(id);
    });
    return anchor;
  }

  function openInboxTicket(id, message) {
    if (page !== '#inbox-page') go('#inbox-page');
    if (message) conversationViews.focusMessage(message);
    openTicket(id);
  }

  function newestActivity(a, b) {
    return Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id;
  }

  function showContact(id) {
    const detail = byId('contact-detail');
    const section = byId('contacts-page');
    if (contactId !== id) {
      contactId = id;
      contactDirty = false;
      renderKeys.delete(detail);
      if (id) detail.replaceChildren(skeleton());
      else detail.replaceChildren();
    }
    detail.hidden = !id;
    if (id) section.dataset.pane = 'detail';
    else if (section.dataset.pane === 'detail') section.dataset.pane = 'list';
  }

  function contactForm(data, tags) {
    const form = node('form', '', 'stack settings-form');
    const name = input('name', 'text', data.name || '');
    name.maxLength = 120;
    name.dir = 'auto';
    const notes = node('textarea', data.notes, 'textarea');
    notes.name = 'notes';
    notes.rows = 4;
    notes.maxLength = 64000;
    notes.dir = 'auto';
    const options = node('div', '', 'tag-picker');
    options.setAttribute('role', 'group');
    options.setAttribute('aria-label', 'الوسوم');
    tagPicker(options, tags, data.tags);
    const save = node('button', 'حفظ بطاقة العميل', 'button button--primary');
    save.prepend(icon('check'));
    const status = node('p');
    status.setAttribute('role', 'status');
    form.append(label('الاسم', name), label('الملاحظات', notes), node('span', 'الوسوم', 'label'), options, save, status);
    form.addEventListener('input', () => { contactDirty = true; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      perform(save, status, async () => {
        await request('/contacts/' + data.id, { name: name.value, notes: notes.value, tags: selectedTags(options) });
        if (contactId === data.id) {
          contactDirty = false;
          status.textContent = 'تم الحفظ.';
          refreshPage();
        }
      });
    });
    return form;
  }

  function workList(items, renderer, fallback) {
    if (!items.length) return node('p', fallback, 'muted');
    const list = node('ul', '', 'work-list');
    for (const item of items) {
      const row = node('li', '', 'work-row');
      row.append(renderer(item));
      list.append(row);
    }
    return list;
  }

  function contactAction(entry) {
    if (entry.kind === 'shortage') return shortageViews.activity(entry);
    if (entry.ticket_id) {
      if (entry.kind === 'note') return actionText(entry) + ' · ' + entry.detail;
      return actionText(entry);
    }
    const labels = { merge: 'دمج عميل', create: 'إضافة العميل', import: 'استيراد العميل', block: 'حظر العميل',
      unblock: 'إلغاء الحظر', edit: 'تعديل بطاقة العميل' };
    return labels[entry.kind] + ' · ' + entry.actor_name;
  }

  function duplicateRows(rows, keep) {
    const result = node('div', '', 'stack');
    for (const item of rows) {
      const row = node('div', '', 'settings-row');
      const compare = (target, source) => () => {
        conversationViews.compare(target, source, kept => {
          contactDirty = false;
          if (contactId === kept) refreshPage();
          else go(contactLink(kept));
        });
      };
      if (keep) {
        const other = keep === item.id ? [item.other_id, item.other_name, item.other_mobile] : [item.id, item.name, item.mobile];
        row.append(link((other[1] || 'عميل') + ' · ' + other[2], contactLink(other[0])),
          button('قارن وادمج', 'handover', compare(keep, other[0])));
      } else {
        row.append(link((item.name || 'عميل') + ' · ' + item.mobile, contactLink(item.id)),
          link((item.other_name || 'عميل') + ' · ' + item.other_mobile, contactLink(item.other_id)),
          button('قارن وادمج', 'handover', compare(item.id, item.other_id)));
      }
      result.append(row);
    }
    if (!rows.length) result.append(node('p', 'مفيش عملاء متشابهين.', 'muted'));
    return result;
  }

  function renderContact(data, tags, duplicates) {
    if (contactDirty) return;
    update(byId('contact-detail'), [data, tags, duplicates], () => {
      const root = node('div', '', 'stack');
      const header = node('header', '', 'contact-heading');
      const status = node('small');
      status.setAttribute('role', 'status');
      const actions = node('div', '', 'reply-actions');
      actions.append(link('رجوع للعملاء', '#contacts-page', 'back', 'button button--secondary'));
      if (duplicates) actions.append(button(data.blocked ? 'فك الحظر' : 'احظر العميل', 'shield', control => {
        if (!data.blocked && !confirm('تحظر العميل وتخفي تذاكره من المحادثات واللوحة؟')) return;
        perform(control, status, async () => {
          await request('/admin/contacts/' + data.id + '/block', { blocked: !data.blocked });
          contactDirty = false;
          refreshPage();
        });
      }, data.blocked ? 'secondary' : 'danger'));
      const name = data.name || data.mobile || 'ملف العميل';
      const person = node('h2', '', 'avatar-label');
      person.append(conversationViews.customerAvatar(name, data.id, data.avatar_version), node('bdi', name));
      actions.append(button('حدّث الصورة', 'handover', control => conversationViews.refreshAvatar(control, status, data.id), 'ghost'));
      header.append(person, actions);
      const meta = node('div', '', 'reply-actions');
      meta.append(node('bdi', data.mobile || 'مفيش رقم موبايل'), timestamp(data.last_message));
      for (const mobile of data.other_mobiles) meta.append(node('bdi', mobile));
      if (data.blocked) meta.append(chip('محظور', 'danger'));
      const grid = node('div', '', 'contact-grid');
      const notes = data.history.filter(entry => entry.kind === 'note');
      grid.append(titlePanel('بطاقة العميل', contactForm(data, tags)),
        titlePanel('التذاكر', workList(data.tickets, item => {
          const line = node('div', '', 'reply-actions');
          line.append(ticketLink(item.id), stageChip(item.stage), timestamp(item.opened_at));
          return line;
        }, 'مفيش تذاكر للعميل ده.')),
        titlePanel('المهام', workList(data.tasks, task =>
          button(task.title, 'tasks', () => workViews.openFromNotification(task.id), 'ghost'), 'مفيش مهام للعميل ده.')),
        titlePanel('كروت النواقص', workList(data.shortages, card =>
          link((card.items || []).map(item => item.text).join('، ') || 'كارت نواقص',
            withQuery('#shortages-page', { card: card.id }), 'box'), 'مفيش كروت نواقص للعميل ده.')),
        titlePanel('الملاحظات الداخلية', workList(notes, entry => node('span', contactAction(entry)), 'مفيش ملاحظات داخلية.')),
        titlePanel('السجل', workList([...data.history.filter(entry => entry.kind !== 'note'), ...(data.shortage_events || [])]
          .sort(newestActivity), entry => {
          const line = node('div', '', 'stack');
          line.append(node('span', contactAction(entry)), timestamp(entry.created_at));
          return line;
        }, 'مفيش نشاط مسجل.')));
      if (duplicates?.length) grid.append(titlePanel('عملاء متشابهين', duplicateRows(duplicates, data.id)));
      root.append(header, meta, status, grid);
      return root;
    });
  }

  async function refreshPage() {
    const version = ++refreshVersion;
    const visible = () => version === refreshVersion;
    const target = {
      '#dashboard-page': 'dashboard-body', '#inbox-page': 'inbox-results', '#contacts-page': contactId ? 'contact-detail' : 'contacts-results',
    }[page];
    if (target && !byId(target).children.length) byId(target).append(skeleton());
    try {
      if (page === '#dashboard-page') {
        const data = await request('/dashboard');
        if (visible()) renderDashboard(data);
      } else if (page === '#inbox-page') {
        const filters = new URLSearchParams({
          folder: inboxFolder, q: byId('inbox-search').value.trim(), sort: byId('inbox-sort').value, ...inboxDate,
        });
        if (!groupFolder(inboxFolder) && !inboxFolder.startsWith('custom:') && !inboxDate.date) {
          filters.set('filters', JSON.stringify(inboxFilters));
        }
        const data = await request('/inbox?' + filters);
        if (visible()) renderInbox(data);
      } else if (page === '#contacts-page') {
        const id = contactId;
        const [data, tags, existing, duplicates] = await Promise.all([
          request('/contacts?' + new URLSearchParams({ q: byId('contact-search').value.trim(), tag: contactTag, segment })),
          request('/tags'),
          id ? request('/contacts/' + id) : null,
          id && (profile?.role === 'admin' || account?.role === 'admin') ? request('/admin/contacts/duplicates?contact=' + id) : null,
        ]);
        if (visible()) {
          renderContacts(data, tags);
          if (existing) renderContact(existing, tags, duplicates);
        }
      }
    } catch (error) {
      if (visible() && target) {
        const container = byId(target);
        renderKeys.delete(container);
        container.replaceChildren(empty('help', error.message, button('حاول تاني', 'handover', refreshPage, 'primary')));
      }
    }
  }

  function mountTicket(ticket) {
    const inline = page === '#inbox-page';
    const parent = inline ? byId('inbox-thread') : byId('ticket-home');
    if (ticket.parentElement !== parent) {
      if (ticket.open) ticket.close();
      parent.append(ticket);
    }
    ticket.classList.toggle('ticket-inline', inline);
    byId('inbox-prompt').hidden = inline;
    if (inline) byId('inbox-page').dataset.pane = 'thread';
    if (!ticket.open) {
      if (inline) ticket.show();
      else ticket.showModal();
    }
    byId('ticket-name').focus({ preventScroll: true });
  }

  function ticketClosed(id) {
    byId('inbox-prompt').hidden = false;
    if (page === '#inbox-page') {
      byId('inbox-page').dataset.pane = 'list';
      byId('inbox-results').querySelector('[data-focus-key="inbox-' + id + '"]')?.focus({ preventScroll: true });
    } else byId('board').querySelector('.card[data-id="' + id + '"]')?.focus({ preventScroll: true });
  }

  function groupClosed(id) {
    byId('inbox-prompt').hidden = false;
    byId('inbox-page').dataset.pane = 'list';
    byId('inbox-results').querySelector('[data-focus-key="group-' + id + '"]')?.focus({ preventScroll: true });
  }

  function ticketProfile(ticket) {
    byId('full-contact').href = contactLink(ticket.contact_id);
    const tickets = (ticket.tickets || []).slice().reverse();
    update(byId('other-tickets'), [ticket.id, tickets], () => {
      const group = document.createDocumentFragment();
      for (const entry of tickets) {
        const row = node('div', '', 'customer-channel-row');
        const date = dateOnly.format(new Date(entry.opened_at));
        row.append(entry.id === ticket.id ? node('span', 'الحالية · ' + date)
          : ticketLink(entry.id, date), stageChip(entry.stage), chip(channelName(entry.channel_id), 'default'));
        group.append(row);
      }
      return group;
    });
    const activity = [...(ticket.actions || []), ...(ticket.shortage_events || [])].sort(newestActivity);
    update(byId('profile-events'), activity, () => workList(activity, entry => {
      const line = node('div', '', 'stack');
      line.append(node('span', contactAction(entry)), timestamp(entry.created_at));
      return line;
    }, 'مفيش نشاط مسجل.'));
  }

  async function closing(id) {
    if (selected === id && currentTicket?.stage === 'done') return;
    const modal = byId('close-ticket');
    if (modal.open) return;
    closeId = id;
    const form = byId('close-ticket-form');
    form.reset();
    form.elements.category.replaceChildren(new Option('جارٍ تحميل الفئات…', ''));
    form.querySelector('button[type="submit"]').disabled = true;
    feedback('close-ticket-error', '');
    modal.showModal();
    try {
      const categories = await request('/closing-categories');
      if (!modal.open || closeId !== id) return;
      form.elements.category.replaceChildren(new Option('اختار فئة الإغلاق', ''),
        ...categories.map(category => new Option(category.name, category.id)));
      form.querySelector('button[type="submit"]').disabled = categories.length === 0;
      if (!categories.length) feedback('close-ticket-error', 'اطلب من المدير يضيف فئة إغلاق.');
    } catch (error) {
      feedback('close-ticket-error', error.message);
    }
  }

  async function perform(control, status, action) {
    if (control.disabled) return;
    control.disabled = true;
    status.textContent = '';
    status.hidden = false;
    try {
      await action();
    } catch (error) {
      status.textContent = error.message;
      status.className = 'error alert alert--danger';
    } finally {
      control.disabled = false;
    }
  }

  function openAdd() {
    byId('contact-add-form').reset();
    feedback('contact-add-error', '');
    byId('contact-add-dialog').showModal();
  }

  async function refreshProfile() {
    if (activeProfileRequest) return;
    activeProfileRequest = true;
    try {
      const previous = profile;
      profile = await request('/profile');
      byId('density-setting').value = profile.density;
      document.body.dataset.density = profile.density;
      if (!previous) {
        searchPrefs = { ...profile.search_state, ...searchPrefs };
        inboxFilters = searchPrefs.inbox_filters || {};
        byId('inbox-search').value = searchPrefs.inbox_q || '';
        byId('inbox-sort').value = searchPrefs.inbox_sort || 'newest';
        if (page === '#inbox-page') refreshPage();
      }
      soundEnabled = profile.notification_settings.sound;
      byId('account-name').textContent = profile.display_name;
      const accountAvatar = byId('account-avatar');
      accountAvatar.textContent = Array.from(profile.display_name.trim())[0] || '؟';
      accountAvatar.dataset.palette = conversationViews.avatarTone(profile.id, profile.display_name);
      byId('rail-status').dataset.online = String(profile.online);
      byId('desk-status').querySelector('.status-dot').dataset.online = String(profile.online);
      byId('desk-status-text').textContent = profile.online ? 'متصل' : 'بعيد';
      byId('status-setting').value = profile.online ? 'online' : 'away';
      const panelPresence = byId('settings-profile-presence');
      if (panelPresence) {
        panelPresence.querySelector('.status-dot').dataset.online = String(profile.online);
        panelPresence.querySelector('span:last-child').textContent = profile.online ? 'متصل' : 'بعيد';
      }
      if (!previous && routeKey === location.href && !location.hash && !location.search && profile.default_view) {
        window.history.replaceState(null, '', '/#' + profile.default_view + '-page');
        dispatchEvent(new Event('hashchange'));
      }
      if (!previous && page === '#settings-page') openSettings(settingsPanel);
      if (!previous && page === '#contacts-page' && contactId) refreshPage();
    } catch {
      // The workspace surfaces connectivity and authentication errors.
    } finally {
      activeProfileRequest = false;
    }
  }

  function refreshProduct() {
    return Promise.all([refreshProfile(), refreshPage()]);
  }

  function settingsForm(title, controls, save, glyph = 'check') {
    const form = node('form', '', 'stack settings-form');
    const status = node('p');
    status.setAttribute('role', 'status');
    const submit = node('button', title, 'button button--primary');
    submit.type = 'submit';
    submit.prepend(icon(glyph));
    form.append(...controls, submit, status);
    form.addEventListener('submit', event => {
      event.preventDefault();
      status.className = '';
      perform(submit, status, async () => {
        await save();
        if (status.isConnected) {
          status.textContent = 'تم الحفظ.';
          status.className = 'alert alert--success';
        }
      });
    });
    return form;
  }

  function choice(name, text, checked) {
    const checkbox = input(name, 'checkbox');
    checkbox.className = '';
    checkbox.checked = checked;
    const option = node('label', '', 'settings-choice');
    option.append(checkbox, node('span', text));
    return { checkbox, option };
  }

  function preferenceForm() {
    const content = node('div', '', 'stack');
    const identity = node('div', '', 'settings-profile-identity');
    const person = node('div');
    const name = node('strong', profile.display_name);
    name.dir = 'auto';
    const username = node('small', '@' + profile.username);
    username.dir = 'auto';
    person.append(name, username);
    const presence = button('', null, () => byId('account-open').click(), 'secondary');
    presence.id = 'settings-profile-presence';
    presence.classList.add('settings-profile-presence');
    presence.append(statusDot(profile.online), node('span', profile.online ? 'متصل' : 'بعيد'));
    identity.append(conversationViews.avatar(profile.display_name, profile.id), person, presence);
    const view = node('select', '', 'input');
    view.append(new Option('الرئيسية', ''), new Option('المحادثات', 'inbox'), new Option('اللوحة', 'board'));
    view.value = profile.default_view || '';
    const density = node('select', '', 'input');
    density.append(new Option('مريح', 'comfortable'), new Option('مضغوط', 'compact'));
    density.value = profile.density;
    const preferences = settingsForm('حفظ', [label('الصفحة عند الدخول', view), label('كثافة العرض', density)], async () => {
      await request('/profile', { default_view: view.value || null, density: density.value });
      refreshProfile();
    });
    const security = node('div', '', 'settings-profile-security');
    security.append(button('غيّر كلمة المرور', 'lock', () => byId('change-password').click()),
      link('التحقق بخطوتين', '#settings-page?panel=security', 'shield', 'button button--secondary'),
      chip(profile.totp_enabled ? 'مفعّل' : 'متوقف', profile.totp_enabled ? 'success' : 'default'));
    const themes = node('div', '', 'settings-theme-options');
    for (const [mode, title, previews] of [
      ['system', 'حسب الجهاز', ['light', 'dark']], ['light', 'فاتح', ['light', 'light']], ['dark', 'داكن', ['dark', 'dark']],
    ]) {
      const option = button('', null, () => deskTheme.set(mode), 'secondary');
      option.classList.add('theme-option');
      option.dataset.themeOption = mode;
      option.setAttribute('aria-pressed', String(deskTheme.current() === mode));
      const preview = node('span', '', 'theme-preview');
      const caption = node('span', title, 'theme-option-label');
      caption.dir = 'rtl';
      preview.setAttribute('aria-hidden', 'true');
      for (const appearance of previews) {
        const sample = node('span');
        sample.dataset.preview = appearance;
        preview.append(sample);
      }
      option.append(preview, caption);
      themes.append(option);
    }
    content.append(identity, preferences, security, node('h3', 'المظهر'), themes);
    return content;
  }

  function notificationsForm() {
    const options = [
      ['mine', 'رسالة جديدة على تذكرة بتاعتي'],
      ['unowned', 'رسالة جديدة على تذكرة من غير صاحب'],
      ['mention', 'زميل أشار لي'],
      ['task', 'موعد مهمة'],
      ['handover', 'تسليم وردية جديد'],
      ['snooze', 'محادثة مؤجلة رجعت للقائمة'],
      ['sound', 'صوت التنبيه جوّه التطبيق'],
    ].map(([key, text]) => [key, choice(key, text, profile.notification_settings[key])]);
    return settingsForm('حفظ التنبيهات', options.map(([, item]) => item.option), async () => {
      const values = Object.fromEntries(options.map(([key, item]) => [key, item.checkbox.checked]));
      await request('/profile', { notification_settings: values });
      soundEnabled = values.sound;
      unlockChime();
      refreshProfile();
    });
  }

  function recoveryList(codes) {
    const view = node('div', '', 'stack');
    const list = node('ul', '', 'recovery-codes');
    for (const code of codes) {
      const item = node('li');
      const value = node('code', code);
      value.dir = 'ltr';
      item.append(value);
      list.append(item);
    }
    view.append(node('h3', 'أكواد الاسترداد'), node('p', 'احفظ الأكواد في مكان آمن. كل كود ينفع مرة واحدة.'),
      list, button('حفظ الأكواد في ملف', 'download', () => {
        const url = URL.createObjectURL(new Blob([codes.join('\n') + '\n'], { type: 'text/plain' }));
        const download = link('', url);
        download.download = 'pharmacy-recovery-codes.txt';
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }));
    return view;
  }

  function securityForm() {
    const view = node('div', '', 'stack');
    if (profile.totp_enabled) {
      view.append(chip('التحقق بخطوتين شغّال', 'success'));
      if (profile.totp_required) view.append(node('p', 'التحقق بخطوتين مطلوب لحسابات المديرين.'));
      else {
        const password = input('password', 'password');
        const code = input('code');
        password.required = code.required = true;
        password.autocomplete = 'current-password';
        code.autocomplete = 'one-time-code';
        code.maxLength = 32;
        code.dir = 'ltr';
        view.append(settingsForm('أوقف التحقق بخطوتين', [label('كلمة المرور الحالية', password),
          label('الرمز أو كود الاسترداد', code)], async () => {
          await request('/totp/disable', { password: password.value, code: code.value });
          await refreshProfile();
          openSettings('security');
        }, 'shield'));
      }
    } else {
      const password = input('password', 'password');
      password.autocomplete = 'current-password';
      password.required = true;
      view.append(settingsForm('ابدأ الإعداد', [label('كلمة المرور الحالية', password)], async () => {
        const setup = await request('/totp/setup', { password: password.value });
        password.value = '';
        const image = node('img', '', 'qr-image');
        image.alt = 'رمز QR لتطبيق التحقق';
        image.src = setup.qr;
        const secret = node('code', setup.secret);
        secret.dir = 'ltr';
        const code = input('code');
        code.required = true;
        code.maxLength = 6;
        code.pattern = '[0-9]{6}';
        code.inputMode = 'numeric';
        code.dir = 'ltr';
        code.autocomplete = 'one-time-code';
        view.replaceChildren(node('p', 'امسح الرمز بتطبيق التحقق أو اكتب مفتاح الإعداد.'), image, secret,
          settingsForm('فعّل التحقق', [label('الرمز من التطبيق', code)], async () => {
            const result = await request('/totp/activate', { code: code.value });
            await refreshProfile();
            view.replaceChildren(recoveryList(result.recovery_codes));
          }, 'shield'));
        code.focus();
      }, 'shield'));
    }
    return view;
  }

  function adminSecurity(settings) {
    const flag = choice('required', 'التحقق بخطوتين مطلوب لحسابات المديرين', settings.require_admin_totp);
    return settingsForm('حفظ سياسة الدخول', [flag.option],
      () => request('/admin/desk-settings/require-totp', { required: flag.checkbox.checked }), 'shield');
  }

  function autoCloseForm(settings) {
    const flag = choice('enabled', 'فعّل قفل التذاكر تلقائيًا', settings.auto_close_days !== null);
    const days = input('days', 'number', settings.auto_close_days || 7);
    days.min = 1;
    days.max = 365;
    days.required = true;
    days.disabled = !flag.checkbox.checked;
    flag.checkbox.addEventListener('change', () => { days.disabled = !flag.checkbox.checked; });
    return settingsForm('حفظ القفل التلقائي', [flag.option, label('عدد الأيام من آخر رسالة للعميل', days)],
      () => request('/admin/desk-settings/auto-close', { days: flag.checkbox.checked ? Number(days.value) : null }), 'clock');
  }

  function managedList(items, category) {
    const view = node('div', '', 'stack');
    const path = category ? '/admin/closing-categories' : '/admin/tags';
    const name = input('name');
    name.maxLength = category ? 80 : 32;
    name.required = true;
    const colour = input('colour', 'color', '#71717a');
    const active = choice('active', 'متاحة عند الإغلاق', true);
    let editing = null;
    const form = settingsForm(category ? 'ضيف فئة' : 'ضيف وسم',
      [label(category ? 'اسم الفئة' : 'اسم الوسم', name), category ? active.option : label('اللون', colour)], async () => {
        await request(path + (editing ? '/' + editing : ''),
          category ? { name: name.value, active: active.checkbox.checked } : { name: name.value, colour: colour.value });
        openSettings(settingsPanel);
      }, 'plus');
    view.append(form);
    for (const item of items) {
      const row = node('div', '', 'settings-row');
      if (!category) row.append(tagMark(item));
      row.append(node('strong', item.name));
      if (category) row.append(chip(item.system ? 'النظام' : item.active ? 'متاحة' : 'موقوفة', 'default'));
      if (!item.system) row.append(button('عدّل', category ? 'check' : 'tag', () => {
        editing = item.id;
        name.value = item.name;
        if (category) active.checkbox.checked = item.active;
        else colour.value = item.colour;
        form.querySelector('button[type="submit"]').textContent = 'حفظ التعديل';
        name.focus();
      }));
      if (!category) {
        const status = node('small');
        status.setAttribute('role', 'status');
        row.append(button('احذف', 'close', control => {
          if (confirm('تحذف الوسم من كل بطاقات العملاء؟')) perform(control, status, async () => {
            await request(path + '/' + item.id + '/delete', {});
            openSettings('tags');
          });
        }, 'danger'), status);
      }
      view.append(row);
    }
    return view;
  }

  function dataTools(duplicates) {
    const box = node('div', '', 'stack');
    const file = input('csv', 'file');
    file.required = true;
    file.accept = '.csv,text/csv';
    const status = node('p');
    status.setAttribute('role', 'status');
    const form = settingsForm('استورد العملاء', [label('ملف CSV بترميز UTF-8', file),
      node('small', 'الأعمدة المطلوبة name و mobile. ملف التصدير ينفع كقالب.'), status], async () => {
      const selected = file.files[0];
      if (selected.size > 8_000_000) throw new Error('اختار ملف أصغر من ٨ ميجابايت.');
      const result = await request('/admin/contacts/import', { csv: await selected.text() });
      file.value = '';
      status.textContent = 'تم استيراد ' + arabicNumber.format(result.imported) + ' عميل.';
      byId('duplicate-list').replaceChildren(duplicateRows(await request('/admin/contacts/duplicates'), null));
    }, 'upload');
    const list = node('div');
    list.id = 'duplicate-list';
    list.append(duplicateRows(duplicates, null));
    box.append(link('نزّل ملف العملاء', '/api/admin/contacts/export', 'download', 'button button--secondary'),
      form, titlePanel('عملاء متشابهين', list));
    return box;
  }

  function showChannelDialog(title, content) {
    const modal = byId('channel-dialog');
    byId('channel-dialog-title').textContent = title;
    byId('channel-dialog-body').replaceChildren(content);
    if (!modal.open) modal.showModal();
    return modal;
  }

  function channelPath(id, action) {
    return '/admin/channels/' + encodeURIComponent(id) + '/' + action;
  }

  function showChannelPairing(channel) {
    const content = node('div', '', 'stack channel-pairing');
    const name = node('strong', channel.label);
    name.dir = 'auto';
    const steps = node('ol', '', 'channel-steps');
    for (const step of ['افتح واتساب على الموبايل', 'اختار الأجهزة المرتبطة', 'اختار ربط جهاز وامسح الباركود']) {
      steps.append(node('li', step));
    }
    const image = node('img', '', 'qr-image');
    image.alt = 'باركود ربط واتساب';
    image.hidden = true;
    const status = node('p', labels[channel.state], 'muted');
    status.setAttribute('role', 'status');
    content.append(name, steps, image, status);
    const modal = showChannelDialog('ربط واتساب', content);
    let timer;
    modal.addEventListener('close', () => {
      clearTimeout(timer);
      image.removeAttribute('src');
    }, { once: true });

    async function poll() {
      if (!modal.open || !content.isConnected) return;
      try {
        const current = await request(channelPath(channel.id, 'pairing'));
        if (!modal.open || !content.isConnected) return;
        image.hidden = !current.image;
        if (current.image && image.src !== current.image) image.src = current.image;
        if (!current.image) image.removeAttribute('src');
        steps.hidden = current.state === 'connected' || current.state === 'logged_out';
        if (current.state === 'connected') {
          status.replaceChildren('تم ربط واتساب');
          if (current.phone) status.append(' · ', phoneLabel(current.phone));
          status.className = 'alert alert--success';
          if (current.phone) return;
        } else {
          status.textContent = current.state === 'disconnected' ? 'الاتصال انقطع. راجع حالة القناة من الإعدادات.' : labels[current.state];
          status.className = 'muted';
          if (!current.enabled || current.state === 'logged_out') return;
        }
      } catch (error) {
        if (!modal.open || !content.isConnected) return;
        image.hidden = true;
        image.removeAttribute('src');
        status.textContent = error.message;
      }
      timer = setTimeout(poll, 1500);
    }
    poll();
  }

  function phoneLabel(phone) {
    const number = node('bdi', '+' + phone);
    number.dir = 'ltr';
    return number;
  }

  function editChannelName(channel) {
    const input = node('input', '', 'input');
    input.value = channel?.label || '';
    input.dir = 'auto';
    input.required = true;
    input.maxLength = 80;
    const name = node('label', 'اسم القناة', 'label');
    name.append(input);
    const controls = [name];
    if (!channel) {
      const official = button('ربط رسمي من ميتا (قريباً)', 'lock', () => {}, 'secondary');
      official.disabled = true;
      controls.push(official);
    }
    const form = settingsForm(channel ? 'احفظ الاسم' : 'اعرض باركود الربط', controls, async () => {
      const saved = await request(channel ? channelPath(channel.id, 'rename') : '/admin/channels', { name: input.value });
      refreshChannels();
      if (!channel) showChannelPairing(saved);
      else byId('channel-dialog').close();
    }, channel ? 'check' : 'phone');
    showChannelDialog(channel ? 'غيّر اسم القناة' : 'ضيف رقم', form);
    input.focus();
  }

  function confirmChannelLogout(channel) {
    const prompt = node('p', 'هتسجل خروج الجهاز ده من واتساب ');
    prompt.append(node('bdi', channel.label), '. علشان تستخدم القناة تاني، لازم تمسح باركود جديد.');
    const cancel = button('إلغاء', 'close', () => byId('channel-dialog').close(), 'secondary');
    const form = settingsForm('افصل الجهاز', [prompt, cancel], async () => {
      await request(channelPath(channel.id, 'logout'), {});
      byId('channel-dialog').close();
      refreshChannels();
    }, 'logout');
    showChannelDialog('تأكيد فصل واتساب', form);
    cancel.focus();
  }

  function channelSettings(channels) {
    const content = node('div', '', 'stack');
    content.append(button('ضيف رقم', 'plus', () => editChannelName(), 'primary'));
    for (const channel of channels) {
      const row = node('article', '', 'stack channel-settings-row');
      const heading = node('div', '', 'channel-settings-heading');
      heading.append(icon('phone'), node('bdi', channel.label, 'channel-heading'),
        chip(labels[channel.state], channel.state === 'connected' ? 'success' : 'default'));
      const meta = node('p', '', 'muted channel-settings-meta');
      if (channel.phone) meta.append(phoneLabel(channel.phone), ' · ');
      meta.append('آخر اتصال ', channel.last_connected_at ? timestamp(channel.last_connected_at) : 'لسه مفيش');
      const actions = node('div', '', 'reply-actions');
      const status = node('p');
      status.setAttribute('role', 'status');
      const showGroups = input('show_groups', 'checkbox');
      showGroups.setAttribute('role', 'switch');
      showGroups.checked = channel.show_groups !== false;
      const groupsLabel = node('label', '', 'channel-groups-setting');
      groupsLabel.append(showGroups, 'اعرض الجروبات');
      showGroups.addEventListener('change', async () => {
        const enabled = showGroups.checked;
        await perform(showGroups, status, async () => {
          const saved = await request(channelPath(channel.id, 'groups'), { show_groups: enabled });
          channel.show_groups = saved.show_groups;
        });
        showGroups.checked = channel.show_groups !== false;
      });
      async function change(control, action, pairing = false) {
        await perform(control, status, async () => {
          const updated = await request(channelPath(channel.id, action), {});
          if (pairing || (action === 'start' && !updated.last_connected_at)) showChannelPairing(updated);
          refreshChannels();
        });
      }
      actions.append(button('غيّر الاسم', 'settings', () => editChannelName(channel), 'ghost'));
      if (channel.state === 'logged_out') {
        actions.append(button('اربط تاني', 'phone', control => change(control, 'relink', true), 'primary'));
      } else {
        if (channel.state === 'awaiting_scan' || (channel.state === 'connecting' && !channel.last_connected_at)) {
          actions.append(button('اعرض الباركود', 'phone', () => showChannelPairing(channel), 'secondary'));
        }
        if (channel.enabled && channel.state === 'disconnected') {
          actions.append(button('حاول تاني', 'handover', control => change(control, 'start'), 'secondary'));
        }
        actions.append(channel.enabled ? button('وقّف مؤقتاً', 'clock', control => change(control, 'stop'), 'secondary')
          : button('شغّل', 'arrive', control => change(control, 'start'), 'secondary'));
        if (channel.state === 'connected') actions.append(button('افصل', 'logout', () => confirmChannelLogout(channel), 'ghost'));
      }
      row.append(heading, meta, groupsLabel, actions, status);
      content.append(row);
    }
    return content;
  }

  async function openSettings(name) {
    const version = ++settingsVersion;
    const main = byId('settings-content');
    const parking = byId('settings-parking');
    for (const section of main.querySelectorAll('#settings-people, #settings-snippets')) parking.append(section);
    main.replaceChildren(skeleton());
    if (!profile) return;
    const personal = ['view', 'notifications', 'security'];
    const workspace = profile.role === 'admin' ? ['channels', 'people', 'tags', 'categories', 'snippets', 'auto', 'data'] : [];
    const keys = [...personal, ...workspace];
    const panel = keys.includes(name) ? name : 'view';
    settingsPanel = panel;
    update(byId('settings-nav'), [keys, panel], () => {
      const view = document.createDocumentFragment();
      const item = key => {
        const [title, glyph] = settingLabels[key];
        return folder(glyph, title, null, key, key === panel, () => go(withQuery('#settings-page', { panel: key })));
      };
      view.append(group('إعدادات الحساب', 'personal-settings', personal.map(item)));
      if (workspace.length) view.append(group('مساحة العمل', 'workspace-settings', workspace.map(item)));
      return view;
    });
    try {
      let content;
      if (panel === 'view') content = preferenceForm();
      else if (panel === 'notifications') content = notificationsForm();
      else if (panel === 'channels') content = channelSettings(await request('/admin/channels'));
      else if (panel === 'people' || panel === 'snippets') {
        main.replaceChildren(byId('settings-' + panel));
        adminViews.load(panel);
        return;
      } else if (panel === 'security') {
        content = securityForm();
        if (profile.role === 'admin') content.append(adminSecurity(await request('/admin/desk-settings')));
      } else if (panel === 'auto') content = autoCloseForm(await request('/admin/desk-settings'));
      else if (panel === 'tags') content = managedList(await request('/tags'), false);
      else if (panel === 'categories') content = managedList(await request('/admin/closing-categories'), true);
      else if (panel === 'data') content = dataTools(await request('/admin/contacts/duplicates'));
      if (page !== '#settings-page' || version !== settingsVersion) return;
      main.replaceChildren(titlePanel(settingLabels[panel][0], content));
    } catch (error) {
      if (page === '#settings-page' && version === settingsVersion) {
        main.replaceChildren(empty('settings', error.message, button('حاول تاني', 'handover', () => openSettings(panel), 'primary')));
      }
    }
  }

  function initCommands() {
    const modal = byId('command-dialog');
    const query = byId('command-query');
    const results = byId('command-results');
    let version = 0;
    let delay;
    const categories = () => searchPrefs.categories || Object.keys(searchTypes);
    function showCategories() {
      update(byId('command-categories'), categories(), () => {
        const group = document.createDocumentFragment();
        for (const [key, [title, glyph]] of Object.entries(searchTypes)) {
          const active = categories().includes(key);
          const entry = button(title, glyph, () => {
            const next = active ? categories().filter(kind => kind !== key) : [...categories(), key];
            saveSearch({ categories: next });
            showCategories();
            fill();
          }, 'ghost');
          entry.dataset.focusKey = key;
          entry.setAttribute('aria-pressed', String(active));
          group.append(entry);
        }
        return group;
      });
    }
    async function fill() {
      const current = ++version;
      const value = query.value.trim();
      const parts = Array.from(byId('workspace-nav').querySelectorAll('a'))
        .filter(item => !value || item.dataset.label.includes(value))
        .map(item => button(item.dataset.label, item.dataset.icon, () => { modal.close(); go(item.hash); }, 'ghost'));
      if (value) results.replaceChildren(skeleton());
      try {
        const rows = value ? await request('/search?' + new URLSearchParams({ q: value, categories: categories().join(',') })) : [];
        if (current !== version || !modal.open) return;
        for (const item of rows) {
          const [label, glyph] = searchTypes[item.kind];
          const result = button(label + ' · ' + item.title, item.contact_id ? null : glyph, () => {
            modal.close();
            if (item.kind === 'contact') go(contactLink(item.id));
            else if (item.kind === 'ticket' || item.kind === 'message') {
              go('#inbox-page');
              if (item.kind === 'message') conversationViews.focusMessage(item.id);
              openTicket(item.ticket_id || item.id);
            } else if (item.kind === 'task') {
              go('#tasks-page');
              workViews.openFromNotification(item.id);
            } else go(withQuery('#shortages-page', { card: item.id }));
          }, 'ghost');
          if (item.contact_id) result.prepend(conversationViews.customerAvatar(item.avatar_name, item.contact_id, item.avatar_version));
          parts.push(result);
        }
        results.replaceChildren(...(parts.length ? parts : [node('p', 'مفيش نتائج للبحث ده.', 'muted')]));
      } catch (error) {
        if (current === version && modal.open) results.replaceChildren(node('p', error.message, 'error'));
      }
    }
    function openSearch() {
      if (modal.open) return query.focus();
      query.value = searchPrefs.q || '';
      modal.showModal();
      showCategories();
      fill();
      query.focus();
    }
    function openHelp() {
      byId('account-menu').close();
      if (!byId('shortcut-dialog').open) byId('shortcut-dialog').showModal();
    }
    byId('command-open').addEventListener('click', openSearch);
    byId('shortcut-open').addEventListener('click', openHelp);
    query.addEventListener('input', () => {
      version++;
      clearTimeout(delay);
      saveSearch({ q: query.value });
      delay = setTimeout(fill, 150);
    });
    byId('clear-command').addEventListener('click', () => {
      clearTimeout(delay);
      query.value = '';
      saveSearch({ q: '', categories: Object.keys(searchTypes) });
      clearInboxSearch();
      showCategories();
      fill();
      query.focus();
    });
    modal.addEventListener('keydown', event => {
      const buttons = Array.from(results.querySelectorAll('button'));
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const target = event.key === 'ArrowDown' ? index + 1 : index - 1;
        (buttons[target] || query).focus();
      } else if (event.key === 'Enter' && event.target === query) {
        event.preventDefault();
        buttons[0].click();
      }
    });
    document.addEventListener('keydown', event => {
      if (event.isComposing || event.defaultPrevented || event.altKey) return;
      const key = event.key.toLowerCase();
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier && key === 'k') {
        event.preventDefault();
        openSearch();
        return;
      }
      const typing = event.target.matches('input, textarea, select, [contenteditable]');
      const dialogOpen = Array.from(document.querySelectorAll('dialog[open]')).some(item => item !== dialog);
      if (dialogOpen) return;
      let action;
      if (modifier && key === 'm' && currentTicket) action = () => conversationViews.quick(currentTicket, 'assign');
      else if (modifier && key === 'l' && currentTicket) action = focusStage;
      else if (!modifier && !typing) {
        if (key === '?') action = openHelp;
        else if ((key === 'j' || key === 'k') && page === '#inbox-page') action = () => {
          const groups = groupFolder(inboxFolder);
          const index = inboxRows.findIndex(item => item.id === (groups ? groupViews.active() : selected));
          const offset = index < 0 ? (key === 'j' ? 0 : inboxRows.length - 1) : index + (key === 'j' ? 1 : -1);
          if (inboxRows[offset]) (groups ? groupViews.open : openTicket)(inboxRows[offset].id);
        };
        else if (currentTicket && key === 's') action = focusStage;
        else if (currentTicket && key === 'c') action = () => closing(selected);
        else if (currentTicket && key === 'r') action = () => {
          byId('composer-reply-tab').click();
          reply.focus();
        };
      }
      if (action) {
        event.preventDefault();
        action();
      }
    });
  }

  function focusStage() {
    conversationViews.quick(currentTicket, 'stage');
  }

  function refreshChannels() {
    if (page === '#settings-page' && settingsPanel === 'channels') openSettings('channels');
    if (page === '#inbox-page' || page === '#dashboard-page') refreshPage();
  }

  function init() {
    for (const element of document.querySelectorAll('[data-icon]')) element.prepend(icon(element.dataset.icon));
    for (const [id, glyph] of [['send', 'send'], ['new-shortage', 'plus']]) {
      byId(id).prepend(icon(glyph));
    }
    conversationViews.init();
    groupViews.init();
    byId('inbox-prompt').append(skeleton());
    byId('back-folders').addEventListener('click', () => { byId('inbox-page').dataset.pane = 'folders'; });
    byId('back-segments').addEventListener('click', () => { byId('contacts-page').dataset.pane = 'folders'; });
    const scheduleSearch = event => {
      if (event.target.id === 'inbox-search') saveSearch({ inbox_q: event.target.value });
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refreshPage, 160);
    };
    for (const id of ['inbox-search', 'contact-search']) byId(id).addEventListener('input', scheduleSearch);
    byId('inbox-sort').addEventListener('change', event => {
      saveSearch({ inbox_sort: event.target.value });
      refreshPage();
    });
    byId('inbox-clear').addEventListener('click', clearInboxSearch);
    byId('inbox-filter-open').addEventListener('click', openInboxFilters);
    byId('inbox-refinements').addEventListener('submit', event => {
      event.preventDefault();
      const form = event.target;
      inboxFilters = {};
      for (const key of ['stage', 'owner', 'channel', 'tag', 'snoozed']) {
        const value = form.elements[key].value;
        if (value && value !== 'active') inboxFilters[key] = value;
      }
      if (form.elements.unreplied.checked) inboxFilters.unreplied = true;
      saveSearch({ inbox_filters: inboxFilters });
      byId('inbox-filter-dialog').close();
      selectFolder('all');
    });
    byId('folder-form').addEventListener('submit', event => {
      event.preventDefault();
      const form = event.target;
      perform(form.querySelector('button'), byId('folder-error'), async () => {
        const item = await request('/inbox/folders' + (folderDraft.id ? '/' + folderDraft.id : ''), {
          name: form.elements.name.value, shared: form.elements.shared.checked, filters: folderDraft.filters,
        });
        byId('folder-dialog').close();
        selectFolder('custom:' + item.id);
      });
    });
    byId('contact-tag-filter').addEventListener('change', event => { contactTag = event.target.value; refreshPage(); });
    byId('add-contact').addEventListener('click', openAdd);
    byId('contact-add-form').addEventListener('submit', event => {
      event.preventDefault();
      const form = event.target;
      perform(form.querySelector('button'), byId('contact-add-error'), async () => {
        const item = await request('/contacts', { name: form.elements.name.value, mobile: form.elements.mobile.value });
        byId('contact-add-dialog').close();
        go(contactLink(item.id));
      });
    });
    byId('close-ticket-form').addEventListener('submit', event => {
      event.preventDefault();
      const form = event.target;
      perform(form.querySelector('button'), byId('close-ticket-error'), async () => {
        await request('/tickets/' + closeId + '/move', { stage: 'done', category: Number(form.elements.category.value),
          note: form.elements.note.value });
        byId('close-ticket').close();
        refresh();
      });
    });
    function openAccount() {
      feedback('account-error', '');
      byId('account-menu').showModal();
    }
    byId('account-open').addEventListener('click', openAccount);
    byId('desk-status').addEventListener('click', openAccount);
    byId('account-menu').addEventListener('click', event => {
      if (event.target.closest('a')) byId('account-menu').close();
    });
    byId('status-setting').addEventListener('change', async event => {
      try {
        await request('/activity', { away: event.target.value === 'away' });
        refreshProfile();
      } catch (error) {
        feedback('account-error', error.message);
      }
    });
    byId('density-setting').addEventListener('change', async event => {
      const selected = event.target.value;
      try {
        await request('/profile', { density: selected });
        document.body.dataset.density = selected;
      } catch (error) {
        event.target.value = document.body.dataset.density || 'comfortable';
        feedback('account-error', error.message);
      }
    });
    byId('workspace-nav').addEventListener('click', event => {
      const anchor = event.target.closest('a');
      if (!anchor || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      go(anchor.hash);
    });
    let activityAt = 0;
    const keepActive = () => {
      if (Date.now() - activityAt < 45_000 || document.visibilityState === 'hidden' || profile?.manual_away) return;
      activityAt = Date.now();
      request('/activity', {}).catch(() => {});
    };
    for (const event of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
      document.addEventListener(event, keepActive, { passive: true });
    }
    setInterval(refreshProfile, 30_000);
    initCommands();
    refreshProfile();
  }

  async function openInboxFilters() {
    const form = byId('inbox-refinements');
    const dialog = byId('inbox-filter-dialog');
    const filters = visibleFilters();
    const set = (key, values) => {
      const choices = [new Option('الكل', ''), ...values.map(([value, title]) => new Option(title, value))];
      if (filters[key] && !values.some(([value]) => String(value) === filters[key])) {
        choices.push(new Option(filters[key], filters[key]));
      }
      form.elements[key].replaceChildren(...choices);
      form.elements[key].value = filters[key] || '';
    };
    feedback('inbox-filter-error', '');
    set('stage', Object.entries(stages));
    set('channel', inboxChannelChoices);
    set('owner', ['mine', 'unowned', 'owned'].map(key => [key, folderLabels[key]]));
    set('tag', []);
    form.elements.unreplied.checked = Boolean(filters.unreplied);
    form.elements.snoozed.value = filters.snoozed || 'active';
    dialog.showModal();
    const initialOwner = form.elements.owner.value;
    const initialTag = form.elements.tag.value;
    try {
      const [users, tags] = await Promise.all([request('/users'), request('/tags')]);
      if (!dialog.open) return;
      if (form.elements.owner.value === initialOwner) {
        set('owner', [...['mine', 'unowned', 'owned'].map(key => [key, folderLabels[key]]),
          ...users.map(user => [user.id, ownerLabel(user)])]);
      }
      if (form.elements.tag.value === initialTag) set('tag', tags.map(tag => [tag.name, tag.name]));
    } catch (error) {
      if (dialog.open) feedback('inbox-filter-error', error.message);
    }
  }

  return { init, route, refresh: refreshProduct, refreshChannels, ownerLabel, tagPicker, selectedTags, mountTicket,
    icon, link, button, empty, skeleton, stageChip, tagMark,
    ticketClosed, groupClosed, ticketProfile, closing, openInboxTicket };
})();
