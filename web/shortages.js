'use strict';

const shortageViews = (() => {
  let editor;
  let messageVersion = 0;
  let listVersion = 0;
  let searchTimer;
  let focusedCard = null;
  let selecting = false;
  let press;
  const cardKeys = new WeakMap();
  const picks = new Set();
  const states = { open: 'مفتوحة', available: 'اتوفرت · مستنية تبليغ', notified: 'اتبلّغ', delivered: 'اتسلّمت' };
  const events = { available: 'صنف اتوفر', notified: 'اتبلّغ العميل', notified_phone: 'اتبلّغ بالتليفون',
    delivered: 'اتسلّم', undo_available: 'رجعت النواقص مفتوحة', undo_notified: 'اتلغى التبليغ', undo_delivered: 'اتلغى التسليم' };

  function activity(entry) {
    return events[entry.detail] + ' · ' + entry.actor_name;
  }

  function messageLink(ticket, id, caption = 'افتح الرسالة') {
    const link = node('a', caption, 'link');
    link.href = '/?ticket=' + ticket + '&message=' + id;
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      productViews.openInboxTicket(ticket, id);
    });
    return link;
  }

  function button(text, run, variant = 'secondary') {
    const control = node('button', text, 'button button--sm button--' + variant);
    control.type = 'button';
    control.addEventListener('click', () => run(control));
    return control;
  }

  function itemInput(text, name, max, value = '') {
    const label = node('label', text, 'label');
    const input = node('input', '', 'input');
    input.name = name;
    input.dir = 'auto';
    input.maxLength = max;
    input.value = value || '';
    label.append(input);
    return { label, input };
  }

  function itemRow(item = {}, removable = false) {
    const row = node('div', '', 'shortage-item-fields');
    const text = itemInput('الصنف', 'text', 4096, item.text);
    text.input.required = true;
    const quantity = itemInput('الكمية', 'quantity', 80, item.quantity);
    row.append(text.label, quantity.label);
    if (removable) row.append(button('شيل السطر', () => row.remove(), 'tertiary'));
    return row;
  }

  function itemValues(row) {
    return { text: row.querySelector('[name="text"]').value, quantity: row.querySelector('[name="quantity"]').value };
  }

  function selectionControl(entry) {
    const label = node('label', '', 'shortage-message-pick');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = picks.has(entry.id);
    check.setAttribute('aria-label', 'حدد رسالة العميل · ' + dateTime.format(new Date(entry.timestamp)));
    check.addEventListener('change', () => pick(entry.id, check.checked));
    label.append(check);
    return label;
  }

  function syncSelection() {
    byId('ticket').toggleAttribute('data-shortage-selecting', selecting);
    byId('select-shortage-messages').setAttribute('aria-pressed', String(selecting));
    byId('shortage-selection-bar').hidden = !selecting;
    byId('shortage-selection-count').textContent = 'اتحدد ' + picks.size.toLocaleString('ar-EG');
    byId('shortage-selection-add').disabled = !picks.size;
    for (const row of history.querySelectorAll('.message-line.incoming')) {
      const id = Number(row.querySelector('.message').dataset.messageId);
      const checked = picks.has(id);
      row.toggleAttribute('data-shortage-picked', checked);
      row.querySelector('.shortage-message-pick input').checked = checked;
    }
  }

  function pick(id, checked) {
    selecting = true;
    if (!checked) picks.delete(id);
    else if (picks.size < 100) picks.add(id);
    syncSelection();
  }

  function resetSelection(focus = false) {
    clearTimeout(press?.timer);
    press = null;
    if (!selecting) return;
    selecting = false;
    picks.clear();
    syncSelection();
    if (focus) byId('select-shortage-messages').focus({ preventScroll: true });
  }

  function initSelection() {
    byId('select-shortage-messages').addEventListener('click', () => {
      if (selecting) return resetSelection();
      selecting = true;
      syncSelection();
      history.querySelector('.shortage-message-pick input')?.focus({ preventScroll: true });
    });
    byId('shortage-selection-cancel').addEventListener('click', () => resetSelection(true));
    byId('shortage-selection-add').addEventListener('click', openSelected);
    document.addEventListener('keydown', event => {
      if (!selecting || event.key !== 'Escape' || document.querySelector('dialog[open]:not(#ticket)')) return;
      event.preventDefault();
      event.stopPropagation();
      resetSelection(true);
    }, true);
    function candidate(event) {
      if (event.target.closest('button, a, input, label')) return;
      const bubble = event.target.closest('.message.incoming[data-message-id]');
      if (bubble) return Number(bubble.dataset.messageId);
    }
    history.addEventListener('click', event => {
      const id = candidate(event);
      if (!id) return;
      if (press?.fired && press.id === id) {
        press = null;
        event.preventDefault();
        return;
      }
      if (event.shiftKey || selecting) {
        event.preventDefault();
        pick(id, !picks.has(id));
      }
    });
    history.addEventListener('pointerdown', event => {
      clearTimeout(press?.timer);
      press = null;
      const id = candidate(event);
      if (!id || event.pointerType !== 'touch') return;
      const start = { id, pointer: event.pointerId, x: event.clientX, y: event.clientY, fired: false };
      start.timer = setTimeout(() => {
        start.fired = true;
        pick(id, true);
      }, 450);
      press = start;
    });
    history.addEventListener('pointermove', event => {
      if (press?.pointer === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
        clearTimeout(press.timer);
      }
    });
    for (const name of ['pointerup', 'pointercancel', 'pointerleave']) {
      history.addEventListener(name, event => {
        if (press?.pointer === event.pointerId) clearTimeout(press.timer);
      });
    }
    history.addEventListener('contextmenu', event => {
      if (press && candidate(event) === press.id) event.preventDefault();
    });
  }

  async function mutate(control, errorId, path, data, saved) {
    control.disabled = true;
    feedback(errorId, '');
    try {
      await request(path, data);
      saved?.();
      refresh();
      return true;
    } catch (error) {
      feedback(errorId, error.message);
      return false;
    } finally {
      control.disabled = false;
    }
  }

  function canDelete(card) {
    return account?.role === 'admin' || account?.id === card.created_by;
  }

  function customerLine(card) {
    const heading = node('h3', '', 'work-detail card__title');
    if (card.customer_name) heading.append(node('bdi', card.customer_name));
    if (card.mobile) {
      const mobile = node('bdi', card.mobile);
      mobile.dir = 'ltr';
      heading.append(mobile);
    }
    if (!heading.hasChildNodes()) heading.textContent = 'من غير عميل';
    return heading;
  }

  function renderItem(card, item, errorId) {
    const path = '/shortages/' + card.id + '/items/' + item.id;
    const row = node('li', '', 'work-row shortage-item');
    const label = node('label', '', 'shortage-check checkbox__content');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = Boolean(item.done_at);
    check.addEventListener('change', async () => {
      const ok = await mutate(check, errorId, path + (check.checked ? '/complete' : '/reopen'), {});
      if (!ok) check.checked = Boolean(item.done_at);
    });
    const control = node('span', '', 'checkbox__control');
    control.setAttribute('aria-hidden', 'true');
    control.append(node('span', '', 'checkbox__indicator'));
    const description = node('span');
    description.append(node('bdi', item.text));
    if (item.quantity) description.append(node('span', ' · '), node('bdi', item.quantity));
    label.append(check, control, description, node('small', 'اتوفر'));
    const checkbox = node('div', '', 'checkbox checkbox--primary');
    checkbox.append(label);
    row.append(checkbox);
    if (item.done_at) {
      row.append(node('p', item.done_name + ' · ' + dateTime.format(new Date(item.done_at)), 'muted'));
    }
    if (item.notified_at) row.append(chip(item.delivered_at ? 'اتسلّم' : 'اتبلّغ', 'success'));
    const actions = node('div', '', 'work-actions shortage-item-actions');
    if (item.source_ticket_id && item.message_id) actions.append(messageLink(item.source_ticket_id, item.message_id));
    actions.append(button('عدّل الصنف', () => showEditor('item', { card, item })));
    if (canDelete(card) && card.items.length > 1) {
      actions.append(button('احذف الصنف', control => {
        if (confirm('تحذف الصنف ده؟')) mutate(control, errorId, path + '/delete', {});
      }, 'danger'));
    }
    row.append(actions);
    return row;
  }

  function inlineAdd(path, errorId) {
    const form = node('form', '', 'stack shortage-inline');
    const row = itemRow();
    const add = node('button', 'ضيف صنف', 'primary button button--primary');
    add.type = 'submit';
    form.append(row, add);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (add.disabled) return;
      const values = itemValues(row);
      mutate(add, errorId, path + '/items', values, () => {
        const latest = itemValues(row);
        if (latest.text === values.text && latest.quantity === values.quantity) form.reset();
      });
    });
    return form;
  }

  function renderCard(card, errorId, inlineForm) {
    const path = '/shortages/' + card.id;
    const panel = node('article', '', 'work-panel shortage-card card card--default');
    panel.dataset.id = card.id;
    panel.append(customerLine(card), chip(states[card.status], card.status === 'open' ? 'default' : 'success', 'shortage-status'));
    const meta = node('p', '', 'work-detail muted');
    const time = node('time', dateTime.format(new Date(card.created_at)));
    time.dateTime = card.created_at;
    meta.append(node('bdi', card.creator_name), time);
    panel.append(meta);
    if (card.note) {
      const note = node('p', card.note, 'handover-note');
      note.dir = 'auto';
      panel.append(note);
    }
    const next = node('div', '', 'work-actions shortage-next-actions');
    const step = (label, action, variant) => button(label, control => mutate(control, errorId, path + '/' + action, {}), variant);
    if (card.awaiting_notice) {
      if (card.status === 'open') next.append(chip('أصناف اتوفرت ومستنية تبليغ', 'warning'));
      if (card.reply_ticket_id) next.append(button('بلّغ العميل', control => prepareReply(control, errorId, path), 'primary'));
      else if (card.mobile) {
        const phone = node('a', 'اتصل بـ ' + card.mobile, 'button button--sm button--secondary');
        phone.href = 'tel:' + card.mobile;
        phone.dir = 'rtl';
        next.append(phone, step('اتبلّغ بالتليفون', 'notify_phone', 'primary'));
      } else next.append(node('span', 'ضيف رقم العميل علشان تبلّغه.', 'muted'));
      next.append(step('رجّعها مفتوحة', 'undo_available', 'ghost'));
    }
    if (card.awaiting_delivery) next.append(step('اتسلّم', 'deliver', 'primary'), step('تراجع عن التبليغ', 'undo_notified', 'ghost'));
    if (card.has_delivered) next.append(step('تراجع عن التسليم', 'undo_delivered', 'ghost'));
    if (next.childElementCount) panel.append(next);
    const actions = node('div', '', 'work-actions');
    if (card.ticket_id && (errorId !== 'linked-shortages-error' || card.ticket_id !== selected)) {
      const link = node('a', 'افتح المحادثة', 'work-link link');
      link.href = '/?ticket=' + card.ticket_id;
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openTicket(card.ticket_id);
      });
      actions.append(link);
    }
    actions.append(button('عدّل الكارت', () => showEditor('card', { card })));
    if (canDelete(card)) {
      actions.append(button('احذف الكارت', control => {
        if (confirm('تحذف الكارت وكل الأصناف اللي فيه؟')) mutate(control, errorId, path + '/delete', {});
      }, 'danger'));
    }
    panel.append(actions);
    const items = node('ul', '', 'work-list');
    items.append(...card.items.map(item => renderItem(card, item, errorId)));
    panel.append(items, inlineForm || inlineAdd(path, errorId));
    if (card.history?.length) {
      const details = node('details', '', 'shortage-history');
      const log = node('ul', '', 'work-list');
      details.append(node('summary', 'سجل الكارت'), log);
      for (const entry of [...card.history].reverse()) {
        const row = node('li', activity(entry) + ' · ' + dateTime.format(new Date(entry.created_at)), 'muted');
        if (entry.message_id && entry.message_ticket_id) {
          row.append(' · ', messageLink(entry.message_ticket_id, entry.message_id, 'افتح رسالة التبليغ'));
        }
        log.append(row);
      }
      panel.append(details);
    }
    return panel;
  }

  async function prepareReply(control, errorId, path) {
    control.disabled = true;
    feedback(errorId, '');
    try {
      const prepared = await request(path + '/reply-draft');
      if (control.isConnected) openShortageDraft(prepared);
    } catch (error) {
      if (control.isConnected) feedback(errorId, error.message);
    } finally {
      control.disabled = false;
    }
  }

  function renderCards(id, cards) {
    const grid = byId(id);
    const existing = new Map(Array.from(grid.children, panel => [Number(panel.dataset.id), panel]));
    cards.forEach((card, index) => {
      let panel = existing.get(card.id);
      const key = JSON.stringify([card, canDelete(card), id === 'linked-shortages' ? selected : null]);
      if (!panel || cardKeys.get(panel) !== key) {
        const inlineForm = panel?.querySelector('.shortage-inline');
        const focused = inlineForm?.contains(document.activeElement) ? document.activeElement : null;
        const view = renderCard(card, id === 'shortage-grid' ? 'shortage-error' : 'linked-shortages-error',
          inlineForm);
        panel?.replaceWith(view);
        panel = view;
        cardKeys.set(panel, key);
        focused?.focus({ preventScroll: true });
      }
      if (grid.children[index] !== panel) grid.insertBefore(panel, grid.children[index] || null);
      existing.delete(card.id);
    });
    for (const panel of existing.values()) panel.remove();
    byId(id === 'shortage-grid' ? 'shortage-empty' : 'linked-shortages-empty').hidden = cards.length > 0;
  }

  async function refreshPage() {
    const version = ++listVersion;
    if (byId('shortages-page').hidden) return;
    const query = new URLSearchParams({ q: byId('shortage-search').value, filter: byId('shortage-filter').value });
    if (focusedCard) query.set('card', focusedCard);
    try {
      const [cards, counts] = await Promise.all([request('/shortages?' + query), request('/shortages/counts')]);
      if (version === listVersion && !byId('shortages-page').hidden) {
        renderCards('shortage-grid', cards);
        byId('shortage-filter').querySelector('[value="available"]').textContent =
          'اتوفرت ومستنية تبليغ · ' + counts.awaiting_notice.toLocaleString('ar-EG');
        byId('shortage-clear-card').hidden = !focusedCard;
      }
    } catch (error) {
      if (version === listVersion) {
        byId('shortage-grid').querySelector('.loading')?.remove();
        feedback('shortage-error', error.message);
      }
    }
  }

  function messageLines() {
    return byId('shortage-message-text').value.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  }

  function syncQuantities() {
    const list = byId('shortage-message-quantities');
    const previous = Array.from(list.querySelectorAll('input'), input => ({ text: input.dataset.item, quantity: input.value }));
    list.replaceChildren(...messageLines().slice(0, 100).map(line => {
      const index = previous.findIndex(prior => prior.text === line);
      const value = index < 0 ? '' : previous.splice(index, 1)[0].quantity;
      const field = itemInput('الكمية · ' + line.slice(0, 80), 'quantity', 80, value);
      field.input.dataset.item = line;
      return field.label;
    }));
  }

  function showEditor(mode, data = {}) {
    const form = byId('shortage-form');
    const modal = byId('shortage-dialog');
    editor = { mode, ...data };
    form.reset();
    byId('shortage-save').disabled = false;
    byId('shortage-dialog-title').textContent = {
      new: 'كارت جديد', card: 'عدّل الكارت', item: 'عدّل الصنف', message: 'ضيف للنواقص', selected: 'ضيف الرسائل للنواقص',
    }[mode];
    const customerFields = byId('shortage-customer-fields');
    customerFields.hidden = mode !== 'new' && mode !== 'card';
    for (const field of customerFields.querySelectorAll('input, textarea')) {
      field.disabled = customerFields.hidden;
      field.value = data.card?.[field.name] || '';
    }
    byId('shortage-message-fields').hidden = mode !== 'message';
    const rows = byId('shortage-item-rows');
    rows.replaceChildren(...(mode === 'new' || mode === 'item' ? [itemRow(data.item)]
      : mode === 'selected' ? data.items.map(item => itemRow(item)) : []));
    byId('shortage-add-row').hidden = mode !== 'new';
    const message = byId('shortage-message-text');
    message.required = mode === 'message';
    if (mode === 'message') {
      message.value = data.text;
      byId('shortage-message-quantities').replaceChildren();
      syncQuantities();
    }
    byId('shortage-destination-field').hidden = mode !== 'message' && mode !== 'selected';
    if (mode === 'message' || mode === 'selected') {
      const destination = byId('shortage-destination');
      destination.replaceChildren(new Option('كارت جديد', ''), ...data.openCards.map(card =>
        new Option((mode === 'selected' ? 'ضيفهم للكارت المفتوح' : 'ضيفه لكارت العميل المفتوح') + ' · ' + card.items[0].text.slice(0, 50) + ' · ' +
          dateTime.format(new Date(card.created_at)), card.id)));
    }
    feedback('shortage-form-error', '');
    if (!modal.open) modal.showModal();
    const firstField = mode === 'item' || mode === 'selected' ? rows : customerFields;
    (mode === 'message' ? message : firstField.querySelector('input')).focus();
  }

  async function openSelected() {
    if (!picks.size || !currentTicket) return;
    const version = ++messageVersion;
    const ticket = selected;
    const view = ticketView;
    const ids = currentTicket.messages.filter(message => picks.has(message.id)).map(message => message.id);
    const control = byId('shortage-selection-add');
    control.disabled = true;
    feedback('ticket-error', '');
    try {
      const { messages, open_cards } = await request('/tickets/' + ticket + '/shortage-defaults?messages=' + ids.join(','));
      if (version !== messageVersion || view !== ticketView || !selecting) return;
      const items = messages.map(message => {
        const text = messageText(message, false).replace(/\s*[\r\n]+\s*/g, ' ').trim() || '[رسالة]';
        return { message_id: message.id, text: text.length > 4096 ? text.slice(0, 4095) + '…' : text };
      });
      showEditor('selected', { ticket, items, openCards: open_cards });
    } catch (error) {
      if (version === messageVersion && view === ticketView) feedback('ticket-error', error.message);
    } finally {
      if (version === messageVersion && view === ticketView) syncSelection();
    }
  }

  async function openFromMessage(ticket, message, keepTicket = true) {
    const version = ++messageVersion;
    const view = ticketView;
    const errorId = keepTicket || selected === ticket ? 'ticket-error' : 'board-error';
    feedback(errorId, '');
    try {
      const { message_text, open_cards } = await request('/tickets/' + ticket + '/shortage-defaults?message=' + message.id);
      if (version !== messageVersion || (keepTicket && (view !== ticketView || !byId('ticket').open))) return;
      showEditor('message', { ticket, message, text: message_text?.trim() ? message_text : messageText(message, true),
        openCards: open_cards });
    } catch (error) {
      if (version === messageVersion && (!keepTicket || view === ticketView)) feedback(errorId, error.message);
    }
  }

  async function openLatest(ticket) {
    const version = ++messageVersion;
    const errorId = selected === ticket ? 'ticket-error' : 'board-error';
    try {
      const data = await request('/tickets/' + ticket);
      if (version !== messageVersion) return;
      const items = (data.messages || []).filter(item => item.ticket_id === ticket).reverse();
      const message = items.find(item => item.direction === 'incoming') || items[0];
      if (!message) throw new Error('مفيش رسالة تضيف منها نواقص.');
      await openFromMessage(ticket, message, false);
    } catch (error) {
      if (version === messageVersion) feedback(errorId, error.message);
    }
  }

  function init() {
    initSelection();
    const form = byId('shortage-form');
    byId('shortage-empty').append(productViews.empty('box', 'مفيش كروت في القائمة دي.',
      productViews.button('ضيف كارت', 'plus', () => showEditor('new'), 'primary')));
    byId('new-shortage').addEventListener('click', () => showEditor('new'));
    byId('shortage-search').addEventListener('input', () => {
      listVersion++;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refreshPage, 180);
    });
    byId('shortage-filter').addEventListener('change', () => {
      if (focusedCard) clearCard();
      refreshPage();
    });
    byId('shortage-clear-card').addEventListener('click', () => { clearCard(); refreshPage(); });
    byId('shortage-message-text').addEventListener('input', syncQuantities);
    byId('shortage-add-row').addEventListener('click', () => {
      const rows = byId('shortage-item-rows');
      if (rows.childElementCount >= 100) return;
      const row = itemRow({}, true);
      rows.append(row);
      row.querySelector('input').focus();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const current = editor;
      const save = byId('shortage-save');
      if (save.disabled || !current) return;
      let path = '/shortages';
      let data;
      if (current.mode === 'message') {
        path = '/tickets/' + current.ticket + '/shortages';
        const text = byId('shortage-message-text').value;
        const quantities = Array.from(byId('shortage-message-quantities').querySelectorAll('input'), input => input.value);
        if (!messageLines().length || messageLines().length > 100) {
          feedback('shortage-form-error', 'اكتب من صنف واحد لـ ١٠٠ صنف، كل صنف في سطر.');
          return;
        }
        data = { text, quantities, message_id: current.message.id, card_id: Number(byId('shortage-destination').value) || null };
      } else if (current.mode === 'selected') {
        path = '/tickets/' + current.ticket + '/shortages';
        data = { card_id: Number(byId('shortage-destination').value) || null,
          items: Array.from(byId('shortage-item-rows').children, (row, index) => ({
            ...itemValues(row), message_id: current.items[index].message_id,
          })) };
      } else if (current.mode === 'item') {
        path += '/' + current.card.id + '/items/' + current.item.id + '/edit';
        data = itemValues(byId('shortage-item-rows'));
      } else {
        data = { customer_name: form.elements.customer_name.value, mobile: form.elements.mobile.value,
          note: form.elements.note.value };
        if (current.mode === 'new') data.items = Array.from(byId('shortage-item-rows').children, itemValues);
        else path += '/' + current.card.id + '/edit';
      }
      mutate(save, 'shortage-form-error', path, data, () => {
        if (editor !== current) return;
        if (current.mode === 'new') {
          byId('shortage-filter').value = 'open';
          byId('shortage-search').value = '';
        }
        byId('shortage-dialog').close();
        if (current.mode === 'selected') resetSelection(true);
      });
    });
  }

  function clearCard() {
    focusedCard = null;
    window.history.replaceState(null, '', '#shortages-page');
  }

  function navigate(params) {
    focusedCard = params.get('card');
    const filter = params.get('filter') === 'done' ? 'delivered' : params.get('filter');
    if (focusedCard || ['all', 'open', 'available', 'notified', 'delivered'].includes(filter)) {
      byId('shortage-filter').value = focusedCard ? 'all' : filter;
      byId('shortage-search').value = '';
    }
    refreshPage();
  }

  return { init, refresh: refreshPage, navigate, openFromMessage, openLatest, selectionControl, syncSelection, resetSelection,
    activity, linked: cards => renderCards('linked-shortages', cards) };
})();
