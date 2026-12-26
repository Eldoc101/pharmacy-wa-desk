import type { Request, Response, Router } from 'express';
import QRCode from 'qrcode';
import type { User } from './accounts.js';
import type { MessageStore } from './db.js';
import { contactCsv, contactSegments, normalizeMobile, notificationKeys, parseContactCsv, validTags } from './product.js';
import type { NotificationSettings } from './product.js';
import { inboxRefinements, parseSearchState, validSearchCategories } from './conversation.js';

const invalid = 'تحقق من البيانات المدخلة.';
const missing = 'العميل غير موجود.';
const reject = (res: Response, status: number, error: string) => res.status(status).json({ error });
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !value.includes('\0');
const id = (value: unknown) => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 2147483647
  && /^\d+$/.test(String(value)) ? Number(value) : 0;
const account = (res: Response): User => res.locals.user;

export function installProductRoutes(api: Router, store: MessageStore, publish: () => void,
  sessionKey: (req: Request) => string, states: () => unknown) {
  const { product, accounts, conversations } = store;
  const { security } = accounts;
  api.get('/inbox', async (req, res) => {
    const { folder = 'all', q = '', sort, date, metric, filters: raw } = req.query;
    if (!text(folder, 160) || !text(q, 200) || (sort !== undefined && sort !== 'oldest' && sort !== 'newest') ||
      (date !== undefined && (!text(date, 10) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') ||
        Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) ||
      (metric !== undefined && metric !== 'opened' && metric !== 'closed')) return reject(res, 400, invalid);
    let filters;
    if (raw !== undefined) {
      if (!text(raw, 1000)) return reject(res, 400, invalid);
      try { filters = inboxRefinements(JSON.parse(raw)); } catch { return reject(res, 400, invalid); }
      if (!filters) return reject(res, 400, invalid);
    }
    const user = account(res).id;
    const isGroupFolder = folder === 'groups' || folder === 'hidden-groups';
    const [data, folders, group_counts, groups] = await Promise.all([
      product.inbox(user, { folder, q: q.trim(), oldest: sort === 'oldest', date, metric, filters }),
      conversations.folders(user),
      store.groups.counts(user),
      isGroupFolder ? store.groups.list(user, folder === 'hidden-groups', q.trim(), sort === 'oldest') : [],
    ]);
    res.json({ ...data, tickets: isGroupFolder ? [] : data.tickets, channels: states(), folders, group_counts, groups });
  });
  api.post(['/inbox/folders', '/inbox/folders/:id'], async (req, res) => {
    const { name, shared, filters: raw } = req.body ?? {};
    const filters = inboxRefinements(raw);
    if (!text(name, 80) || !name.trim() || typeof shared !== 'boolean' || !filters) return reject(res, 400, invalid);
    const folder = await conversations.saveFolder(account(res).id, name.trim(), shared, filters,
      req.params.id ? Number(req.params.id) : undefined);
    if (!folder) return reject(res, 409, 'اسم الفولدر موجود أو التعديل لصاحبه بس.');
    publish();
    res.status(200).json(folder);
  });
  api.post('/inbox/folders/:id/delete', async (req, res) => {
    if (!await conversations.deleteFolder(account(res).id, Number(req.params.id))) {
      return reject(res, 404, 'الفولدر غير موجود أو الحذف لصاحبه بس.');
    }
    publish();
    res.sendStatus(204);
  });
  api.get('/dashboard', async (_req, res) => res.json(await product.dashboard(account(res).id)));
  api.get('/contacts', async (req, res) => {
    const { q = '', tag, segment = 'all' } = req.query;
    const selected = contactSegments.find(key => key === segment);
    if (!text(q, 200) || (tag !== undefined && !text(tag, 32)) || !selected) return reject(res, 400, invalid);
    res.json(await product.contacts(q.trim(), tag || null, selected));
  });
  api.post('/contacts', async (req, res) => {
    const { name, mobile: raw } = req.body ?? {};
    const mobile = normalizeMobile(raw);
    if (!text(name, 120) || !name.trim() || !mobile) return reject(res, 400, invalid);
    const created = await product.addContact({ name: name.trim(), mobile, notes: '', tags: [] }, account(res).id);
    publish();
    res.status(201).json(created);
  });
  api.get('/contacts/:id', async (req, res) => {
    const profile = await product.contact(Number(req.params.id));
    if (!profile) return reject(res, 404, missing);
    res.json(profile);
  });
  api.post('/contacts/:id', async (req, res) => {
    const { name, notes, tags } = req.body ?? {};
    if (!text(name, 120) || !text(notes, 64_000) || !validTags(tags)) return reject(res, 400, invalid);
    const result = await product.editContact(Number(req.params.id), name.trim(), notes, [...new Set(tags)], account(res).id);
    if (result === 'missing') return reject(res, 404, missing);
    if (result === 'invalid_tags') return reject(res, 400, 'اختار الوسوم من القائمة.');
    publish();
    res.sendStatus(204);
  });
  api.get('/search', async (req, res) => {
    const { q, categories: raw } = req.query;
    const categories = typeof raw === 'string' ? (raw ? raw.split(',') : []) : raw;
    if (!text(q, 200) || (categories !== undefined && !validSearchCategories(categories))) return reject(res, 400, invalid);
    res.json(q.trim() ? await product.search(q.trim(), categories) : []);
  });
  api.get('/tags', async (_req, res) => res.json(await product.tags()));
  api.get('/closing-categories', async (_req, res) => res.json(await product.categories()));
  api.get('/profile', async (_req, res) => res.json(await product.profile(account(res).id)));
  api.post('/profile', async (req, res) => {
    const { default_view: view, notification_settings: changes, density, search_state: rawSearch } = req.body ?? {};
    if (view !== undefined && view !== 'board' && view !== 'inbox' && view !== null) return reject(res, 400, invalid);
    const notifications: Partial<NotificationSettings> = {};
    if (changes !== undefined) {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return reject(res, 400, invalid);
      for (const [key, value] of Object.entries(changes)) {
        const field = notificationKeys.find(name => name === key);
        if (!field || typeof value !== 'boolean') return reject(res, 400, invalid);
        notifications[field] = value;
      }
    }
    if (density !== undefined && density !== 'comfortable' && density !== 'compact') return reject(res, 400, invalid);
    const search = rawSearch === undefined ? undefined : parseSearchState(rawSearch);
    if (rawSearch !== undefined && !search) return reject(res, 400, invalid);
    await product.preferences(account(res).id, view, notifications, density, search);
    res.sendStatus(204);
  });
  api.post('/activity', async (req, res) => {
    const { away } = req.body ?? {};
    if (away !== undefined && typeof away !== 'boolean') return reject(res, 400, invalid);
    if (await product.activity(account(res).id, away)) publish();
    res.sendStatus(204);
  });
  api.post('/totp/setup', async (req, res) => {
    const user = await accounts.passwordMatches(account(res).username, req.body?.password);
    if (!user) return reject(res, 403, 'كلمة المرور غير صحيحة.');
    const setup = await security.begin({ id: user.id, hash: user.password_hash, token: sessionKey(req) });
    if (!setup) return reject(res, 409, 'راجع إعدادات التحقق أو سجّل الدخول من جديد.');
    res.json({ secret: setup.secret, qr: await QRCode.toDataURL(setup.uri, { width: 220 }) });
  });
  const factorError = (res: Response, result: { outcome: string; retryAfter?: number }) => {
    if (result.outcome === 'limited') {
      return reject(res.set('Retry-After', String(result.retryAfter)), 429, 'محاولات كثيرة. جرّب بعد خمس دقايق.');
    }
    if (result.outcome === 'required') return reject(res, 409, 'التحقق بخطوتين مطلوب للمديرين.');
    if (result.outcome === 'expired') return reject(res, 409, 'ابدأ الإعداد من جديد.');
    return reject(res, 403, 'الرمز غير صحيح أو اتستخدم قبل كده.');
  };
  api.post('/totp/activate', async (req, res) => {
    const result = await security.activate(account(res).id, sessionKey(req), req.body?.code);
    if (result.outcome !== 'ok') return factorError(res, result);
    res.json({ recovery_codes: result.codes });
  });
  api.post('/totp/disable', async (req, res) => {
    const user = await accounts.passwordMatches(account(res).username, req.body?.password);
    if (!user) return reject(res, 403, 'كلمة المرور غير صحيحة.');
    const result = await security.disable({ id: user.id, hash: user.password_hash, token: sessionKey(req) }, req.body?.code);
    if (result.outcome !== 'ok') return factorError(res, result);
    res.sendStatus(204);
  });

  // The existing /admin middleware runs before this router is installed.
  api.get('/admin/contacts/duplicates', async (req, res) => {
    const contact = req.query.contact === undefined ? undefined : id(req.query.contact);
    if (contact === 0) return reject(res, 400, invalid);
    res.json(await product.duplicates(contact));
  });
  api.post('/admin/contacts/merge', async (req, res) => {
    const keep = id(req.body?.keep);
    const remove = id(req.body?.remove);
    if (!keep || !remove || keep === remove) return reject(res, 400, invalid);
    if (!await product.merge(keep, remove, account(res).id)) return reject(res, 404, missing);
    publish();
    res.sendStatus(204);
  });
  api.post('/admin/contacts/:id/block', async (req, res) => {
    const { blocked } = req.body ?? {};
    if (typeof blocked !== 'boolean') return reject(res, 400, invalid);
    if (!await product.block(Number(req.params.id), blocked, account(res).id)) return reject(res, 404, missing);
    publish();
    res.sendStatus(204);
  });
  api.post('/admin/contacts/import', async (req, res) => {
    if (!text(req.body?.csv, 2_000_000)) return reject(res, 400, invalid);
    const items = parseContactCsv(req.body.csv);
    if (!items?.length) return reject(res, 400, 'راجع أعمدة ملف CSV والبيانات.');
    const result = await product.importContacts(items, account(res).id);
    publish();
    res.status(201).json(result);
  });
  api.get('/admin/contacts/export', async (_req, res) => {
    res.set('Content-Disposition', 'attachment; filename="contacts.csv"').type('text/csv')
      .send(contactCsv(await product.exportContacts()));
  });
  api.post(['/admin/tags', '/admin/tags/:id'], async (req, res) => {
    const { name, colour } = req.body ?? {};
    if (!text(name, 32) || !name.trim() || typeof colour !== 'string' || !/^#[a-f\d]{6}$/i.test(colour)) {
      return reject(res, 400, invalid);
    }
    const tag = await product.saveTag(name.trim(), colour, req.params.id ? Number(req.params.id) : undefined);
    if (!tag) return reject(res, 409, 'الوسم غير موجود أو الاسم مستخدم.');
    publish();
    res.json(tag);
  });
  api.post('/admin/tags/:id/delete', async (req, res) => {
    if (!await product.deleteTag(Number(req.params.id))) return reject(res, 404, 'الوسم غير موجود.');
    publish();
    res.sendStatus(204);
  });
  api.get('/admin/closing-categories', async (_req, res) => res.json(await product.categories(true)));
  api.post(['/admin/closing-categories', '/admin/closing-categories/:id'], async (req, res) => {
    const { name, active = true } = req.body ?? {};
    if (!text(name, 80) || !name.trim() || typeof active !== 'boolean') return reject(res, 400, invalid);
    const category = await product.saveCategory(name.trim(), active, req.params.id ? Number(req.params.id) : undefined);
    if (!category) return reject(res, 409, 'الفئة غير متاحة أو الاسم مستخدم.');
    publish();
    res.json(category);
  });
  api.get('/admin/desk-settings', async (_req, res) => res.json(await product.settings()));
  api.post('/admin/desk-settings/auto-close', async (req, res) => {
    const { days } = req.body ?? {};
    if (days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)) {
      return reject(res, 400, invalid);
    }
    await product.autoCloseSetting(days);
    res.sendStatus(204);
  });
  api.post('/admin/desk-settings/require-totp', async (req, res) => {
    const { required } = req.body ?? {};
    if (typeof required !== 'boolean') return reject(res, 400, invalid);
    if (!await security.requireAdmins(required, account(res).id)) {
      return reject(res, 409, 'فعّل التحقق بخطوتين في حسابك الأول.');
    }
    res.sendStatus(204);
  });
}
