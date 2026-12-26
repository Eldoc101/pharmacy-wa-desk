'use strict';

const adminViews = (() => {
const byId = id => document.getElementById(id);
const staffForm = byId('staff-form');
const snippetForm = byId('snippet-form');
const resetForm = byId('reset-form');
const resetDialog = byId('reset-dialog');
let editing = null;
let resetting = null;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(id, text, failed = false) {
  const element = byId(id + '-message');
  element.textContent = text;
  element.className = failed ? 'error alert alert--danger' : 'alert alert--success';
  element.hidden = !text;
}

async function request(path, data) {
  const response = await fetch('/api/admin' + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  }).catch(() => { throw new Error('تعذر الاتصال بالخادم.'); });
  if (response.status === 401) {
    location.assign('/login');
    throw new Error('انتهت الجلسة.');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'تعذر تنفيذ الطلب.');
  }
  return response.status === 204 ? undefined : response.json();
}

async function run(button, section, action) {
  button.disabled = true;
  message(section, '');
  try {
    await action();
  } catch (error) {
    message(section, error.message, true);
  } finally {
    button.disabled = false;
  }
}

function button(label, action, variant = 'secondary') {
  const element = node('button', label, 'button button--sm button--' + variant);
  element.type = 'button';
  element.addEventListener('click', () => action(element));
  return element;
}

async function loadStaff() {
  const users = await request('/users');
  byId('staff-list').replaceChildren(...users.map(person => {
    const row = node('article', '', 'admin-row');
    const label = node('strong');
    label.append(node('bdi', person.display_name), ' · ', node('bdi', '@' + person.username));
    const status = person.role === 'admin' ? 'مدير' : person.active ? 'موظف نشط' : 'موظف معطّل';
    row.append(label, node('p', status, 'muted'));
    if (person.role === 'staff') {
      const actions = node('div', '', 'reply-actions');
      actions.append(
        button(person.active ? 'تعطيل الحساب' : 'تفعيل الحساب', control => run(control, 'staff', async () => {
          await request('/users/' + person.id + '/active', { active: !person.active });
          await loadStaff();
        })),
        button('إعادة تعيين كلمة المرور', () => {
          resetting = person.id;
          resetForm.reset();
          byId('reset-user').textContent = person.display_name;
          message('reset', '');
          resetDialog.showModal();
        }),
      );
      row.append(actions);
    }
    return row;
  }));
}

staffForm.addEventListener('submit', event => {
  event.preventDefault();
  run(staffForm.querySelector('button'), 'staff', async () => {
    await request('/users', {
      name: staffForm.elements.display.value,
      username: staffForm.elements.username.value,
      password: staffForm.elements.password.value,
    });
    staffForm.reset();
    await loadStaff();
    message('staff', 'تم إضافة الموظف.');
  });
});

resetForm.addEventListener('submit', event => {
  event.preventDefault();
  run(resetForm.querySelector('button'), 'reset', async () => {
    await request('/users/' + resetting + '/password', { password: resetForm.elements.password.value });
    resetForm.reset();
    resetDialog.close();
    message('staff', 'تم تغيير كلمة المرور وإنهاء جلسات الموظف.');
  });
});

function editSnippet(item) {
  editing = item?.id ?? null;
  snippetForm.elements.heading.value = item?.title ?? '';
  snippetForm.elements.text.value = item?.text ?? '';
  snippetForm.querySelector('[type=submit]').textContent = item ? 'حفظ التعديل' : 'إضافة رد محفوظ';
  byId('cancel-edit').hidden = !item;
  if (item) snippetForm.elements.heading.focus();
}

async function loadSnippets() {
  const snippets = await request('/snippets');
  const rows = snippets.map(item => {
    const row = node('article', '', 'admin-row');
    const title = node('h3', item.title);
    const text = node('p', item.text, 'preview');
    title.dir = text.dir = 'auto';
    const actions = node('div', '', 'reply-actions');
    actions.append(button('تعديل', () => editSnippet(item)), button('حذف', control => {
      if (!window.confirm('حذف الرد المحفوظ «' + item.title + '»؟')) return;
      run(control, 'snippet', async () => {
        await request('/snippets/' + item.id + '/delete', {});
        if (editing === item.id) editSnippet();
        await loadSnippets();
        message('snippet', 'تم حذف الرد المحفوظ.');
      });
    }, 'danger'));
    row.append(title, text, actions);
    return row;
  });
  byId('snippet-list').replaceChildren(...(rows.length ? rows : [node('p', 'لا توجد ردود محفوظة.', 'muted empty-state')]));
}

byId('cancel-edit').addEventListener('click', () => editSnippet());
snippetForm.addEventListener('submit', event => {
  event.preventDefault();
  run(snippetForm.querySelector('[type=submit]'), 'snippet', async () => {
    await request('/snippets' + (editing === null ? '' : '/' + editing), {
      title: snippetForm.elements.heading.value, text: snippetForm.elements.text.value,
    });
    editSnippet();
    await loadSnippets();
    message('snippet', 'تم حفظ الرد.');
  });
});

  return {
    load(panel) {
      if (panel === 'people') return loadStaff().catch(error => message('staff', error.message, true));
      return loadSnippets().catch(error => message('snippet', error.message, true));
    },
  };
})();
