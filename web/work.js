'use strict';

const workViews = (() => {
  let page;
  let filter = 'mine';
  let edit;
  let quickOwnerChosen = false;
  const listKeys = new WeakMap();
  let taskVersion = 0;
  let targetHandover = 0;

  function replaceList(element, data, render) {
    const key = JSON.stringify(data);
    if (listKeys.get(element) === key) return;
    const focused = element.contains(document.activeElement) ? document.activeElement : null;
    element.replaceChildren(render());
    listKeys.set(element, key);
    if (focused?.href) {
      Array.from(element.querySelectorAll('a')).find(link => link.href === focused.href)?.focus({ preventScroll: true });
    }
  }

  function workLink(kind, id, title) {
    const link = node('a', title, 'work-link link');
    link.href = kind === 'ticket' ? '/?ticket=' + id : '/?task=' + id + '#tasks-page';
    link.dir = 'auto';
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (kind === 'ticket') {
        byId('task-dialog').close();
        if (selected !== id) openTicket(id);
      } else {
        openTask(id, null, null, selected === null ? 'work-error' : 'ticket-error');
      }
    });
    return link;
  }

  function taskRow(task) {
    const row = node('li', '', task.overdue ? 'work-row is-overdue' : 'work-row');
    row.append(workLink('task', task.id, task.title));
    const detail = node('div', '', 'work-detail muted');
    detail.append(chip(task.owner_name || 'من غير صاحب', 'default'));
    if (task.status === 'done') detail.append(chip('تمت', 'success'));
    if (task.overdue) detail.append(node('strong', 'متأخرة', 'overdue-label'));
    if (task.due_local) {
      const time = node('time', task.due_local.replace('T', ' '));
      time.dateTime = task.due_at;
      time.dir = 'ltr';
      detail.append(time);
    }
    row.append(detail);
    return row;
  }

  function itemList(items, row, empty = 'مفيش عناصر هنا.') {
    if (!items.length) return node('p', empty, 'muted empty-state');
    const list = node('ul', '', 'work-list');
    list.append(...items.map(row));
    return list;
  }

  function panel(title, content) {
    const section = node('section', '', 'work-panel card card--default');
    section.append(node('h3', title, 'card__title'), content);
    return section;
  }

  function linkRow(kind, item) {
    const row = node('li', '', 'work-row');
    row.append(workLink(kind, item.id, item.title));
    return row;
  }

  function snapshotLists(snapshot) {
    const parts = node('div', '', 'snapshot-lists');
    for (const [key, title, kind] of [
      ['tickets', 'التجهيز والرد', 'ticket'],
      ['overdue', 'المهام المتأخرة', 'task'],
      ['today', 'المهام المطلوبة النهارده', 'task'],
    ]) {
      const part = node('section');
      part.append(node('h4', title), itemList(snapshot[key], item => linkRow(kind, item)));
      parts.append(part);
    }
    return parts;
  }

  function handoverCard(entry, needsAck) {
    const card = node('article', '', 'work-panel card card--default' + (needsAck ? ' handover-current' : ''));
    card.dataset.handoverId = entry.id;
    card.tabIndex = -1;
    const note = node('p', entry.note, 'handover-note');
    note.dir = 'auto';
    if (needsAck) card.append(node('h3', 'تسليم الوردية'));
    card.append(node('p', entry.author + ' · ' + dateTime.format(new Date(entry.created_at)), 'muted'),
      note, snapshotLists(entry.snapshot));
    if (needsAck) {
      const button = node('button', 'استلمت', 'primary button button--primary');
      button.addEventListener('click', () => mutate(button, 'work-error', '/handovers/' + entry.id + '/ack', {}));
      card.append(button);
    } else if (entry.acks.length) {
      card.append(node('p', 'استلمها ' + entry.acks.map(ack =>
        ack.name + ' (' + dateTime.format(new Date(ack.acknowledged_at)) + ')').join('، '), 'muted'));
    }
    return card;
  }

  function renderDay(data) {
    const result = document.createDocumentFragment();
    if (data.handover) result.append(handoverCard(data.handover, true));
    const grid = node('div', '', 'day-grid');
    grid.append(
      panel('تذاكري المفتوحة', itemList(data.tickets, item => {
        const row = linkRow('ticket', item);
        row.append(node('p', stages[item.stage], 'muted'));
        return row;
      })),
      panel('مهامي المتأخرة والنهارده', itemList(data.due, taskRow)),
      panel('مهامي من غير موعد', itemList(data.undated, taskRow)),
      panel('الإشارات غير المقروءة', itemList(data.mentions, item => {
        const row = node('li', '', 'work-row');
        const button = node('button', notificationText(item), 'button button--secondary');
        button.addEventListener('click', () => mutate(button, 'work-error',
          '/notifications/' + item.id + '/read', {}, opened => openTicket(opened.ticket_id)));
        row.append(button);
        return row;
      })),
    );
    result.append(grid);
    return result;
  }

  function ownerOptions(select, users, owner, ownerName) {
    const options = [new Option('من غير صاحب', ''), ...users.map(person => new Option(productViews.ownerLabel(person), person.id))];
    if (owner && !users.some(person => person.id === owner)) options.push(new Option(ownerName || 'موظف غير نشط', owner));
    const key = JSON.stringify(options.map(option => [option.value, option.text]));
    if (select.dataset.options !== key) {
      select.replaceChildren(...options);
      select.dataset.options = key;
    }
    select.value = owner ?? '';
  }

  async function refreshWork() {
    const view = page;
    const scope = filter;
    try {
      if (view === '#tasks-page') {
        const [tasks, users] = await Promise.all([request('/tasks?filter=' + scope), request('/users')]);
        if (view !== page || scope !== filter) return;
        const owner = byId('quick-task').elements.owner;
        ownerOptions(owner, users, quickOwnerChosen ? Number(owner.value) || null : account?.id);
        replaceList(byId('task-items'), tasks, () => tasks.length ? itemList(tasks, taskRow) :
          productViews.empty('tasks', 'مفيش مهام في القائمة دي.',
            productViews.button('ضيف مهمة', 'plus', () => byId('quick-task').elements.title.focus(), 'primary')));
      } else if (view === '#day-page') {
        const data = await request('/my-day');
        if (view === page) replaceList(byId('day-items'), data, () => renderDay(data));
      } else if (view === '#handover-page') {
        const { snapshot, history } = await request('/handovers');
        if (view !== page) return;
        replaceList(byId('handover-preview'), snapshot, () => {
          const preview = node('div');
          preview.append(node('h3', 'هتتحفظ مع التسليم'), snapshotLists(snapshot));
          return preview;
        });
        replaceList(byId('handover-history'), history, () => {
          const entries = node('div', '', 'handover-history');
          entries.append(...history.map(entry => handoverCard(entry, false)));
          return history.length ? entries : productViews.empty('handover', 'لسّه مفيش تسليمات.',
            productViews.button('اكتب تسليم', 'plus', () => byId('handover-form').elements.note.focus(), 'primary'));
        });
        if (targetHandover) {
          const card = byId('handover-history').querySelector('[data-handover-id="' + targetHandover + '"]');
          if (card) {
            card.focus();
            targetHandover = 0;
          }
        }
      }
    } catch (error) {
      if (view === page) {
        for (const status of document.querySelectorAll(view + ' .loading')) status.remove();
        feedback('work-error', error.message);
      }
    }
  }

  async function mutate(button, errorId, path, fields, after) {
    if (button.disabled) return;
    button.disabled = true;
    feedback(errorId, '');
    try {
      const result = await request(path, fields);
      after?.(result);
      refresh();
    } catch (error) {
      feedback(errorId, error.message);
    } finally {
      button.disabled = false;
    }
  }

  function taskValues(form) {
    return {
      title: form.elements.title.value,
      owner: Number(form.elements.owner.value) || null,
      due: form.elements.due.value || null,
    };
  }

  function taskDetails(task, includeLinks) {
    byId('task-dialog-title').textContent = task.id ? 'تعديل المهمة' : 'مهمة جديدة';
    const meta = byId('task-meta');
    meta.textContent = task.status === 'done' ? 'تمت' : task.overdue ? 'متأخرة' : '';
    meta.hidden = !meta.textContent;
    if (includeLinks) {
      const backlink = byId('task-ticket-link');
      backlink.replaceChildren(...(task.ticket_id ? [workLink('ticket', task.ticket_id, 'افتح التذكرة ' + task.ticket_id)] : []));
      backlink.hidden = !task.ticket_id;
    }
    const status = byId('task-status');
    status.hidden = !task.id;
    status.textContent = task.status === 'done' ? 'افتح المهمة تاني' : 'تمت المهمة';
    byId('task-delete').hidden = !task.id ||
      !(account?.role === 'admin' || (account?.id === task.created_by && task.status === 'open'));
  }

  const savedValues = task => ({ title: task.title, notes: task.notes || '', owner: task.owner_id, due: task.due_local });

  async function refreshDetail() {
    const current = edit;
    if (!byId('task-dialog').open || !current?.task.id || current.saving || current.deleted) return;
    try {
      const [task, users] = await Promise.all([request(current.path), request('/users')]);
      if (!byId('task-dialog').open || edit !== current || current.saving) return;
      taskDetails(task, false);
      const form = byId('task-form');
      const prior = savedValues(current.task);
      const latest = savedValues(task);
      for (const field of ['title', 'notes', 'due']) {
        if (form.elements[field].value === (prior[field] || '')) form.elements[field].value = latest[field] || '';
      }
      const chosenOwner = Number(form.elements.owner.value) || null;
      const owner = chosenOwner === prior.owner ? latest.owner : chosenOwner;
      ownerOptions(form.elements.owner, users, owner, owner === task.owner_id ? task.owner_name : undefined);
      current.task = task;
    } catch (error) {
      if (edit !== current || !byId('task-dialog').open) return;
      if (error.status === 404) {
        current.deleted = true;
        for (const button of byId('task-form').querySelectorAll('button')) button.disabled = true;
      }
      feedback('task-error', error.message);
    }
  }

  async function openTask(id, ticket, message, targetError = 'work-error') {
    const version = ++taskVersion;
    const sourceTicket = selected;
    const path = ticket ? '/tickets/' + ticket + '/tasks' : '/tasks/' + id;
    try {
      const [task, users] = await Promise.all([request(ticket ? '/tickets/' + ticket + '/task-defaults' +
        (message ? '?message=' + message : '') : path), request('/users')]);
      if (version !== taskVersion || (ticket && (sourceTicket !== selected || !byId('ticket').open))) return;
      if (ticket) task.ticket_id = ticket;
      taskDetails(task, true);
      const form = byId('task-form');
      form.elements.title.value = task.title || '';
      form.elements.notes.value = task.notes || '';
      form.elements.due.value = task.due_local || '';
      ownerOptions(form.elements.owner, users, task.owner_id, task.owner_name);
      for (const button of form.querySelectorAll('button')) button.disabled = false;
      edit = { task, path, message };
      feedback('task-error', '');
      const dialog = byId('task-dialog');
      if (!dialog.open) dialog.showModal();
      form.elements.title.focus();
    } catch (error) {
      if (version === taskVersion) feedback(targetError, error.message);
    }
  }

  async function saveTask(button, action, fields) {
    const current = edit;
    if (current.saving || current.deleted) return;
    current.saving = true;
    try {
      await mutate(button, 'task-error', current.path + action, fields, () => {
        if (edit === current) byId('task-dialog').close();
      });
    } finally {
      current.saving = false;
    }
  }

  function showPage(focusHeading) {
    page = productViews.route(focusHeading);
    if (page === '#tasks-page') {
      const choice = new URLSearchParams(location.hash.split('?')[1]).get('filter');
      if (choice && ['mine', 'all', 'overdue', 'unowned', 'done'].includes(choice)) filter = choice;
      for (const button of byId('task-filters').querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
      }
    }
    if (page === '#handover-page') {
      targetHandover = Number(new URLSearchParams(location.hash.split('?')[1]).get('handover') ||
        new URLSearchParams(location.search).get('handover'));
    }
    feedback('work-error', '');
    refresh();
  }

  function openDeepLink() {
    const deepLink = new URLSearchParams(location.search);
    const ticket = Number(deepLink.get('ticket'));
    const task = Number(deepLink.get('task'));
    if (ticket > 0 && Number.isInteger(ticket)) {
      const message = Number(deepLink.get('message'));
      if (message > 0 && Number.isInteger(message)) conversationViews.focusMessage(message);
      openTicket(ticket);
    }
    if (task > 0 && Number.isInteger(task)) openTask(task);
    targetHandover = Number(deepLink.get('handover') || new URLSearchParams(location.hash.split('?')[1]).get('handover'));
    if (targetHandover) refreshWork();
  }

  function init() {
    addEventListener('hashchange', () => showPage(true));
    showPage(false);
    openDeepLink();
    navigator.serviceWorker?.addEventListener('message', event => {
      if (event.data?.type === 'open-notification') openDeepLink();
    });

    byId('task-filters').addEventListener('click', event => {
      const choice = event.target.closest('button');
      if (!choice) return;
      filter = choice.dataset.filter;
      if (location.hash.includes('?filter=')) window.history.replaceState(null, '', '#tasks-page');
      for (const button of byId('task-filters').querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button === choice));
      }
      refresh();
    });
    const quick = byId('quick-task');
    quick.elements.owner.addEventListener('change', () => { quickOwnerChosen = true; });
    quick.addEventListener('submit', event => {
      event.preventDefault();
      const data = taskValues(quick);
      mutate(quick.querySelector('button'), 'quick-task-error', '/tasks', data, () => {
        if (quick.elements.title.value === data.title) quick.elements.title.value = '';
        if (quick.elements.due.value === (data.due || '')) quick.elements.due.value = '';
        if (filter !== 'all' && (filter !== 'mine' || data.owner !== account?.id)) {
          byId('task-filters').querySelector('[data-filter="all"]').click();
        }
      });
    });
    byId('task-dialog').addEventListener('close', () => {
      if (!byId('task-dialog').open) taskVersion++;
    });
    const taskForm = byId('task-form');
    taskForm.addEventListener('submit', event => {
      event.preventDefault();
      const data = { ...taskValues(taskForm), notes: taskForm.elements.notes.value };
      if (edit.message) data.message_id = edit.message;
      if (edit.task.id) {
        const saved = savedValues(edit.task);
        for (const key of Object.keys(saved)) {
          if (data[key] === saved[key]) delete data[key];
        }
      }
      saveTask(taskForm.querySelector('button'), edit.task.id ? '/edit' : '', data);
    });
    byId('task-status').addEventListener('click', event => {
      const action = edit.task.status === 'done' ? '/reopen' : '/complete';
      saveTask(event.currentTarget, action, {});
    });
    byId('task-delete').addEventListener('click', event => {
      if (window.confirm('تحذف المهمة دي؟')) {
        saveTask(event.currentTarget, '/delete', {});
      }
    });
    const form = byId('handover-form');
    form.addEventListener('submit', event => {
      event.preventDefault();
      const note = form.elements.note.value;
      mutate(form.querySelector('button'), 'handover-error', '/handovers', { note }, () => {
        if (form.elements.note.value === note) form.reset();
      });
    });
  }

  return {
    init,
    refresh() { return Promise.all([refreshWork(), refreshDetail()]); },
    openFromMessage(ticket, message) { return openTask(null, ticket, message, 'ticket-error'); },
    openForTicket(ticket) { return openTask(null, ticket, null, selected === ticket ? 'ticket-error' : 'board-error'); },
    openFromNotification(id) { return openTask(id); },
    linked(tasks) {
      replaceList(byId('linked-tasks'), tasks, () => itemList(tasks, taskRow, 'مفيش مهام مرتبطة.'));
    },
  };
})();
