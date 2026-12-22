import crypto from 'node:crypto';
import { tx } from './db.js';
import { prettyDate, prettyTime, todayIn, addDays, isDate } from './dates.js';

const token = () => crypto.randomBytes(18).toString('base64url');
const nowIso = () => new Date().toISOString();

// "the third", "Dec twenty-first" -> "the 3rd", "Dec 21st", so dates written as words are read
// like digits. Only after "the" or a month, so "first time" stays as it is.
const ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth',
  'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const suffix = (n) => (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');
export function ordinalWords(text) {
  return String(text ?? '').replace(/\b(the|jan[a-z]*|feb[a-z]*|mar[a-z]*|apr[a-z]*|may|jun[a-z]*|jul[a-z]*|aug[a-z]*|sep[a-z]*|oct[a-z]*|nov[a-z]*|dec[a-z]*)(\.?\s+)(?:(twenty|thirty)[\s-]?)?([a-z]+)\b/gi, (all, lead, gap, tens, w) => {
    let n = ORD.indexOf(w.toLowerCase());
    if (tens) { if (n < 1 || n > 9) return all; n += tens.toLowerCase() === 'twenty' ? 20 : 30; }
    else if (n < 1) { if (/^thirtieth$/i.test(w)) n = 30; else return all; }
    return n > 31 ? all : `${lead}${gap}${n}${suffix(n)}`;
  });
}

// Stages shown on the dashboard for every cleaning, in order.
export const STAGES = ['Booked', 'Approval requested', 'Approved', 'Cleaner texted', 'Cleaner confirmed', 'Cleaned', 'Payment requested', 'Paid'];

export function createService({ db, config, notifier }) {
  const link = (p) => `${config.baseUrl}${p}`;

  function logEvent(cleaningId, stage, detail = null) {
    db.prepare('INSERT INTO events (cleaning_id, stage, detail, at) VALUES (?,?,?,?)').run(cleaningId, stage, detail, nowIso());
  }

  const get = (id) => db.prepare('SELECT * FROM cleanings WHERE id = ?').get(id);

  function update(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE cleanings SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map(k => fields[k]), nowIso(), id);
    return get(id);
  }

  // What the next guests look like after a cleaning date, for the message text.
  function turnoverNote(date) {
    const sameDay = db.prepare("SELECT 1 FROM bookings WHERE status='active' AND check_in = ?").get(date);
    if (sameDay) return `Next guests arrive ${prettyTime(config.checkinTime)} the same day, so please be done by then.`;
    const next = db.prepare("SELECT check_in FROM bookings WHERE status='active' AND check_in > ? ORDER BY check_in LIMIT 1").get(date);
    return next ? `Next guests arrive ${prettyDate(next.check_in)}.` : 'No guests booked right after.';
  }

  // "<date>. Guest checks out at 11 AM. Next guests arrive <date>." plus any note.
  function dayDetails(c) {
    const isCheckout = db.prepare("SELECT 1 FROM bookings WHERE status='active' AND check_out = ?").get(c.date);
    const checkout = isCheckout ? `Guest checks out at ${prettyTime(config.checkoutTime)}. ` : '';
    return `${prettyDate(c.date)}. ${checkout}${turnoverNote(c.date)}${c.note ? ` Note: ${c.note}` : ''}`;
  }

  function describe(c) {
    return dayDetails(c).replace(/^([^.]*)\./, `$1 at ${config.propertyName}.`);
  }

  // The group text for a new cleaning (Mark's wording, 2026-11-02).
  function requestText(c) {
    return `New cleaning request for ${config.propertyName}: ${dayDetails(c)}`;
  }

  // ---- Approval of a new cleaning ------------------------------------------------

  async function requestApproval(c, reason = 'New booking', { text = true } = {}) {
    const t = token();
    c = update(c.id, { status: 'awaiting_approval', approval_token: t });
    logEvent(c.id, 'Approval requested', reason);
    if (text) await notifier.approvers(`Approve cleaning ${prettyDate(c.date)}?`, (p) =>
      `${reason}: cleaning needed ${describe(c)} Approve or decline: ${link(`/a/${t}?by=${encodeURIComponent(p.name)}`)}`);
    return c;
  }

  function confirmText(c) {
    return requestText(c);
  }

  async function approve(approvalToken, by) {
    const c = db.prepare('SELECT * FROM cleanings WHERE approval_token = ?').get(approvalToken);
    if (!c) return { error: 'This link is not valid any more.' };
    if (c.status !== 'awaiting_approval') return { cleaning: c, already: true };
    const done = update(c.id, { status: 'approved', approved_by: by, approved_at: nowIso(), approval_token: null });
    logEvent(c.id, 'Approved', `by ${by}`);
    // Approving is the go-ahead to tell the group, so this one is sent straight away.
    const kind = c.group_known_date ? 'moved' : 'confirmed';
    const body = kind === 'moved'
      ? `CLEANING DATE CHANGED: was ${prettyDate(c.group_known_date)}, now ${describe(done)}`
      : confirmText(done);
    // Phone mode: the text can only go out from a phone, so it waits to be shared there.
    if (config.groupMode === 'phone') {
      const message = await askAboutGroupMessage(done, kind, body);
      return { cleaning: get(c.id), message };
    }
    await sendGroupNow(done, kind, body, by);
    return { cleaning: get(c.id) };
  }

  // Approve a proposed cleaning from the calendar, the same two ways as adding one by hand:
  // already arranged (nothing texted) or text the group (the message is shown before it goes out).
  async function approveProposal(id, by, { alreadyArranged = false, note = '' } = {}) {
    let c = get(id);
    if (!c) return { error: 'Cleaning not found.' };
    if (c.status !== 'awaiting_approval') return { cleaning: c, already: true };
    const prevKnown = c.group_known_date;
    c = update(c.id, { status: 'approved', approved_by: by, approved_at: nowIso(), approval_token: null, ...(note ? { note } : {}) });
    logEvent(c.id, 'Approved', `by ${by}`);
    if (alreadyArranged) {
      c = update(c.id, { group_known_date: c.date, cleaner_confirmed_at: nowIso() });
      logEvent(c.id, 'Cleaner texted', `Arranged directly with ${config.cleaner?.name || 'the cleaner'}, no text sent`);
      logEvent(c.id, 'Cleaner confirmed', 'Already arranged');
      return { cleaning: c };
    }
    const moved = prevKnown && prevKnown !== c.date;
    const msg = await askAboutGroupMessage(c, moved ? 'moved' : 'confirmed',
      moved ? `CLEANING DATE CHANGED: was ${prettyDate(prevKnown)}, now ${describe(c)}` : confirmText(c));
    return { cleaning: c, message: msg };
  }

  async function decline(approvalToken, by) {
    const c = db.prepare('SELECT * FROM cleanings WHERE approval_token = ?').get(approvalToken);
    if (!c) return { error: 'This link is not valid any more.' };
    if (c.status !== 'awaiting_approval') return { cleaning: c, already: true };
    update(c.id, { status: 'declined', approval_token: null });
    logEvent(c.id, 'Declined', `by ${by}`);
    if (c.group_known_date) await askAboutGroupMessage(get(c.id), 'cancelled', `CLEANING CANCELLED: ${prettyDate(c.group_known_date)} is no longer needed.`, { askBy: 'text' });
    return { cleaning: get(c.id) };
  }

  // ---- Group messages: every change asks before texting the shared thread ----------

  async function sendGroupNow(c, kind, body, by) {
    db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status='pending'").run(c.id);
    db.prepare('INSERT INTO group_messages (cleaning_id, kind, body, status, token, decided_by, decided_at, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(c.id, kind, body, 'sent', token(), by, nowIso(), nowIso());
    await notifier.group(body);
    const live = ['approved', 'completed', 'paid'].includes(get(c.id).status);
    update(c.id, { group_notified_at: nowIso(), group_known_date: live ? get(c.id).date : null, ...(kind !== 'custom' ? { cleaner_confirmed_at: null } : {}) });
    logEvent(c.id, 'Cleaner texted', body);
  }

  // Creates a draft for the shared thread. askBy 'text' also texts Mark and Danielle a
  // link to decide (used when the change came from Airbnb and nobody is at the dashboard).
  async function askAboutGroupMessage(c, kind, body, { askBy = 'dashboard' } = {}) {
    db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status='pending'").run(c.id);
    const t = token();
    const r = db.prepare('INSERT INTO group_messages (cleaning_id, kind, body, status, token, created_at) VALUES (?,?,?,?,?,?)')
      .run(c.id, kind, body, 'pending', t, nowIso());
    logEvent(c.id, 'Group message drafted', body);
    if (askBy === 'text') {
      await notifier.approvers('Text the cleaner about a change?', (p) =>
        `Change for ${prettyDate(c.date)}: should I tell the group text? "${body}" Decide: ${link(`/g/${t}?by=${encodeURIComponent(p.name)}`)}`);
    }
    return db.prepare('SELECT * FROM group_messages WHERE id = ?').get(Number(r.lastInsertRowid));
  }

  // "Test send": the draft goes only to the person reviewing it, so they can see how it reads
  // on a phone. The draft stays pending and nothing reaches the group.
  async function testGroupMessage(msgToken, by, editedBody) {
    const m = db.prepare('SELECT * FROM group_messages WHERE token = ?').get(msgToken);
    if (!m) return { error: 'This link is not valid any more.' };
    const person = config.approvers.find(a => a.name === by);
    if (!person || (!person.phone && !person.email)) return { error: `No phone number on file for ${by || 'that person'}.` };
    const body = (editedBody || m.body).trim();
    if (editedBody && body !== m.body) db.prepare('UPDATE group_messages SET body = ? WHERE id = ?').run(body, m.id);
    const text = `[TEST, only you got this] ${body}`;
    if (person.phone) await notifier.sms(person.phone, text);
    else await notifier.email(person.email, 'Test of a group text', text);
    logEvent(m.cleaning_id, 'Test text', `Sent only to ${person.name}`);
    return { to: person, body, dryRun: config.dryRun };
  }

  // Undo "Don't send": the skipped draft goes back to waiting for a decision. Only the newest
  // message for that cleaning can come back, so an older draft never overrides a later change.
  function undoSkip(msgToken, by) {
    const m = db.prepare('SELECT * FROM group_messages WHERE token = ?').get(msgToken);
    if (!m) return { error: 'This message no longer exists.' };
    if (m.status !== 'skipped') return { message: m, already: true };
    const newer = db.prepare("SELECT 1 FROM group_messages WHERE cleaning_id = ? AND id > ? AND status IN ('pending','sent')").get(m.cleaning_id, m.id);
    if (newer) return { error: 'A newer message for this cleaning has been drafted or sent since, so this one can\'t come back.' };
    db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status='pending'").run(m.cleaning_id);
    db.prepare("UPDATE group_messages SET status='pending', decided_by=NULL, decided_at=NULL WHERE id = ?").run(m.id);
    logEvent(m.cleaning_id, 'Group message restored', `Put back in Waiting on you by ${by}`);
    return { message: db.prepare('SELECT * FROM group_messages WHERE id = ?').get(m.id) };
  }

  // Undo "Not needed": a declined cleaning goes back to waiting for approval.
  function restoreDeclined(id, by) {
    const c = get(id);
    if (!c) return { error: 'Cleaning not found.' };
    if (c.status !== 'declined') return { cleaning: c, already: true };
    const done = update(c.id, { status: 'awaiting_approval', approval_token: token() });
    logEvent(c.id, 'Approval requested', `Restored by ${by} after it was declined`);
    return { cleaning: done };
  }

  // Phone mode: a text was marked sent but never reached the group (e.g. tapped on a computer).
  // Put it back to waiting so it can be shared from a phone.
  function unsendGroupMessage(msgToken, by) {
    const m = db.prepare('SELECT * FROM group_messages WHERE token = ?').get(msgToken);
    if (!m || m.status !== 'sent') return { error: 'That text is not marked sent.' };
    const newer = db.prepare("SELECT 1 FROM group_messages WHERE cleaning_id = ? AND id > ? AND status IN ('pending','sent')").get(m.cleaning_id, m.id);
    if (newer) return { error: 'A newer text for this cleaning has replaced it.' };
    db.prepare("UPDATE group_messages SET status='pending', decided_by=NULL, decided_at=NULL WHERE id = ?").run(m.id);
    if (m.kind !== 'custom') update(m.cleaning_id, { group_notified_at: null, group_known_date: null, cleaner_confirmed_at: null });
    logEvent(m.cleaning_id, 'Group text undone', `Didn't reach the group, marked by ${by}. Waiting to be sent again.`);
    return { message: db.prepare('SELECT * FROM group_messages WHERE id = ?').get(m.id) };
  }

  async function decideGroupMessage(msgToken, send, by, editedBody) {
    const m = db.prepare('SELECT * FROM group_messages WHERE token = ?').get(msgToken);
    if (!m) return { error: 'This link is not valid any more.' };
    if (m.status !== 'pending') return { message: m, already: true };
    const c = get(m.cleaning_id);
    if (send) {
      const body = (editedBody || m.body).trim();
      db.prepare("UPDATE group_messages SET status='sent', body=?, decided_by=?, decided_at=? WHERE id=?").run(body, by, nowIso(), m.id);
      await notifier.group(body);
      const live = ['approved', 'completed', 'paid'].includes(c.status);
      update(c.id, { group_notified_at: nowIso(), group_known_date: live ? c.date : null, ...(m.kind !== 'custom' ? { cleaner_confirmed_at: null } : {}) });
      logEvent(c.id, 'Cleaner texted', body);
    } else {
      db.prepare("UPDATE group_messages SET status='skipped', decided_by=?, decided_at=? WHERE id=?").run(by, nowIso(), m.id);
      logEvent(c.id, 'Group message skipped', `by ${by}`);
    }
    return { message: db.prepare('SELECT * FROM group_messages WHERE id = ?').get(m.id) };
  }

  // Stays arriving in the next 14 days whose turnover (previous checkout to check-in) has no
  // approved cleaning: none at all, or only one still waiting for an OK. Personal stays and
  // a first stay with nothing before it don't count.
  function missingApproved(today, days = 14) {
    const horizon = addDays(today, days);
    const bookings = db.prepare("SELECT * FROM bookings WHERE status='active' ORDER BY check_in").all();
    const out = [];
    for (const b of bookings) {
      if (b.source === 'personal' || b.check_in < today || b.check_in > horizon) continue;
      const prev = db.prepare("SELECT check_out FROM bookings WHERE status='active' AND uid != ? AND check_out <= ? ORDER BY check_out DESC LIMIT 1").get(b.uid, b.check_in);
      if (!prev) continue;
      const inGap = db.prepare("SELECT * FROM cleanings WHERE status NOT IN ('cancelled','declined') AND date >= ? AND date <= ? ORDER BY date").all(prev.check_out, b.check_in);
      if (inGap.some(c => c.status !== 'awaiting_approval')) continue;
      const guest = b.guest_name || (b.source === 'personal' ? 'Personal stay' : 'Next guest');
      out.push({ booking: b, guest, proposed: inGap[0] || null, days: Math.round((Date.parse(b.check_in) - Date.parse(today)) / 864e5) });
    }
    return out;
  }

  // Delete a cleaning added by hand (e.g. a test) as if it never existed: no group text, and
  // it leaves the payment records. Notes and receipts stay but are no longer tied to it.
  // Airbnb and personal-stay cleanings can't be deleted (Airbnb would add them back): use
  // "Not needed" or remove the personal stay instead.
  function remove(id) {
    const c = get(id);
    if (!c) return { error: 'Cleaning not found.' };
    if (c.source !== 'manual') return { error: 'Only cleanings added by hand can be deleted. For an Airbnb one, mark it "Not needed".' };
    tx(db, () => {
      db.prepare('DELETE FROM events WHERE cleaning_id = ?').run(id);
      db.prepare('DELETE FROM group_messages WHERE cleaning_id = ?').run(id);
      for (const t of ['notes', 'todos', 'receipts']) db.prepare(`UPDATE ${t} SET cleaning_id = NULL WHERE cleaning_id = ?`).run(id);
      db.prepare('DELETE FROM cleanings WHERE id = ?').run(id);
    });
    return { deleted: c };
  }

  // ---- Changes made by hand on the dashboard ----------------------------------------

  // The stays on either side of a date: the one that checked out on or before it, and the
  // next one checking in on or after it. A cleaning between them covers that turnover.
  function windowFor(date) {
    const prior = db.prepare("SELECT * FROM bookings WHERE status='active' AND check_out <= ? ORDER BY check_out DESC LIMIT 1").get(date) || null;
    const next = db.prepare("SELECT * FROM bookings WHERE status='active' AND check_in >= ? ORDER BY check_in LIMIT 1").get(date) || null;
    return { prior, next };
  }

  // Any live cleaning already covering the turnover after a stay's checkout.
  function cleaningInWindow(checkOut, nextCheckIn, excludeId = 0) {
    const end = nextCheckIn || addDays(checkOut, 14);
    return db.prepare(`SELECT * FROM cleanings WHERE status NOT IN ('cancelled','declined') AND date >= ? AND date <= ? AND id != ?
      ORDER BY date LIMIT 1`).get(checkOut, end, excludeId) || null;
  }

  // Drop proposals that are no longer needed: a proposed cleaning whose turnover (the prior
  // stay's checkout to the next check-in) already has a confirmed cleaning, whether it was
  // proposed and approved or added by hand. Nothing is texted: the group never heard of it.
  function dropCoveredProposals(by = 'the app') {
    const dropped = [];
    const pending = db.prepare("SELECT * FROM cleanings WHERE status='awaiting_approval' AND group_known_date IS NULL ORDER BY date").all();
    for (const c of pending) {
      const prior = db.prepare("SELECT * FROM bookings WHERE status='active' AND check_out <= ? ORDER BY check_out DESC LIMIT 1").get(c.date);
      if (!prior) continue;
      const next = db.prepare("SELECT check_in FROM bookings WHERE status='active' AND check_in >= ? AND uid != ? ORDER BY check_in LIMIT 1").get(prior.check_out, prior.uid);
      if (next && c.date > next.check_in) continue; // proposal isn't in a turnover window
      const end = next ? next.check_in : addDays(prior.check_out, 14);
      const cover = db.prepare(`SELECT * FROM cleanings WHERE status IN ('approved','completed','paid') AND date >= ? AND date <= ? AND id != ?
        ORDER BY date LIMIT 1`).get(prior.check_out, end, c.id);
      if (!cover) continue;
      update(c.id, { status: 'cancelled', approval_token: null });
      db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status='pending'").run(c.id);
      logEvent(c.id, 'Cancelled', `Not needed: the ${prettyDate(cover.date)} cleaning already covers this turnover (checked by ${by})`);
      dropped.push({ cleaning: c, cover });
    }
    return dropped;
  }

  // alreadyArranged: Mark already agreed the day with the cleaner, so nothing is texted and
  // the group counts as knowing about it (later moves or cancellations still ask first).
  async function addManual(date, note, by, { alreadyArranged = false } = {}) {
    const r = db.prepare(`INSERT INTO cleanings (source, date, note, status, approved_by, approved_at, sequence, created_at, updated_at)
      VALUES ('manual', ?, ?, 'approved', ?, ?, 0, ?, ?)`).run(date, note || null, by, nowIso(), nowIso(), nowIso());
    let c = get(Number(r.lastInsertRowid));
    logEvent(c.id, 'Booked', `Scheduled by hand by ${by}`);
    logEvent(c.id, 'Approved', `by ${by}`);

    // Take over the turnover this day sits in, so the app doesn't propose another cleaning for it.
    // Only when the day falls between that stay's checkout and the next check-in; a
    // mid-stay cleaning doesn't cover any turnover.
    let { prior } = windowFor(date);
    if (prior) {
      const following = db.prepare("SELECT check_in FROM bookings WHERE status='active' AND check_in >= ? AND uid != ? ORDER BY check_in LIMIT 1").get(prior.check_out, prior.uid);
      if (following && following.check_in < date) prior = null;
    }
    let replaced = null, conflict = null;
    if (prior) {
      const existing = db.prepare('SELECT * FROM cleanings WHERE booking_uid = ?').get(prior.uid);
      if (existing && existing.status === 'awaiting_approval') {
        update(existing.id, { status: 'cancelled', approval_token: null, booking_uid: null });
        logEvent(existing.id, 'Cancelled', `Replaced by the ${prettyDate(date)} cleaning ${by} scheduled by hand`);
        replaced = existing;
      } else if (existing && !['cancelled', 'declined'].includes(existing.status)) {
        conflict = existing;
      }
      if (!conflict) {
        if (existing) update(existing.id, { booking_uid: null });
        c = update(c.id, { booking_uid: prior.uid });
      }
    }

    if (alreadyArranged) {
      c = update(c.id, { group_known_date: date, cleaner_confirmed_at: nowIso() });
      logEvent(c.id, 'Cleaner texted', `Arranged directly with ${config.cleaner?.name || 'the cleaner'}, no text sent`);
      logEvent(c.id, 'Cleaner confirmed', 'Already arranged');
      return { cleaning: c, replaced, conflict };
    }
    const msg = await askAboutGroupMessage(c, 'added', requestText(c));
    return { cleaning: c, message: msg, replaced, conflict };
  }

  async function move(id, newDate, by, { fromAirbnb = false, agreed = false } = {}) {
    const c = get(id);
    if (!c || c.date === newDate) {
      // Same day, but the cleaner agreed to it: just record that.
      if (c && agreed && ['approved', 'completed'].includes(c.status)) return confirmByCleaner(id, by);
      return { cleaning: c };
    }
    const old = c.date;
    let moved = update(id, { date: newDate, sequence: c.sequence + 1, cleaner_confirmed_at: null });
    logEvent(id, 'Moved', `${prettyDate(old)} to ${prettyDate(newDate)}${fromAirbnb ? ' (Airbnb dates changed)' : ` by ${by}`}`);
    if (c.status === 'awaiting_approval') {
      if (fromAirbnb) moved = await requestApproval(moved, 'Booking dates changed');
      return { cleaning: moved };
    }
    if (!['approved', 'completed'].includes(c.status)) return { cleaning: moved };
    if (agreed) {
      // The new day was already worked out with the cleaner in the group text: no draft.
      confirmByCleaner(id, by);
      return { cleaning: get(id), agreed: true };
    }
    if (!c.group_known_date) return { cleaning: moved }; // group never heard about it, nothing to correct
    const body = `CLEANING DATE CHANGED: was ${prettyDate(c.group_known_date)}, now ${describe(moved)}`;
    const msg = await askAboutGroupMessage(moved, 'moved', body, { askBy: fromAirbnb ? 'text' : 'dashboard' });
    return { cleaning: moved, message: msg };
  }

  // ---- Airbnb changes that touch a cleaning without moving it -----------------------

  // The next guests' arrival moved. The cleaning before it stays put, but the turnover window
  // changed: log it, warn if the cleaning is now after the arrival, and (if the cleaner had
  // been texted) draft a heads-up for the group. Nothing goes to the group without a tap.
  async function arrivalChanged(id, oldIn, newIn) {
    const c = get(id);
    if (!c || ['cancelled', 'declined', 'paid', 'completed'].includes(c.status)) return { cleaning: c };
    const fits = c.date <= newIn;
    const way = newIn < oldIn ? 'earlier' : 'later';
    logEvent(id, 'Next arrival changed', `Next guests now arrive ${prettyDate(newIn)} (was ${prettyDate(oldIn)})${fits ? '' : ', before this cleaning'}`);
    if (!fits) await notifier.approvers('Cleaning no longer fits', () =>
      `Airbnb change: the next guests now arrive ${prettyDate(newIn)}, before the ${prettyDate(c.date)} cleaning. Pick a new day: ${link(`/cleanings/${id}`)}`);
    if (c.status !== 'approved' || !c.group_known_date) return { cleaning: c, fits, way };
    const sameDay = newIn === c.date;
    const body = `HEADS UP for the ${prettyDate(c.date)} cleaning at ${config.propertyName}: the next guests now arrive `
      + (sameDay ? `${prettyTime(config.checkinTime)} the same day, so please be done by then.` : `${prettyDate(newIn)}, ${way} than before (${prettyDate(oldIn)}).`)
      + (fits ? '' : ' That\'s before this cleaning, so we need to pick a new day.');
    const message = await askAboutGroupMessage(c, 'custom', body, { askBy: fits && way === 'later' ? 'dashboard' : 'text' });
    return { cleaning: get(id), fits, way, message };
  }

  // A stay now runs past a cleaning that was moved off its checkout day by hand: the
  // cleaning would land while guests are there. Warn; the date is Mark's to change.
  async function stayOverlaps(id, checkIn, checkOut) {
    const c = get(id);
    if (!c || ['cancelled', 'declined', 'paid', 'completed'].includes(c.status)) return { cleaning: c };
    logEvent(id, 'Guests there that day', `Airbnb stay now runs ${prettyDate(checkIn)} to ${prettyDate(checkOut)}, over this cleaning`);
    await notifier.approvers('Cleaning during a stay', () =>
      `Airbnb change: guests now stay until ${prettyDate(checkOut)}, so the ${prettyDate(c.date)} cleaning falls during their stay. Pick a new day: ${link(`/cleanings/${id}`)}`);
    return { cleaning: c, fits: false };
  }

  async function cancel(id, by, { fromAirbnb = false } = {}) {
    const c = get(id);
    if (!c || ['cancelled', 'paid', 'completed'].includes(c.status)) return { cleaning: c };
    update(id, { status: 'cancelled', approval_token: null, sequence: c.sequence + 1 });
    logEvent(id, 'Cancelled', fromAirbnb ? 'Booking cancelled on Airbnb' : `by ${by}`);
    if (!c.group_known_date) return { cleaning: get(id) };
    const msg = await askAboutGroupMessage(get(id), 'cancelled',
      `CLEANING CANCELLED: ${prettyDate(c.group_known_date)} at ${config.propertyName} is no longer needed.`,
      { askBy: fromAirbnb ? 'text' : 'dashboard' });
    return { cleaning: get(id), message: msg };
  }

  // The cleaner said yes to the date she was texted (marked by Mark or Danielle).
  function confirmByCleaner(id, by, yes = true) {
    const c = get(id);
    if (!c) return { error: 'Cleaning not found.' };
    if (yes) {
      if (c.group_known_date !== c.date) {
        // Settled in the group text without the app's draft (e.g. typed by hand on the phone).
        // Count her as told about this date, and drop any draft still waiting to go out.
        if (!['approved', 'completed'].includes(c.status)) return { error: 'Approve this cleaning first.' };
        db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status='pending'").run(id);
        update(id, { group_known_date: c.date });
        logEvent(id, 'Cleaner texted', `Arranged in the group text outside the app (marked by ${by})`);
      }
      update(id, { cleaner_confirmed_at: nowIso() });
      logEvent(id, 'Cleaner confirmed', `Marked by ${by}`);
    } else {
      update(id, { cleaner_confirmed_at: null });
      logEvent(id, 'Cleaner confirmation removed', `by ${by}`);
    }
    return { cleaning: get(id) };
  }

  // A text from the cleaner that says yes ("Yes", "Sounds good", "👍") confirms the cleaning
  // that was texted to the group. With several open asks, it needs a date ("yes for the 23rd") or
  // "both"/"all"; otherwise it is left for Mark or Danielle to confirm by hand.
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  function isCleaner(phone, author) {
    const c = config.cleaner;
    if (!c) return false;
    const digits = (x) => String(x || '').replace(/\D/g, '').slice(-10);
    if (phone && c.phone && digits(phone) === digits(c.phone)) return true;
    return !!author && author.trim().toLowerCase() === c.name.trim().toLowerCase();
  }
  // Lots of the group chat isn't about dates at all (wifi, supplies, renters, "Sure. I missed some
  // shampoo..."), so a yes has to be short ("Yes", "Sure!", "Got it, thanks") unless it says so
  // outright ("Both dates are confirmed", "that works for me").
  function saysYes(text) {
    const t = String(text || '').toLowerCase().replace(/[‘’]/g, "'").trim();
    const u = t.replace(/\bcan'?t wait\b/g, '');
    if (/\b(no|nope|not|can'?t|cannot|won'?t|unable|sorry|maybe|unless|wait|\w+n't)\b/.test(u) || t.includes('?')) return false;
    const words = t.split(/\s+/).filter(Boolean).length;
    if (/\b(confirm(?:ed|s)?|works for me|that works|i can do (?:it|that|those|both|them)|i'?ll be there|see you then|i'?m in|count me in|both (?:dates|days) (?:are|work))\b/.test(t)) return true;
    return (words <= 7 && /^(yes|yes!|yep|yeah|yup|ya|y|sure|ok|okay|k|sounds good|will do|i can|can do|works|got it|perfect|great|absolutely|definitely)\b/.test(t))
      || (words <= 3 && /^(👍|✅|👌)/u.test(t));
  }
  function mentionedDates(text, dates) {
    const t = ordinalWords(String(text || '').replace(/[\u2018\u2019\u02BC]/g, "'")).toLowerCase();
    return dates.filter(d => {
      const [, m, day] = d.split('-').map(Number);
      const mon = MONTHS[m - 1];
      return new RegExp(`\\b${m}/${day}\\b`).test(t)
        || new RegExp(`\\b${mon}[a-z]*\\.?\\s*${day}(st|nd|rd|th)?\\b`).test(t)
        || new RegExp(`\\b(the\\s+)?${day}(st|nd|rd|th)\\b`).test(t);
    });
  }
  // Every date a text could mean, in the order written, read around `near` (the cleaning's
  // date): "Dec 5", "12/5", "the 5th", "Saturday", "the day after".
  const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  function datesIn(text, near) {
    const t = ordinalWords(text).toLowerCase();
    const found = [];
    const nearest = (cands) => cands.filter(isDate).sort((a, b) => Math.abs(dayDiff(a, near)) - Math.abs(dayDiff(b, near)))[0];
    const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const ny = Number(near.slice(0, 4)), nm = Number(near.slice(5, 7));
    const withYear = (m, d) => nearest([ny - 1, ny, ny + 1].map(y => ymd(y, m, d)));
    const add = (i, d) => { if (d && isDate(d) && new Date(d + 'T12:00:00Z').getUTCDate() === Number(d.slice(8))) found.push([i, d]); };
    const spans = [];
    for (const x of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s*(\d{1,2})(?:st|nd|rd|th)?\b/g)) { spans.push([x.index, x.index + x[0].length]); add(x.index, withYear(MONTHS.indexOf(x[1].slice(0, 3)) + 1, +x[2])); }
    const inSpan = (i) => spans.some(([a, b]) => i >= a && i < b);
    for (const x of t.matchAll(/\b(\d{1,2})\/(\d{1,2})\b/g)) add(x.index, withYear(+x[1], +x[2]));
    for (const x of t.matchAll(/\b(\d{1,2})(st|nd|rd|th)\b/g)) if (!inSpan(x.index)) add(x.index, nearest([-1, 0, 1].map(k => { const m = ((nm - 1 + k + 12) % 12) + 1; return ymd(ny + Math.floor((nm - 1 + k) / 12), m, +x[1]); })));
    for (const x of t.matchAll(/\b(sun|mon|tue|wed|thu|fri|sat)(?:day|s|sday|nesday|r|rs|rsday|urday)?\b/g)) {
      const want = WEEKDAYS.indexOf(x[1]);
      add(x.index, nearest([-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6].map(k => addDays(near, k)).filter(d => new Date(d + 'T12:00:00Z').getUTCDay() === want)));
    }
    for (const x of t.matchAll(/\b(day after|next day|day before)\b/g)) add(x.index, addDays(near, x[1] === 'day before' ? -1 : 1));
    return [...new Set(found.sort((a, b) => a[0] - b[0]).map(f => f[1]))];
  }
  const dayDiff = (a, b) => Math.round((new Date(a + 'T12:00:00Z') - new Date(b + 'T12:00:00Z')) / 864e5);

  // "Can't do the 4th, how about the 5th?" The cleaner can't make a date and offers another.
  // If her day still falls between the checkout before it and the next check-in, the cleaning
  // moves there and counts as confirmed (she picked it, in front of everyone). Otherwise it
  // stays put and Mark and Danielle are told why. Nothing is texted to the group either way.
  const hooks = { suggested: () => {} };
  function offersOtherDay(text) {
    const t = String(text || '').toLowerCase();
    return /\b(no|nope|can'?t|cannot|won'?t|unable|not available|busy|booked|instead|how about|what about|what if|could (?:do|come|clean)|can (?:do|come|clean)|can i (?:do|come)|works? better|better for me|would work|works for me|rather|prefer|switch|move it|let'?s|lets|go with|i'?ll (?:do|come)|ok(?:ay)?,? the)\b/.test(t)
      && !/\b(done|finished|all set|paid)\b/.test(t)
      && !/\b(can'?t wait|no problem|no prob|no worries|no rush)\b/.test(t);
  }
  function cleanerSuggestion(body, { yes = false, onlyWaiting = false } = {}) {
    const today = todayIn(config.timezone);
    const open = db.prepare(`SELECT * FROM cleanings WHERE status = 'approved' AND date >= ? AND group_known_date IS NOT NULL ORDER BY date`).all(today);
    if (!open.length) return null;
    const named = mentionedDates(body, open.map(c => c.date));
    const fits = (c, d) => {
      const { prior, next } = windowFor(c.date);
      const from = [today, prior?.check_out].filter(Boolean).sort().pop();
      const to = next ? next.check_in : addDays(c.date, 14);
      return { ok: d !== c.date && d >= from && d <= to, prior, next, from, to };
    };
    let target = null, offered = [];
    // Which cleaning she means: the one whose date she names (the soonest, if "the 4th" could
    // be more than one month), else the only one, else the only one still waiting on her answer.
    const waiting = open.filter(c => c.group_known_date === c.date && !c.cleaner_confirmed_at);
    if (named.length) target = open.find(c => c.date === [...named].sort()[0]);
    else if (open.length === 1) target = open[0];
    else if (waiting.length === 1) target = waiting[0];
    if (onlyWaiting && (!target || !waiting.includes(target)) && !(named.length === 0 && waiting.length === 1 && (target = waiting[0]))) return null;
    if (onlyWaiting && /\b(done|finished|all set|paid)\b/i.test(body)) return null;
    if (target) offered = datesIn(body, target.date).filter(d => d !== target.date && !(named.length > 1 && named.includes(d)));
    else {
      // Several open cleanings and none named: the one whose turnover her day falls in.
      const hits = open.map(c => ({ c, ds: datesIn(body, c.date).filter(d => !open.some(o => o.date === d) && fits(c, d).ok) })).filter(x => x.ds.length);
      if (hits.length !== 1) return null;
      target = hits[0].c; offered = hits[0].ds;
    }
    if (!offered.length) return null;
    const pick = offered.find(d => fits(target, d).ok);
    const quote = `"${String(body).trim().slice(0, 80)}"`;
    if (!pick) {
      if (yes) return null;
      const d = offered[0], f = fits(target, d);
      const why = d < f.from ? (d < today ? 'that day has passed' : `the guests before don't check out until ${prettyDate(f.from)}`)
        : f.next ? `the next guests arrive ${prettyDate(f.next.check_in)} at ${prettyTime(config.checkinTime)}` : 'that is more than two weeks later';
      logEvent(target.id, 'Cleaner suggested another day', `${config.cleaner.name} suggested ${prettyDate(d)}, but ${why}. Not moved. She said ${quote}`);
      const r = { cleaning: target, from: target.date, to: d, moved: false, why };
      hooks.suggested(r);
      return r;
    }
    const old = target.date;
    update(target.id, { date: pick, sequence: target.sequence + 1, group_known_date: pick, cleaner_confirmed_at: nowIso() });
    db.prepare("UPDATE group_messages SET status='superseded' WHERE cleaning_id = ? AND status = 'pending'").run(target.id);
    logEvent(target.id, 'Moved', `${prettyDate(old)} to ${prettyDate(pick)}, suggested by ${config.cleaner.name}: ${quote}`);
    logEvent(target.id, 'Cleaner confirmed', `${config.cleaner.name} picked ${prettyDate(pick)}`);
    const r = { cleaning: get(target.id), from: old, to: pick, moved: true };
    hooks.suggested(r);
    return r;
  }

  // Phones type curly apostrophes ("can’t"); read them as straight ones so "can’t" isn't "I can".
  const plain = (s) => String(s ?? '').replace(/[\u2018\u2019\u02BC\u2032`´]/g, "'");
  function cleanerReply({ body, phone = null, author = null }) {
    body = plain(body);
    // "Can't do the 4th, how about the 3rd?" or "Yes, the 3rd" (a yes to a different day than
    // she was asked about): try moving the cleaning to her day. A plain yes, or a yes naming the
    // cleaning's own date, finds no other day and falls through to confirming.
    // With no clear wording, a text that just names another day ("the 3rd?") still counts when a
    // cleaning is waiting on her answer and the day fits; it's only a quiet move, never a warning.
    if (isCleaner(phone, author) && (saysYes(body) ? !/\b(both|all|each)\b/i.test(body) : true)) {
      const yes = saysYes(body), cue = !yes && offersOtherDay(body);
      const short = String(body).trim().split(/\s+/).length <= 4;
      const s = (yes || cue || short) ? cleanerSuggestion(body, { yes: yes || !cue, onlyWaiting: !yes && !cue }) : null;
      if (s) return { confirmed: [], suggestion: s };
    }
    if (!isCleaner(phone, author) || !saysYes(body)) return { confirmed: [] };
    const today = todayIn(config.timezone);
    const open = db.prepare(`SELECT * FROM cleanings WHERE status NOT IN ('awaiting_approval','declined','cancelled','completed','paid')
      AND date >= ? AND group_known_date = date AND cleaner_confirmed_at IS NULL ORDER BY date`).all(today);
    let pick = [];
    if (open.length === 1) pick = open;
    else if (open.length > 1) {
      const named = mentionedDates(body, open.map(c => c.date));
      if (named.length) pick = open.filter(c => named.includes(c.date));
      else if (/\b(both|all( of them)?|each)\b/i.test(body)) pick = open;
      else {
        // A plain "Confirmed" answers the ask texted to the group most recently, the way she
        // replies to each request in turn. Asks texted together (within a minute) stay ambiguous.
        const sentAt = (c) => db.prepare("SELECT MAX(decided_at) t FROM group_messages WHERE cleaning_id = ? AND status = 'sent'").get(c.id)?.t || '';
        const sent = open.map(c => ({ c, t: Date.parse(sentAt(c)) })).filter(x => x.t).sort((a, b) => b.t - a.t);
        if (sent.length && (sent.length === 1 || sent[0].t - sent[1].t >= 60e3)) pick = [sent[0].c];
      }
    }
    for (const c of pick) {
      update(c.id, { cleaner_confirmed_at: nowIso() });
      logEvent(c.id, 'Cleaner confirmed', `${config.cleaner.name} replied "${String(body).trim().slice(0, 80)}"`);
    }
    return { confirmed: pick.map(c => get(c.id)), open: open.length };
  }

  async function customGroupMessage(id, body, by) {
    return askAboutGroupMessage(get(id), 'custom', body);
  }

  // ---- Personal stays ---------------------------------------------------------------------
  // Airbnb only shows these as blocked dates, so they're entered here. Each one gets a cleaning
  // proposed for the departure day (unless one is already scheduled before the next arrival).

  function overlaps(checkIn, checkOut, exceptUid = '') {
    return db.prepare("SELECT * FROM bookings WHERE status='active' AND uid != ? AND check_in < ? AND check_out > ?").all(exceptUid, checkOut, checkIn);
  }

  async function proposeCleaningAfter(b, by) {
    const nextIn = db.prepare("SELECT check_in FROM bookings WHERE status='active' AND check_in >= ? AND uid != ? ORDER BY check_in LIMIT 1").get(b.check_out, b.uid)?.check_in;
    const covering = cleaningInWindow(b.check_out, nextIn);
    if (covering) {
      if (!covering.booking_uid) update(covering.id, { booking_uid: b.uid });
      return { covering };
    }
    const r = db.prepare(`INSERT INTO cleanings (booking_uid, source, date, status, sequence, created_at, updated_at)
      VALUES (?, 'personal', ?, 'awaiting_approval', 0, ?, ?)`).run(b.uid, b.check_out, nowIso(), nowIso());
    const c = get(Number(r.lastInsertRowid));
    logEvent(c.id, 'Booked', `After ${b.guest_name || 'a personal stay'}, ${prettyDate(b.check_in)} to ${prettyDate(b.check_out)} (added by ${by})`);
    // Whoever added the stay is at the dashboard, so it goes on the "Waiting on you" list instead of a text.
    return { cleaning: await requestApproval(c, 'Personal stay', { text: false }) };
  }

  async function addPersonalStay({ checkIn, checkOut, name, by }) {
    if (!(checkOut > checkIn)) return { error: 'The departure date has to be after the arrival date.' };
    const uid = `personal-${crypto.randomBytes(6).toString('hex')}`;
    const clash = overlaps(checkIn, checkOut);
    db.prepare(`INSERT INTO bookings (uid, check_in, check_out, summary, description, status, first_seen, last_seen, guest_name, source)
      VALUES (?,?,?,?,?, 'active', ?, ?, ?, 'personal')`).run(uid, checkIn, checkOut, 'Personal stay', `Personal stay added by ${by}`, nowIso(), nowIso(), (name || '').trim().slice(0, 60) || 'Personal stay');
    const b = db.prepare('SELECT * FROM bookings WHERE uid = ?').get(uid);
    return { booking: b, clash, ...(await proposeCleaningAfter(b, by)) };
  }

  async function updatePersonalStay(uid, { checkIn, checkOut, name, by }) {
    const b = db.prepare("SELECT * FROM bookings WHERE uid = ? AND source = 'personal'").get(uid);
    if (!b) return { error: 'Stay not found.' };
    if (!(checkOut > checkIn)) return { error: 'The departure date has to be after the arrival date.' };
    db.prepare('UPDATE bookings SET check_in = ?, check_out = ?, guest_name = ?, last_seen = ? WHERE uid = ?')
      .run(checkIn, checkOut, (name || '').trim().slice(0, 60) || b.guest_name, nowIso(), uid);
    const c = db.prepare('SELECT * FROM cleanings WHERE booking_uid = ?').get(uid);
    let moved = null;
    // Follow the new departure date unless the cleaning was moved to some other day by hand.
    if (c && c.date === b.check_out && checkOut !== b.check_out) moved = await move(c.id, checkOut, by);
    else if (!c) await proposeCleaningAfter(db.prepare('SELECT * FROM bookings WHERE uid = ?').get(uid), by);
    return { booking: db.prepare('SELECT * FROM bookings WHERE uid = ?').get(uid), clash: overlaps(checkIn, checkOut, uid), message: moved?.message };
  }

  async function removePersonalStay(uid, by) {
    const b = db.prepare("SELECT * FROM bookings WHERE uid = ? AND source = 'personal'").get(uid);
    if (!b) return { error: 'Stay not found.' };
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE uid = ?").run(uid);
    const c = db.prepare('SELECT * FROM cleanings WHERE booking_uid = ?').get(uid);
    const r = c && c.source === 'personal' ? await cancel(c.id, by) : {};
    return { message: r.message };
  }

  // ---- Payment tracking ---------------------------------------------------------------

  // The day after an approved cleaning it counts as cleaned. With a fixed CLEANING_FEE the fee
  // is owed straight away; with CLEANING_FEE=0 (the default for Jenn, who bills per stay) it
  // waits until her payment request is entered on the dashboard.
  async function autoComplete(now = new Date()) {
    const today = todayIn(config.timezone, now);
    const due = db.prepare("SELECT * FROM cleanings WHERE status='approved' AND date < ?").all(today);
    const fixed = config.cleaningFeeCents > 0;
    for (const c of due) {
      update(c.id, { status: 'completed', amount_cents: c.amount_cents ?? (fixed ? config.cleaningFeeCents : null) });
      logEvent(c.id, 'Cleaned');
      if (fixed) logEvent(c.id, 'Payment requested', `$${(config.cleaningFeeCents / 100).toFixed(2)} (standard fee)`);
    }
    if (due.length && fixed) {
      const owed = db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS s, COUNT(*) AS n FROM cleanings WHERE status='completed' AND amount_cents IS NOT NULL").get();
      const name = config.cleaner?.name || 'the cleaner';
      await notifier.approvers('Cleaner payment due', () =>
        `${due.length} cleaning(s) done. You now owe ${name} $${(owed.s / 100).toFixed(2)} for ${owed.n} cleaning(s). Mark paid: ${link('/payments')}`);
    }
    return due.length;
  }

  // Jenn sends her request after cleaning; this records the amount she asked for.
  function recordPaymentRequest(id, dollars, by) {
    const c = get(id);
    const cents = Math.round(Number(dollars) * 100);
    if (!c || !['completed', 'approved'].includes(c.status) || !(cents > 0)) return null;
    update(id, { amount_cents: cents, status: 'completed' });
    logEvent(id, 'Payment requested', `$${(cents / 100).toFixed(2)}, entered by ${by}`);
    return get(id);
  }

  // paidOn (YYYY-MM-DD) is the day the money went out, for the year-end records.
  function markPaid(ids, method, by, paidOn = null, paidBy = null) {
    const at = paidOn && /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? `${paidOn}T12:00:00.000Z` : nowIso();
    return tx(db, () => {
      for (const id of ids) {
        const c = get(id);
        if (!c || c.status !== 'completed' || c.amount_cents == null) continue;
        update(id, { status: 'paid', paid_at: at, paid_method: method || null, paid_by: paidBy || null });
        logEvent(id, 'Paid', `$${(c.amount_cents / 100).toFixed(2)}${paidBy ? ` paid by ${paidBy}` : ''}${method ? ` by ${method}` : ''} on ${at.slice(0, 10)}, marked by ${by}`);
      }
    });
  }

  function unmarkPaid(id, by) {
    const c = get(id);
    if (!c || c.status !== 'paid') return null;
    update(id, { status: 'completed', paid_at: null, paid_method: null, paid_by: null });
    logEvent(id, 'Payment undone', `by ${by}`);
    return get(id);
  }

  // Tapping "Cleaned" on a cleaning. Undo only while nothing has been paid.
  function markCleaned(id, by, yes = true) {
    const c = get(id);
    if (!c) return null;
    if (yes && c.status === 'approved') {
      update(id, { status: 'completed' });
      logEvent(id, 'Cleaned', `Marked by ${by}`);
    } else if (!yes && c.status === 'completed') {
      update(id, { status: 'approved', amount_cents: null });
      logEvent(id, 'Cleaned undone', `by ${by}`);
    }
    return get(id);
  }

  // ---- Read models --------------------------------------------------------------------

  function stageOf(c) {
    const ev = db.prepare('SELECT stage FROM events WHERE cleaning_id = ?').all(c.id).map(e => e.stage);
    return STAGES.map(s => ({ name: s, done: s === 'Booked' ? true
      : s === 'Cleaner confirmed' ? !!c.cleaner_confirmed_at || ['completed', 'paid'].includes(c.status)
      : s === 'Cleaned' ? ['completed', 'paid'].includes(c.status)
      : s === 'Payment requested' ? c.amount_cents != null && ['completed', 'paid'].includes(c.status)
      : s === 'Paid' ? c.status === 'paid'
      : ev.includes(s) || (s === 'Approval requested' && c.source === 'manual') }));
  }

  function list({ from } = {}) {
    const start = from || addDays(todayIn(config.timezone), -60);
    return db.prepare('SELECT * FROM cleanings WHERE date >= ? ORDER BY date, id').all(start);
  }

  return {
    get, list, stageOf, describe, windowFor, cleaningInWindow, addPersonalStay, updatePersonalStay, removePersonalStay, requestApproval, approve, approveProposal, dropCoveredProposals, decline, decideGroupMessage, unsendGroupMessage, remove, testGroupMessage, undoSkip, restoreDeclined, addManual, move, cancel, arrivalChanged, stayOverlaps, missingApproved,
    customGroupMessage, confirmByCleaner, cleanerReply, saysYes, mentionedDates, datesIn, hooks, autoComplete, recordPaymentRequest, markPaid, unmarkPaid, markCleaned, logEvent, update,
  };
}
