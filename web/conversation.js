'use strict';

const conversationViews = (() => {
  let snoozing;
  let panelRequest = 0;
  let quickRequest = 0;
  let compareRequest = 0;
  let panelData;
  let timelineMessage;
  let activeProfileTab = 'data';
  let activateProfileTab;
  let activateComposerTab;
  const avatarTones = ['purple', 'pink', 'green', 'orange', 'teal', 'blue', 'yellow', 'red'];

  function glyphButton(text, glyph, action) {
    const control = productViews.button('', glyph, action, 'ghost');
    control.title = text;
    control.setAttribute('aria-label', text);
    return control;
  }

  function avatarTone(id, name) {
    let hash = 0;
    for (const character of String(id ?? name ?? '؟')) {
      hash = (Math.imul(hash, 31) + character.codePointAt(0)) >>> 0;
    }
    return avatarTones[hash % avatarTones.length];
  }

  function avatar(name, id) {
    const label = name || '؟';
    const initials = label.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('') || '؟';
    const shape = node('span', '', 'desk-avatar customer-avatar');
    shape.append(node('span', initials, 'avatar-initials'));
    shape.dir = 'auto';
    shape.dataset.palette = avatarTone(id, label);
    shape.setAttribute('aria-hidden', 'true');
    return shape;
  }

  function addressedAvatar(name, id, version, path, channelGlyph) {
    const shape = avatar(name, id);
    if (path && version) {
      const picture = node('img', '', 'customer-avatar-image');
      picture.alt = '';
      picture.decoding = 'async';
      picture.addEventListener('load', () => picture.classList.add('loaded'), { once: true });
      picture.addEventListener('error', () => picture.remove(), { once: true });
      picture.src = path + '?v=' + encodeURIComponent(version);
      shape.append(picture);
    }
    if (channelGlyph) {
      const badge = node('span', '', 'avatar-channel-badge');
      badge.dataset.channel = channelGlyph;
      badge.append(productViews.icon(channelGlyph));
      shape.append(badge);
    }
    return shape;
  }

  function customerAvatar(name, id, version) {
    return addressedAvatar(name, id, version, id && '/api/contacts/' + id + '/avatar', 'phone');
  }

  function profileAvatar(container, name, ticket) {
    const key = JSON.stringify([name, ticket.contact_id, ticket.avatar_version]);
    if (container.firstElementChild?.dataset.avatarKey === key) return;
    const mark = customerAvatar(name, ticket.contact_id, ticket.avatar_version);
    mark.dataset.avatarKey = key;
    container.replaceChildren(mark);
  }

  async function refreshAvatar(control, status, contact) {
    control.disabled = true;
    status.hidden = false;
    status.textContent = 'جاري طلب تحديث الصورة…';
    try {
      await request('/contacts/' + contact + '/avatar/refresh', {});
      status.textContent = 'اتطلب تحديث الصورة.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      control.disabled = false;
    }
  }

  function badges(ticket, compact = false) {
    const result = [];
    if (ticket.stage === 'done' || !compact) result.push(productViews.stageChip(ticket.stage,
      ticket.stage === 'done' ? 'مقفولة' : undefined));
    if (ticket.snoozed_until && ticket.stage !== 'done') {
      const until = dateTime.format(new Date(ticket.snoozed_until));
      const label = chip(compact ? 'مؤجلة' : 'مؤجلة لحد ' + until, 'warning');
      label.title = 'مؤجلة لحد ' + until;
      label.prepend(productViews.icon('clock'));
      result.push(label);
    }
    if (ticket.unreplied && ticket.stage !== 'done' && (!compact || !ticket.snoozed_until)) {
      result.push(chip('مااترديش عليها', 'warning'));
    }
    if (ticket.owner_id && ticket.owner_id === account?.id) result.push(chip('بتاعتي', 'accent'));
    return result;
  }

  function ticks(level) {
    const label = level === 2 ? 'اتقرت' : level === 1 ? 'اتسلّمت' : 'اتبعتت';
    const mark = node('span', '', 'receipt-mark');
    mark.dataset.level = String(level || 0);
    mark.title = label;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', label);
    const glyph = productViews.icon(level ? 'tick-double' : 'tick-single');
    const outline = glyph.firstElementChild.cloneNode();
    outline.classList.add('receipt-outline');
    glyph.prepend(outline);
    mark.append(glyph);
    return mark;
  }

  function cardActions(ticket) {
    const bar = node('div', '', 'card-quick-actions');
    const hover = node('div', '', 'card-hover-actions');
    const change = (action, data, before) => async control => {
      control.disabled = true;
      try {
        before?.();
        await request('/tickets/' + ticket.id + '/' + action, data);
        refresh();
      } catch (error) {
        feedback('board-error', error.message);
      } finally {
        control.disabled = false;
      }
    };
    hover.append(glyphButton('عيّن صاحب', 'person', () => quick(ticket, 'assign')),
      glyphButton('انقل المرحلة', 'board', () => quick(ticket, 'stage')));
    if (ticket.stage !== 'done') {
      hover.append(glyphButton('قفل المحادثة', 'check', () => productViews.closing(ticket.id)),
        glyphButton(ticket.snoozed_until ? 'إلغاء التأجيل' : 'أجّل المحادثة', 'clock',
          ticket.snoozed_until ? change('unsnooze', {}) : () => snooze(ticket)));
    }
    hover.append(glyphButton('علّم كغير مقروءة', 'inbox', change('unread', {}, () => {
      if (selected === ticket.id) closeTicket();
    })), glyphButton('ضيف مهمة', 'tasks', () => workViews.openForTicket(ticket.id)),
    glyphButton('ضيف للنواقص', 'box', () => shortageViews.openLatest(ticket.id)));
    const more = glyphButton('إجراءات المحادثة', 'more', () => quick(ticket));
    more.dataset.focusKey = 'actions-' + ticket.id;
    more.setAttribute('aria-haspopup', 'dialog');
    bar.append(hover, more);
    return bar;
  }

  function quick(ticket, section) {
    if (!ticket) return;
    const dialog = byId('quick-dialog');
    const controls = byId('quick-controls');
    const version = ++quickRequest;
    feedback('quick-error', '');
    byId('quick-title').textContent = ticket.name || ticket.display_name || ticket.whatsapp_name || 'إجراءات المحادثة';
    if (!dialog.open) dialog.showModal();
    const dismiss = next => () => { dialog.close(); next(); };
    const mutate = (path, data) => async control => {
      control.disabled = true;
      feedback('quick-error', '');
      try {
        await request('/tickets/' + ticket.id + path, data);
        if (dialog.open && version === quickRequest) dialog.close();
        refresh();
      } catch (error) {
        if (version === quickRequest) feedback('quick-error', error.message);
      } finally {
        control.disabled = false;
      }
    };
    const menus = node('div', '', 'quick-menu-grid');
    menus.append(
      productViews.button('خد المحادثة', 'person', mutate('/owner', { owner: account?.id }), 'primary'),
      productViews.button('عيّن صاحب', 'people', () => quick(ticket, 'assign')),
      productViews.button('انقل المرحلة', 'board', () => quick(ticket, 'stage')),
      productViews.button('علّم كغير مقروءة', 'inbox', async control => {
        if (selected === ticket.id) closeTicket();
        await mutate('/unread', {})(control);
      }),
      productViews.button('ضيف مهمة', 'tasks', dismiss(() => workViews.openForTicket(ticket.id))),
      productViews.button('ضيف للنواقص', 'box', dismiss(() => shortageViews.openLatest(ticket.id))),
    );
    if (ticket.stage !== 'done') {
      menus.append(productViews.button(ticket.snoozed_until ? 'إلغاء التأجيل' : 'أجّل المحادثة', 'clock',
        ticket.snoozed_until ? mutate('/unsnooze', {}) : dismiss(() => snooze(ticket))));
      menus.append(productViews.button('قفل المحادثة', 'check', dismiss(() => productViews.closing(ticket.id))));
    }
    if (!section) {
      controls.replaceChildren(menus);
      menus.querySelector('button')?.focus();
      return;
    }
    const choose = node('select', '', 'input');
    const label = node('label', section === 'assign' ? 'صاحب المحادثة' : 'المرحلة', 'label');
    label.append(choose);
    const save = productViews.button('حفظ', 'check', async control => {
      if (section === 'stage' && choose.value === 'done') {
        dialog.close();
        productViews.closing(ticket.id);
        return;
      }
      await (section === 'assign'
        ? mutate('/owner', { owner: Number(choose.value) || null })
        : mutate('/move', { stage: choose.value }))(control);
    }, 'primary');
    controls.replaceChildren(label, save, productViews.button('رجوع للإجراءات', 'back', () => quick(ticket), 'ghost'));
    if (section === 'stage') {
      choose.replaceChildren(...Object.entries(stages).map(([key, title]) => new Option(title, key)));
      choose.value = ticket.stage;
      choose.focus();
      return;
    }
    save.disabled = true;
    choose.disabled = true;
    request('/users').then(users => {
      if (version !== quickRequest || !dialog.open) return;
      choose.replaceChildren(new Option('من غير صاحب', ''), ...users.map(user => new Option(productViews.ownerLabel(user), user.id)));
      choose.value = ticket.owner_id ?? '';
      if (choose.selectedIndex < 0) choose.value = '';
      choose.disabled = save.disabled = false;
      choose.focus();
    }).catch(error => {
      if (version === quickRequest) feedback('quick-error', error.message);
    });
  }

  function snooze(ticket) {
    if (!ticket || ticket.stage === 'done') return;
    snoozing = ticket.id;
    const form = byId('snooze-form');
    form.reset();
    const cairoHour = Number(new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric', hourCycle: 'h23', timeZone: 'Africa/Cairo',
    }).format());
    form.elements.preset.options[1].textContent = cairoHour >= 20 ? 'بكرة المساء (٨ م)' : 'النهارده بالليل (٨ م)';
    showSnoozeDate();
    feedback('snooze-error', '');
    byId('snooze-dialog').showModal();
  }

  function showSnoozeDate() {
    const form = byId('snooze-form');
    const custom = form.elements.preset.value === 'custom';
    byId('snooze-date').hidden = !custom;
    form.elements.local_time.disabled = !custom;
    form.elements.local_time.required = custom;
  }

  async function copy(value, control) {
    if (!value) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        copied = true;
      }
    } catch {}
    if (!copied) {
      const mirror = node('textarea', value, 'copy-buffer');
      mirror.readOnly = true;
      (control.closest('dialog[open]') || document.body).append(mirror);
      mirror.select();
      try { copied = document.execCommand('copy'); } catch {}
      mirror.remove();
      control.focus({ preventScroll: true });
    }
    const previous = control.getAttribute('aria-label');
    control.setAttribute('aria-label', copied ? 'اتنسخ' : 'تعذّر النسخ');
    control.dataset.copyFeedback = copied ? 'اتنسخ' : 'تعذّر النسخ';
    setTimeout(() => {
      if (previous) control.setAttribute('aria-label', previous);
      else control.removeAttribute('aria-label');
      delete control.dataset.copyFeedback;
    }, 1400);
  }

  function tabs(root, select) {
    const controls = Array.from(root.querySelectorAll('[role="tab"]'));
    function activate(id, focus) {
      let current;
      for (const control of controls) {
        const selected = control.id === id;
        control.setAttribute('aria-selected', String(selected));
        control.tabIndex = selected ? 0 : -1;
        byId(control.getAttribute('aria-controls')).hidden = !selected;
        if (selected) current = control;
      }
      select(current);
      if (focus) current.focus();
    }
    for (const control of controls) control.addEventListener('click', () => activate(control.id));
    root.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const available = controls.filter(control => !control.hidden);
      const index = available.indexOf(event.target);
      if (index < 0) return;
      event.preventDefault();
      const offset = (event.key === 'ArrowLeft' ? -1 : 1) * (getComputedStyle(root).direction === 'rtl' ? -1 : 1);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1
        : (index + offset + available.length) % available.length;
      activate(available[next].id, true);
    });
    return activate;
  }

  function mentions(text, container) {
    let offset = 0;
    for (const match of text.matchAll(/(^|[^\p{L}\p{N}\p{M}_@-])(@[\p{L}\p{N}\p{M}_-]+)/gu)) {
      const start = match.index + match[1].length;
      container.append(text.slice(offset, start), node('mark', match[2], 'mention-token'));
      offset = start + match[2].length;
    }
    container.append(text.slice(offset));
  }

  function mentionPreview() {
    const result = byId('note-mentions');
    const handles = Array.from(new Set(Array.from(
      noteText.value.matchAll(/(?:^|[^\p{L}\p{N}\p{M}_@-])(@[\p{L}\p{N}\p{M}_-]+)/gu), match => match[1],
    )));
    result.replaceChildren(...handles.map(handle => node('mark', handle, 'mention-token')));
    result.hidden = !handles.length;
  }

  function noteMode() {
    return byId('composer').dataset.mode === 'note';
  }

  function resetTicket() {
    activateComposerTab('composer-reply-tab');
    activateProfileTab('profile-tab-data');
    byId('ticket-customer-menu').open = false;
    delete byId('ticket').dataset.profileOpen;
    byId('ticket-header-avatar').replaceChildren();
    byId('profile-avatar').replaceChildren();
    byId('avatar-feedback').hidden = true;
    byId('profile-title').textContent = 'بطاقة العميل';
    byId('ticket-badges').replaceChildren();
    byId('ticket-phone').textContent = '';
    byId('ticket-owner-summary').textContent = '';
    byId('ticket-owner-summary').classList.remove('assignee-chip');
    byId('profile-channels-summary').replaceChildren();
    byId('profile-tags-summary').replaceChildren();
    byId('profile-mobile').textContent = '';
    byId('profile-tab-merge').hidden = true;
    byId('other-tickets').replaceChildren();
    byId('profile-events').replaceChildren();
    byId('profile-channels').replaceChildren();
    panelData = null;
    panelRequest++;
  }

  function titleFields(ticket, tags) {
    const name = ticket.display_name || ticket.whatsapp_name || ticket.mobile || ticket.customer_wa_id;
    const phone = /^\+?\d{7,15}$/.test(ticket.customer_wa_id) ? ticket.customer_wa_id : ticket.mobile;
    byId('ticket-name').textContent = name;
    profileAvatar(byId('ticket-header-avatar'), name, ticket);
    byId('profile-title').textContent = name;
    byId('ticket-phone').textContent = phone || '';
    byId('copy-ticket-phone').disabled = byId('copy-phone-menu').disabled = !phone;
    byId('ticket-badges').replaceChildren(...badges(ticket));
    const owner = byId('ticket-owner-summary');
    owner.replaceChildren(productViews.icon('person'), node('bdi', ticket.owner_name || 'من غير صاحب'));
    owner.classList.toggle('assignee-chip', Boolean(ticket.owner_name));
    byId('header-snooze').disabled = ticket.stage === 'done';
    byId('header-snooze').dataset.queued = String(Boolean(ticket.snoozed_until));
    byId('header-snooze').title = ticket.snoozed_until ? 'صحّي المحادثة' : 'أجّل المحادثة';
    byId('header-snooze').setAttribute('aria-label', byId('header-snooze').title);
    byId('header-close').disabled = ticket.stage === 'done';
    profileAvatar(byId('profile-avatar'), name, ticket);
    byId('profile-mobile').textContent = ticket.mobile || '';
    byId('customer-id').textContent = String(ticket.contact_id);
    byId('profile-tags-summary').replaceChildren(...ticket.tags.map(name => {
      const badge = chip(name, 'default', 'tag-chip');
      const tag = tags.find(item => item.name === name);
      if (tag) badge.prepend(productViews.tagMark(tag));
      return badge;
    }));
    byId('profile-tab-merge').hidden = account?.role !== 'admin';
    const channels = [...new Set(ticket.tickets.map(item => item.channel_id))];
    byId('profile-channels-summary').replaceChildren(...channels.map(channel => chip(channelName(channel), 'default')));
  }

  function channelRows(channels) {
    const contents = node('div', '', 'stack');
    for (const entry of channels) {
      const row = node('div', '', 'customer-channel-row');
      const value = entry.mobile || entry.wa_id;
      row.append(chip(channelName(entry.channel_id), 'default'), node('bdi', value),
        glyphButton('انسخ رقم العميل على القناة', 'copy', control => copy(value, control)));
      contents.append(row);
    }
    if (!channels.length) contents.append(node('p', 'مفيش رسائل واردة على أي قناة.', 'muted'));
    return contents;
  }

  async function refreshPanel(ticket, force = false) {
    if (!ticket || !['channels', 'merge'].includes(activeProfileTab)) return;
    const tab = activeProfileTab;
    const key = [ticket.contact_id, tab, (ticket.messages || []).length].join(':');
    if (!force && panelData === key) return;
    const version = ++panelRequest;
    panelData = key;
    const target = byId('profile-' + tab);
    target.replaceChildren(productViews.skeleton());
    try {
      const id = ticket.contact_id;
      const data = await request(tab === 'merge' ? '/admin/contacts/duplicates?contact=' + id : '/contacts/' + id);
      if (version !== panelRequest || selected !== ticket.id) return;
      if (tab === 'channels') {
        target.replaceChildren(channelRows(data.channels));
      } else {
        const items = data.map(pair => {
          const [otherId, name, mobile] = pair.id === id
            ? [pair.other_id, pair.other_name, pair.other_mobile] : [pair.id, pair.name, pair.mobile];
          return productViews.button('قارن مع ' + (name || mobile), 'people', () => compare(id, otherId, refresh));
        });
        target.replaceChildren(...(items.length ? items : [node('p', 'مفيش عملاء متشابهين.', 'muted')]));
      }
    } catch (error) {
      if (version === panelRequest) target.replaceChildren(productViews.empty('help', error.message,
        productViews.button('حاول تاني', 'handover', () => refreshPanel(ticket, true), 'primary')));
    }
  }

  async function compare(firstId, secondId, onMerged) {
    const modal = byId('merge-compare');
    const cards = byId('merge-cards');
    const version = ++compareRequest;
    cards.replaceChildren(productViews.skeleton());
    feedback('merge-error', '');
    if (!modal.open) modal.showModal();
    try {
      const profiles = await Promise.all([request('/contacts/' + firstId), request('/contacts/' + secondId)]);
      if (!modal.open || version !== compareRequest) return;
      cards.replaceChildren(...profiles.map((item, index) => {
        const panel = node('section', '', 'stack card card--default compare-card');
        const label = item.name || item.mobile || 'عميل';
        const blocked = item.blocked ? 'محظور' : 'مسموح';
        const showValue = (name, value) => {
          const field = node('div', '', 'field-heading');
          field.append(node('span', name + ' · ' + (value || '—')),
            glyphButton('انسخ ' + name, 'copy', control => copy(value, control)));
          return field;
        };
        const button = productViews.button('احتفظ بالعميل ده وادمج', 'handover', async control => {
          if (!confirm('تدمج الحسابين وتحتفظ بالعميل ده؟')) return;
          for (const entry of cards.querySelectorAll('button')) entry.disabled = true;
          feedback('merge-error', '');
          try {
            await request('/admin/contacts/merge', { keep: item.id, remove: profiles[1 - index].id });
            modal.close();
            panelData = null;
            onMerged(item.id);
          } catch (error) {
            for (const entry of cards.querySelectorAll('button')) entry.disabled = false;
            feedback('merge-error', error.message);
            control.focus();
          }
        }, index === 0 ? 'primary' : 'secondary');
        panel.append(customerAvatar(label, item.id, item.avatar_version), node('h3', label), showValue('الرقم', item.mobile),
          showValue('رقم العميل في النظام', String(item.id)), showValue('الاسم', item.name),
          showValue('الوسوم', item.tags.join('، ')), showValue('الملاحظات', item.notes),
          node('small', blocked + ' · ' + item.tickets.length + ' تذاكر'), channelRows(item.channels), button);
        return panel;
      }));
    } catch (error) {
      if (version === compareRequest && modal.open) {
        cards.replaceChildren();
        feedback('merge-error', error.message);
      }
    }
  }

  function focusMessage(id) {
    timelineMessage = id;
  }

  function revealMessage() {
    if (!timelineMessage) return;
    const message = history.querySelector('[data-message-id="' + timelineMessage + '"]');
    if (!message) return;
    timelineMessage = null;
    message.tabIndex = -1;
    message.focus({ preventScroll: true });
    message.scrollIntoView({ block: 'center' });
  }

  function init() {
    byId('refresh-avatar').addEventListener('click', event => {
      if (currentTicket) refreshAvatar(event.currentTarget, byId('avatar-feedback'), currentTicket.contact_id);
    });
    activateComposerTab = tabs(byId('composer').querySelector('[role="tablist"]'), tab => {
      const note = tab.id === 'composer-note-tab';
      byId('composer').dataset.mode = note ? 'note' : 'reply';
      if (note) stopTyping();
    });
    activateProfileTab = tabs(byId('ticket-profile').querySelector('[role="tablist"]'), tab => {
      activeProfileTab = tab.id.slice('profile-tab-'.length);
      refreshPanel(currentTicket);
    });
    byId('snooze-form').elements.preset.addEventListener('change', showSnoozeDate);
    byId('snooze-form').addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.target;
      const save = form.querySelector('button[type="submit"]');
      if (save.disabled) return;
      save.disabled = true;
      feedback('snooze-error', '');
      const id = snoozing;
      try {
        await request('/tickets/' + id + '/snooze', { preset: form.elements.preset.value, local_time: form.elements.local_time.value });
        byId('snooze-dialog').close();
        if (selected === id) closeTicket();
        refresh();
      } catch (error) {
        feedback('snooze-error', error.message);
      } finally {
        save.disabled = false;
      }
    });
    byId('header-quick').addEventListener('click', () => quick(currentTicket));
    byId('header-snooze').addEventListener('click', async event => {
      if (!currentTicket || currentTicket.stage === 'done') return;
      if (!currentTicket.snoozed_until) return snooze(currentTicket);
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await request('/tickets/' + currentTicket.id + '/unsnooze', {});
        refresh();
      } catch (error) {
        feedback('ticket-error', error.message);
      } finally {
        button.disabled = false;
      }
    });
    byId('header-close').addEventListener('click', () => {
      if (currentTicket && currentTicket.stage !== 'done') productViews.closing(currentTicket.id);
    });
    byId('show-ticket-profile').addEventListener('click', () => {
      byId('ticket').dataset.profileOpen = 'true';
      byId('profile-title').scrollIntoView({ block: 'nearest' });
      byId('profile-title').focus({ preventScroll: true });
    });
    byId('back-from-profile').addEventListener('click', () => {
      delete byId('ticket').dataset.profileOpen;
      byId('show-ticket-profile').focus({ preventScroll: true });
    });
    for (const id of ['copy-ticket-phone', 'copy-phone-menu']) {
      byId(id).addEventListener('click', event => copy(byId('ticket-phone').textContent, event.currentTarget));
    }
    for (const control of byId('ticket-profile').querySelectorAll('[data-copy]')) {
      control.addEventListener('click', () => {
        const field = byId(control.dataset.copy);
        const value = field.id === 'customer-tags' ? productViews.selectedTags(field).join('، ') : field.value ?? field.textContent;
        copy(value, control);
      });
    }
  }

  return { init, resetTicket, titleFields, cardActions, avatar, avatarTone, customerAvatar, addressedAvatar, refreshAvatar, badges, ticks, quick, snooze,
    noteMode, mentions, mentionPreview, refreshPanel, compare, focusMessage, revealMessage };
})();

const groupViews = (() => {
  let selected = null;
  let view = 0;
  let group;
  let messages = [];
  let historyKey = '';
  let loadedOlder = false;
  let hasOlder = false;
  const drafts = new Map();
  const sending = new Set();

  function groupName(entry) {
    return entry.subject || 'جروب واتساب';
  }

  function avatar(entry) {
    return conversationViews.addressedAvatar(groupName(entry), entry.id, entry.avatar_version,
      '/api/groups/' + entry.id + '/avatar', 'people');
  }

  function row(entry) {
    const control = node('button', '', 'inbox-row group-inbox-row');
    control.type = 'button';
    control.dir = 'ltr';
    control.dataset.focusKey = 'group-' + entry.id;
    if (entry.id === selected) control.setAttribute('aria-current', 'true');
    const title = node('strong', groupName(entry));
    title.dir = 'auto';
    if (entry.unread) title.prepend(node('span', '', 'unread-dot'), ' ');
    const time = node('time', entry.last_message_at ? clock.format(new Date(entry.last_message_at)) : '');
    if (entry.last_message_at) time.dateTime = entry.last_message_at;
    const excerpt = node('span', entry.type ? messageText(entry, true) : 'لسه مفيش رسائل.', 'inbox-excerpt');
    excerpt.dir = 'auto';
    const preview = node('span', '', 'inbox-preview muted');
    preview.append(excerpt);
    const details = node('span', '', 'inbox-row-details');
    if (entry.unread) {
      const count = chip(entry.unread.toLocaleString('ar-EG') + ' جديدة', 'accent');
      count.dir = 'rtl';
      details.append(count);
    }
    control.append(avatar(entry), title, time, preview, details);
    control.addEventListener('click', () => open(entry.id));
    const card = node('article', '', 'inbox-item');
    card.append(control);
    return card;
  }

  function paintHistory(incoming, prepend = false) {
    const byMessage = new Map(messages.map(message => [message.id, message]));
    for (const message of incoming) byMessage.set(message.id, message);
    messages = [...byMessage.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id - b.id);
    const key = JSON.stringify(messages);
    if (historyKey === key) return;
    const first = !historyKey;
    historyKey = key;
    const history = byId('group-history');
    const previousTop = history.scrollTop;
    const previousHeight = history.scrollHeight;
    const nearEnd = previousHeight - previousTop - history.clientHeight < 80;
    const fragment = document.createDocumentFragment();
    let day;
    for (const message of messages) {
      const date = new Date(message.timestamp);
      const currentDay = historyDay.format(date);
      if (day !== currentDay) {
        day = currentDay;
        const divider = node('h3', '', 'timeline-date');
        divider.append(node('span', day));
        fragment.append(divider);
      }
      const sender = message.sender_name || (message.direction === 'outgoing' ? 'حساب واتساب' : 'عضو في الجروب');
      const path = message.member_id && '/api/groups/' + selected + '/members/' + message.member_id + '/avatar';
      const icon = conversationViews.addressedAvatar(sender, message.member_id ?? message.actor_id, message.avatar_version, path);
      const line = node('div', '', 'message-line ' + message.direction);
      const bubble = node('article', '', 'message ' + message.direction);
      bubble.dir = 'rtl';
      const senderLabel = node('bdi', sender, 'group-sender');
      const content = node('p', messageText(message, true));
      content.dir = 'auto';
      const time = node('time', clock.format(date), 'muted');
      time.dateTime = message.timestamp;
      time.setAttribute('aria-label', dateTime.format(date));
      bubble.append(senderLabel, content, time);
      line.append(icon, bubble);
      fragment.append(line);
    }
    byId('group-messages').replaceChildren(messages.length ? fragment : productViews.empty('people', 'لسه مفيش رسائل في الجروب.'));
    if (prepend) history.scrollTop = previousTop + history.scrollHeight - previousHeight;
    else if (first || nearEnd) history.scrollTop = history.scrollHeight;
  }

  function controls() {
    byId('group-send').disabled = !group || sending.has(selected);
    byId('group-hide').hidden = !group;
    byId('group-older').hidden = !hasOlder;
  }

  function open(id) {
    if (selected === id) return;
    if (dialog.open) closeTicket();
    selected = id;
    view++;
    group = null;
    messages = [];
    historyKey = '';
    loadedOlder = false;
    hasOlder = false;
    byId('group-avatar').replaceChildren();
    byId('group-title').textContent = 'الجروب';
    byId('group-channel').textContent = '';
    byId('group-messages').replaceChildren(productViews.skeleton());
    byId('group-reply-text').value = drafts.get(id) || '';
    feedback('group-error', '');
    controls();
    byId('inbox-prompt').hidden = true;
    byId('inbox-page').dataset.pane = 'thread';
    byId('group-thread').hidden = false;
    byId('group-title').focus({ preventScroll: true });
    refresh();
  }

  function close() {
    const id = selected;
    if (id === null) return;
    selected = null;
    view++;
    group = null;
    byId('group-thread').hidden = true;
    byId('group-messages').replaceChildren();
    productViews.groupClosed(id);
  }

  async function load() {
    if (selected === null) return;
    const id = selected;
    const version = view;
    try {
      const entry = await request('/groups/' + id);
      if (version !== view) return;
      const previous = group;
      group = entry;
      if (!previous || entry.avatar_version !== previous.avatar_version || entry.subject !== previous.subject) {
        byId('group-avatar').replaceChildren(avatar(entry));
        byId('group-title').textContent = groupName(entry);
      }
      byId('group-channel').textContent = channelName(entry.channel_id);
      byId('group-hide').textContent = entry.hidden ? 'اظهر الجروب' : 'اخفي الجروب';
      if (!loadedOlder) hasOlder = entry.has_older;
      paintHistory(entry.messages);
      controls();
      if (entry.read_count < entry.incoming_count) {
        await request('/groups/' + id + '/read', { count: entry.incoming_count });
      }
    } catch (error) {
      if (version !== view) return;
      if (error.status === 404) close();
      else feedback('group-error', error.message);
    }
  }

  function init() {
    const input = byId('group-reply-text');
    const older = byId('group-older');
    const hide = byId('group-hide');
    byId('close-group-view').addEventListener('click', close);
    input.addEventListener('input', () => {
      if (input.value) drafts.set(selected, input.value);
      else drafts.delete(selected);
    });
    byId('group-reply').addEventListener('submit', async event => {
      event.preventDefault();
      const id = selected;
      const text = input.value;
      if (!group || !text.trim() || sending.has(id)) return;
      sending.add(id);
      controls();
      feedback('group-error', '');
      try {
        await request('/groups/' + id + '/reply', { text });
        if (drafts.get(id) === text) drafts.delete(id);
        if (selected === id && input.value === text) input.value = '';
        refresh();
      } catch (error) {
        if (selected === id) feedback('group-error', error.message);
      } finally {
        sending.delete(id);
        controls();
      }
    });
    hide.addEventListener('click', async () => {
      if (!group) return;
      const version = view;
      hide.disabled = true;
      try {
        await request('/groups/' + selected + '/hidden', { hidden: !group.hidden });
        if (version === view) close();
        refresh();
      } catch (error) {
        if (version === view) feedback('group-error', error.message);
      } finally {
        hide.disabled = false;
      }
    });
    older.addEventListener('click', async () => {
      if (!hasOlder || !messages.length) return;
      const version = view;
      older.disabled = true;
      try {
        const page = await request('/groups/' + selected + '?before=' + messages[0].id);
        if (version !== view) return;
        loadedOlder = true;
        hasOlder = page.has_older;
        paintHistory(page.messages, true);
        controls();
        if (!hasOlder) byId('group-history').focus({ preventScroll: true });
      } catch (error) {
        if (version === view) feedback('group-error', error.message);
      } finally {
        older.disabled = false;
      }
    });
  }

  return { init, open, close, load, row, active: () => selected };
})();
