import { describe, expect, it } from 'vitest';
import * as A from './actions.ts';
import * as finance from './finance.ts';
import { breakdown, cycleInfo, ledgerCsv, potBalance, rawBalances, standings, suggestPayments } from './finance.ts';
import { POT, type State } from './types.ts';
import { groupStats, memberStats, rank } from './stats.ts';
import { dayCount, daysOf, parseEuro, recordIds, replayIds, splitCents } from './util.ts';

const NOW = new Date('2026-10-27T18:00:00');
const ctxOf = (actor: string, now = NOW): A.Ctx => ({ actor, now });

function setup(n = 5) {
  let s = A.createGroup('Test', { name: 'Admin', email: 'a@x.de' }, NOW);
  const admin = s.members[0].id;
  for (let i = 1; i < n; i++) {
    const r = A.inviteMember(s, ctxOf(admin), `m${i}@x.de`);
    s = A.acceptInvite(r.state, NOW, r.token, { name: `M${i}`, email: `m${i}@x.de`, password: 'geheim123' }).state;
  }
  s = A.updateSeries(s, ctxOf(admin), { startDate: '2026-08-31', intervalWeeks: 2, time: '19:00', location: 'Wirtshaus', title: 'Stammtisch' });
  s = A.startCashPool(s, ctxOf(admin));
  const ids = s.members.map((m) => m.id);
  return { s, admin, ids };
}
const series = (s: State) => s.events.filter((e) => e.originalSeriesDate).sort((a, b) => a.date.localeCompare(b.date));
const sumStandings = (s: State) => [...standings(s).values()].reduce((a, b) => a + b, 0);

describe('Geld-Hilfen', () => {
  it('teilt centgenau mit deterministischem Rest', () => {
    const m = splitCents(5000, ['a', 'b', 'c']);
    expect([...m.values()].reduce((a, b) => a + b)).toBe(5000);
    expect([...m.values()].sort()).toEqual([1666, 1667, 1667]);
    expect(splitCents(5000, ['a', 'b', 'c'], 7)).toEqual(splitCents(5000, ['a', 'b', 'c'], 7));
  });
  it('parst deutsche Eingaben', () => {
    expect(parseEuro('12,50')).toBe(1250);
    expect(parseEuro('1.234,5')).toBe(123450);
    expect(parseEuro('40')).toBe(4000);
    expect(parseEuro('7.5')).toBe(750);
    expect(parseEuro('abc')).toBeNull();
    expect(parseEuro('1,234')).toBeNull();
  });
});

describe('Kalender (Abnahme 1)', () => {
  it('erzeugt jeden zweiten Montag', () => {
    const { s } = setup();
    const d = series(s).map((e) => e.date);
    expect(d.slice(0, 4)).toEqual(['2026-08-31', '2026-09-14', '2026-09-28', '2026-10-12']);
    expect(d.every((x) => new Date(x + 'T12:00:00Z').getUTCDay() === 1)).toBe(true);
  });
  it('Verschiebung/Absage eines Termins ändert die Serie nicht', () => {
    const { s, admin } = setup();
    const [, second, third, fourth] = series(s);
    let t = A.updateEvent(s, ctxOf(admin), second.id, { date: '2026-09-16' });
    t = A.cancelEvent(t, ctxOf(admin), third.id, 'Urlaub');
    t = A.ensureSeries(t, NOW);
    const ev = series(t);
    expect(ev.find((e) => e.id === second.id)!.date).toBe('2026-09-16');
    expect(ev.find((e) => e.id === third.id)!.status).toBe('cancelled');
    expect(ev.find((e) => e.id === fourth.id)!.date).toBe('2026-10-12');
    expect(ev.filter((e) => e.originalSeriesDate === '2026-09-14')).toHaveLength(1);
    // Regeländerung lässt verschobene Termine in Ruhe
    t = A.updateSeries(t, ctxOf(admin), { ...t.series!, time: '19:30' });
    expect(series(t).find((e) => e.id === second.id)!.date).toBe('2026-09-16');
  });
});

describe('Topfausschüttung (Abnahme 2)', () => {
  for (const [n, expected] of [[2, [2500, 2500]], [3, [1666, 1667, 1667]], [4, [1250, 1250, 1250, 1250]], [5, [1000, 1000, 1000, 1000, 1000]]] as const) {
    it(`${n} Anwesende → 50 € centgenau`, () => {
      const { s, admin, ids } = setup();
      const ev = series(s)[0];
      const t = A.closeEvent(s, ctxOf(admin), ev.id, ids.slice(0, n));
      const payout = t.ledger.find((e) => e.kind === 'payout')!;
      const shares = payout.legs.filter((l) => l.account !== POT).map((l) => l.amount).sort();
      expect(shares).toEqual([...expected].sort());
      expect(potBalance(t.ledger)).toBe(5000);
    });
  }
  it('0/1 Anwesende und Absage → keine Ausschüttung, Zähler bleibt', () => {
    const { s, admin, ids } = setup();
    const [a, b, c] = series(s);
    let t = A.closeEvent(s, ctxOf(admin), a.id, []);
    t = A.closeEvent(t, ctxOf(admin), b.id, [ids[0]]);
    t = A.cancelEvent(t, ctxOf(admin), c.id, 'Krank');
    expect(t.ledger.filter((e) => e.kind === 'payout')).toHaveLength(0);
    expect(cycleInfo(t).settledInCycle).toBe(0);
    expect(potBalance(t.ledger)).toBe(10000);
  });
  it('doppelte Abrechnung wird verhindert', () => {
    const { s, admin, ids } = setup();
    const ev = series(s)[0];
    const t = A.closeEvent(s, ctxOf(admin), ev.id, ids);
    expect(() => A.closeEvent(t, ctxOf(admin), ev.id, ids)).toThrow(/bereits/);
  });
});

describe('Auslagen (Abnahme 3)', () => {
  it('Beispiel: A zahlt 40 €, A+B anwesend → 20 € Forderung + je 25 € Topf', () => {
    const { s, admin, ids } = setup();
    const [A_, B] = ids;
    const ev = series(s)[0];
    let t = A.addExpense(s, ctxOf(B), { eventId: ev.id, payerId: A_, amount: 4000, description: 'Getränke' });
    t = A.closeEvent(t, ctxOf(admin), ev.id, [A_, B]);
    const exp = t.ledger.find((e) => e.kind === 'expense')!;
    expect(exp.legs.find((l) => l.account === A_)!.amount).toBe(2000); // 40 − 20
    expect(exp.legs.find((l) => l.account === B)!.amount).toBe(-2000);
    expect(exp.legs.filter((l) => ![A_, B].includes(l.account))).toHaveLength(0); // nur Anwesende
    expect(breakdown(t, A_).byCategory.expense).toBe(2000);
    expect(breakdown(t, B).byCategory.expense).toBe(-2000);
    expect(breakdown(t, A_).byCategory.pot).toBe(2500);
    expect(breakdown(t, B).byCategory.pot).toBe(2500);
  });
  it('nachträgliche Auslage (Admin) wird sofort auf Anwesende gebucht, Storno per Gegenbuchung', () => {
    const { s, admin, ids } = setup();
    const ev = series(s)[0];
    let t = A.closeEvent(s, ctxOf(admin), ev.id, ids.slice(0, 3));
    const rawBefore = rawBalances(t).get(ids[2]);
    t = A.addExpense(t, ctxOf(admin), { eventId: ev.id, payerId: ids[2], amount: 3000, description: 'Brezn' });
    const x = t.expenses[0];
    expect(A.expenseBooking(t, x.id)).toBeTruthy();
    const before = t.ledger.length;
    t = A.voidExpense(t, ctxOf(admin), x.id);
    expect(t.ledger.length).toBe(before + 1);
    expect(t.ledger.at(-1)!.kind).toBe('reversal');
    expect(rawBalances(t).get(ids[2])).toBe(rawBefore); // Auslage vollständig neutralisiert
  });
});

describe('Zyklus (Abnahme 4)', () => {
  it('nach zwei abgerechneten Treffen genau einmal +100 €, auch mit Absage dazwischen und mehreren Treffen im Monat', () => {
    const { s, admin, ids } = setup();
    const [a, b, c, d] = series(s);
    let t = A.closeEvent(s, ctxOf(admin), a.id, ids);
    expect(potBalance(t.ledger)).toBe(5000);
    t = A.cancelEvent(t, ctxOf(admin), b.id, 'Feiertag');
    t = A.closeEvent(t, ctxOf(admin), c.id, ids.slice(0, 2));
    expect(potBalance(t.ledger)).toBe(10000);
    expect(t.ledger.filter((e) => e.kind === 'refill')).toHaveLength(2);
    expect(cycleInfo(t)).toMatchObject({ cycleNo: 2, settledInCycle: 0 });
    // Zusätzlicher Stammtisch im selben Monat
    const extra = A.createEvent(t, ctxOf(admin), { type: 'stammtisch', title: 'Sonder-Stammtisch', date: '2026-10-05', time: '19:00', location: 'X', description: '' });
    t = A.closeEvent(extra.state, ctxOf(admin), extra.id, ids);
    t = A.closeEvent(t, ctxOf(admin), d.id, ids);
    expect(t.ledger.filter((e) => e.kind === 'refill')).toHaveLength(3);
    expect(potBalance(t.ledger)).toBe(10000);
    expect(sumStandings(t)).toBe(0);
  });
  it('Wieder-Öffnen nimmt Ausschüttung und ausgelöste Auffüllung zurück; erneutes Abschließen ist reproduzierbar', () => {
    const { s, admin, ids } = setup();
    const [a, b] = series(s);
    let t = A.closeEvent(s, ctxOf(admin), a.id, ids);
    t = A.closeEvent(t, ctxOf(admin), b.id, ids.slice(0, 3));
    const st1 = standings(t);
    expect(() => A.reopenEvent(t, ctxOf(admin), a.id)).toThrow(/zuletzt/);
    t = A.reopenEvent(t, ctxOf(admin), b.id);
    expect(potBalance(t.ledger)).toBe(5000);
    expect(cycleInfo(t)).toMatchObject({ cycleNo: 1, settledInCycle: 1 });
    t = A.closeEvent(t, ctxOf(admin), b.id, ids.slice(0, 3));
    expect(standings(t)).toEqual(st1);
  });
});

describe('Sonderbuchungen (Abnahme 5)', () => {
  it('Zuführung/Ausschüttung konsistent, Zähler unverändert, Reserve geschützt', () => {
    const { s, admin, ids } = setup();
    let t = A.specialIn(s, ctxOf(admin), { amount: 3000, mode: 'selected', memberIds: [ids[1], ids[2]], reason: 'Geburtstag', date: '2026-10-01' });
    expect(potBalance(t.ledger)).toBe(13000);
    expect(cycleInfo(t).settledInCycle).toBe(0);
    expect(() => A.specialOut(t, ctxOf(admin), { amount: 3100, recipientIds: ids, reason: 'x', date: '2026-10-02' })).toThrow(/Frei verfügbar/);
    t = A.specialOut(t, ctxOf(admin), { amount: 3000, recipientIds: [ids[0], ids[3], ids[4]], reason: 'Taxi', date: '2026-10-02' });
    expect(potBalance(t.ledger)).toBe(10000);
    expect(sumStandings(t)).toBe(0);
    expect(() => A.specialIn(t, ctxOf(ids[1]), { amount: 100, mode: 'all', memberIds: [], reason: 'x', date: '2026-10-01' })).toThrow(/Admin/);
    // externe Spende
    t = A.specialIn(t, ctxOf(admin), { amount: 5000, mode: 'external', memberIds: [], holderId: ids[0], reason: 'Wirt spendiert', date: '2026-10-03' });
    expect(rawBalances(t).get(ids[0])).toBe(-2000 + 1000 - 5000);
    expect(sumStandings(t)).toBe(0);
  });
});

describe('Splitwise & Ausgleich (Abnahme 6)', () => {
  it('Anfangsbestand einmalig, Ausgleichszahlung reduziert Forderung', () => {
    const { s, admin, ids } = setup();
    const [a, b, c] = ids;
    let t = A.importOpening(s, ctxOf(admin), [{ debtorId: b, creditorId: a, amount: 2350 }, { debtorId: c, creditorId: a, amount: 1000 }], '2026-08-30');
    expect(() => A.importOpening(t, ctxOf(admin), [{ debtorId: b, creditorId: a, amount: 100 }], '2026-08-30')).toThrow(/existiert bereits/);
    expect(breakdown(t, a).byCategory.opening).toBe(3350);
    t = A.addSettlement(t, ctxOf(b), { fromId: b, toId: a, amount: 2350, date: '2026-09-01', note: 'PayPal' });
    expect(breakdown(t, b).byCategory.opening + breakdown(t, b).byCategory.settlement).toBe(0);
    expect(breakdown(t, a).byCategory.opening + breakdown(t, a).byCategory.settlement).toBe(1000);
  });
  it('Zahlungsvorschläge gleichen alle Stände aus', () => {
    const { s, admin, ids } = setup();
    const [a, b] = series(s);
    let t = A.addExpense(s, ctxOf(ids[0]), { eventId: a.id, payerId: ids[0], amount: 11200, description: 'Rechnung' });
    t = A.closeEvent(t, ctxOf(admin), a.id, ids.slice(0, 4));
    t = A.addExpense(t, ctxOf(ids[1]), { eventId: b.id, payerId: ids[1], amount: 6150, description: 'Rechnung' });
    t = A.closeEvent(t, ctxOf(admin), b.id, ids.slice(1, 4));
    const st = standings(t);
    expect(sumStandings(t)).toBe(0);
    const pay = suggestPayments(st);
    const after = new Map(st);
    for (const p of pay) { after.set(p.from, after.get(p.from)! + p.amount); after.set(p.to, after.get(p.to)! - p.amount); }
    expect([...after.values()].every((v) => v === 0)).toBe(true);
    expect(pay.length).toBeLessThanOrEqual(ids.length - 1);
    expect(ledgerCsv(t).split('\n')[0]).toContain('Betrag');
  });
});

describe('Berechtigungen (Abnahme 7, fachliche Ebene)', () => {
  it('Mitglieder können nicht abrechnen, keine fremden Zusagen, keine Fremden-Aktionen', () => {
    const { s, ids } = setup();
    const ev = series(s)[0];
    expect(() => A.closeEvent(s, ctxOf(ids[1]), ev.id, ids)).toThrow(/Admin/);
    expect(() => A.setRsvp(s, ctxOf(ids[1]), ev.id, ids[2], 'yes')).toThrow(/eigene/);
    expect(() => A.addExpense(s, ctxOf('fremd'), { eventId: ev.id, payerId: ids[0], amount: 100, description: 'x' })).toThrow(/aktive Mitglieder/);
    expect(() => A.reverseEntry(s, ctxOf(ids[1]), s.ledger[0].id, '')).toThrow(/Admin/);
  });
  it('Einladungen laufen ab und sind nur einmal nutzbar', () => {
    const { s, admin } = setup();
    const r = A.inviteMember(s, ctxOf(admin), 'neu@x.de');
    const later = new Date(NOW.getTime() + 8 * 86400000);
    expect(() => A.acceptInvite(r.state, later, r.token, { name: 'Neu', email: '', password: '12345678' })).toThrow(/abgelaufen/);
    const ok = A.acceptInvite(r.state, NOW, r.token, { name: 'Neu', email: '', password: '12345678' });
    expect(() => A.acceptInvite(ok.state, NOW, r.token, { name: 'Neu2', email: '', password: '12345678' })).toThrow(/schon verwendet/);
  });
});

describe('Änderungswünsche Runde 2', () => {
  it('nach der Abrechnung dürfen nur Admins Auslagen nachtragen oder stornieren', () => {
    const { s, admin, ids } = setup();
    const ev = series(s)[0];
    let t = A.addExpense(s, ctxOf(ids[1]), { eventId: ev.id, payerId: ids[1], amount: 5000, description: 'Rechnung' });
    t = A.closeEvent(t, ctxOf(admin), ev.id, ids);
    expect(() => A.addExpense(t, ctxOf(ids[1]), { eventId: ev.id, payerId: ids[1], amount: 100, description: 'x' })).toThrow(/nur der Admin/);
    expect(() => A.voidExpense(t, ctxOf(ids[1]), t.expenses[0].id)).toThrow(/nur der Admin/);
    t = A.addExpense(t, ctxOf(admin), { eventId: ev.id, payerId: ids[2], amount: 1000, description: 'Nachtrag' });
    expect(t.expenses).toHaveLength(2);
  });
  it('Serie hat keinen festen Ort; Ort je Termin setzt jedes Mitglied, ohne den Termin aus der Serie zu lösen', () => {
    const { s, ids } = setup();
    const ev = series(s).at(-1)!;
    expect(ev.location).toBe('');
    const t = A.setEventLocation(s, ctxOf(ids[3]), ev.id, 'Gasthof Post');
    const e2 = t.events.find((e) => e.id === ev.id)!;
    expect(e2.location).toBe('Gasthof Post');
    expect(e2.detached).toBeFalsy();
    expect(A.recentLocations(t)).toEqual(['Gasthof Post']);
  });
  it('Zahler-Regel: wer am weitesten im Minus ist, sofern anwesend', () => {
    const { s, admin, ids } = setup();
    const [a] = series(s);
    let t = A.addExpense(s, ctxOf(ids[0]), { eventId: a.id, payerId: ids[0], amount: 10000, description: 'Rechnung' });
    t = A.closeEvent(t, ctxOf(admin), a.id, ids.slice(0, 4)); // ids[4] fehlt
    const all = finance.payerRanking(t);
    expect(all[0].standing).toBeLessThan(0);
    expect(all.every((x, i) => i === 0 || all[i - 1].standing <= x.standing)).toBe(true);
    const among = finance.payerRanking(t, [ids[1], ids[2]]);
    expect(among.every((x) => [ids[1], ids[2]].includes(x.id))).toBe(true);
  });
  it('Ideen: nur Ersteller bearbeitet; andere kommentieren und bewerten', () => {
    const { s, admin, ids } = setup();
    const r = A.addIdea(s, ctxOf(ids[1]), { title: 'Kegeln', description: '' });
    expect(() => A.updateIdea(r.state, ctxOf(ids[2]), r.id, { title: 'Bowling' })).toThrow(/eingebracht/);
    expect(() => A.updateIdea(r.state, ctxOf(admin), r.id, { status: 'done' })).toThrow(/eingebracht/);
    let t = A.updateIdea(r.state, ctxOf(ids[1]), r.id, { title: 'Kegelabend' });
    t = A.addIdeaComment(t, ctxOf(ids[2]), r.id, 'Bin dabei!');
    expect(() => A.updateIdeaComment(t, ctxOf(ids[3]), t.ideaComments[0].id, 'x')).toThrow(/eigene/);
    t = A.voteIdea(t, ctxOf(ids[2]), r.id, 1);
    t = A.voteIdea(t, ctxOf(ids[3]), r.id, -1);
    t = A.voteIdea(t, ctxOf(ids[3]), r.id, 1); // umentschieden
    expect(A.ideaScore(t, r.id)).toEqual({ up: 2, down: 0 });
    t = A.voteIdea(t, ctxOf(ids[3]), r.id, 1); // zurückgenommen
    expect(A.ideaScore(t, r.id)).toEqual({ up: 1, down: 0 });
  });
});

describe('Mehrtägige Events', () => {
  it('Zeitraum wird geprüft, Stammtische bleiben eintägig', () => {
    const { s, admin, ids } = setup();
    const r = A.createEvent(s, ctxOf(ids[1]), { type: 'event', title: 'Hüttenwochenende', date: '2026-10-23', endDate: '2026-10-25', time: '16:00', location: 'Hütte', description: '' });
    const ev = r.state.events.find((e) => e.id === r.id)!;
    expect(ev.endDate).toBe('2026-10-25');
    expect(dayCount(ev)).toBe(3);
    expect(daysOf(ev)).toEqual(['2026-10-23', '2026-10-24', '2026-10-25']);
    expect(() => A.createEvent(s, ctxOf(admin), { type: 'stammtisch', title: 'X', date: '2026-10-23', endDate: '2026-10-24', time: '19:00', location: '', description: '' })).toThrow(/eintägig/);
    expect(() => A.createEvent(s, ctxOf(ids[1]), { type: 'event', title: 'X', date: '2026-10-23', endDate: '2026-10-20', time: '19:00', location: '', description: '' })).toThrow(/vor dem Beginn/);
    // gleiches Datum = eintägig
    const r2 = A.createEvent(s, ctxOf(ids[1]), { type: 'event', title: 'Y', date: '2026-10-23', endDate: '2026-10-23', time: '19:00', location: '', description: '' });
    expect(r2.state.events.find((e) => e.id === r2.id)!.endDate).toBeUndefined();
  });
  it('Abrechnung erst nach dem letzten Tag, Auslagen nur auf Anwesende, kein Topf', () => {
    const { s, admin, ids } = setup();
    const r = A.createEvent(s, ctxOf(ids[1]), { type: 'event', title: 'Ausflug', date: '2026-10-26', endDate: '2026-10-28', time: '10:00', location: '', description: '' });
    let t = A.addExpense(r.state, ctxOf(ids[1]), { eventId: r.id, payerId: ids[1], amount: 30000, description: 'Unterkunft' });
    expect(() => A.closeEvent(t, ctxOf(admin), r.id, ids.slice(0, 3))).toThrow(/läuft noch/);
    const later = new Date('2026-10-28T20:00:00');
    t = A.closeEvent(t, ctxOf(admin, later), r.id, ids.slice(0, 3));
    expect(t.ledger.filter((e) => e.kind === 'payout')).toHaveLength(0);
    const exp = t.ledger.find((e) => e.kind === 'expense')!;
    expect(exp.legs).toHaveLength(3);
  });
});

describe('Endzeit & ganztägig', () => {
  it('Endzeit wird geprüft, ganztägig hat keine Zeiten', () => {
    const { s, ids } = setup();
    const base = { type: 'event' as const, title: 'X', date: '2026-11-20', location: '', description: '' };
    const r = A.createEvent(s, ctxOf(ids[1]), { ...base, time: '18:30', endTime: '23:00' });
    expect(r.state.events.find((e) => e.id === r.id)!.endTime).toBe('23:00');
    expect(() => A.createEvent(s, ctxOf(ids[1]), { ...base, time: '18:30', endTime: '17:00' })).toThrow(/vor dem Beginn/);
    const multi = A.createEvent(s, ctxOf(ids[1]), { ...base, endDate: '2026-11-22', time: '18:30', endTime: '12:00' });
    expect(multi.state.events.find((e) => e.id === multi.id)!.endTime).toBe('12:00');
    const all = A.createEvent(s, ctxOf(ids[1]), { ...base, endDate: '2026-11-22', time: '18:30', endTime: '12:00', allDay: true });
    const ev = all.state.events.find((e) => e.id === all.id)!;
    expect([ev.time, ev.endTime, ev.allDay]).toEqual(['', undefined, true]);
  });
});

describe('ID-Wiedergabe (App rechnet vor, Server rechnet nach)', () => {
  it('Server erzeugt mit den IDs der App exakt dieselben Einträge', () => {
    const { s, admin, ids } = setup();
    const ev = series(s)[0];
    const fn = (st: State) => A.closeEvent(A.addExpense(st, ctxOf(ids[1]), { eventId: ev.id, payerId: ids[1], amount: 4000, description: 'Rechnung' }), ctxOf(admin), ev.id, ids.slice(0, 3));
    const client = recordIds(() => fn(s));
    const server = replayIds(client.ids, () => fn(s));
    expect(server).toEqual(client.result);
    expect(client.ids.length).toBeGreaterThan(2);
  });
  it('ungültige oder fremde Kennungen werden abgelehnt', () => {
    const { s, ids } = setup();
    const ev = series(s)[0];
    expect(() => replayIds(['X;drop'], () => A.addNote(s, ctxOf(ids[1]), ev.id, 'x', false))).toThrow(/Ungültige Kennung/);
    expect(() => replayIds(['b12345678'], () => A.addNote(s, ctxOf(ids[1]), ev.id, 'x', false))).toThrow(/Ungültige Kennung/);
    const t = A.addMedia(s, ctxOf(ids[1]), { id: 'f12345678', eventId: ev.id, width: 10, height: 10, bytes: 100 });
    expect(() => A.addMedia(t, ctxOf(ids[2]), { id: 'f12345678', eventId: ev.id, width: 10, height: 10, bytes: 100 })).toThrow(/Foto-Kennung/);
  });
});

describe('Stornierte Auslagen blockieren nichts (Fehler vom 28.10.)', () => {
  it('Serie verschieben entfernt künftige Termine samt stornierter Auslage', () => {
    const { s, admin, ids } = setup();
    const future = series(s).find((e) => e.date > '2026-10-27')!;
    let t = A.addExpense(s, ctxOf(ids[1]), { eventId: future.id, payerId: ids[1], amount: 1000, description: 'Test' });
    t = A.voidExpense(t, ctxOf(ids[1]), t.expenses[0].id);
    t = A.updateSeries(t, ctxOf(admin), { ...t.series!, startDate: '2026-09-07' });
    expect(t.events.some((e) => e.id === future.id)).toBe(false);
    expect(t.expenses.some((x) => x.eventId === future.id)).toBe(false);
  });
  it('Event löschen nimmt stornierte Auslagen, Notizen und Fotos mit', () => {
    const { s, ids } = setup();
    const r = A.createEvent(s, ctxOf(ids[1]), { type: 'event', title: 'X', date: '2026-11-20', time: '19:00', location: '', description: '' });
    let t = A.addExpense(r.state, ctxOf(ids[1]), { eventId: r.id, payerId: ids[1], amount: 500, description: 'Y' });
    t = A.voidExpense(t, ctxOf(ids[1]), t.expenses[0].id);
    t = A.addNote(t, ctxOf(ids[1]), r.id, 'Notiz', false);
    t = A.deleteEvent(t, ctxOf(ids[1]), r.id);
    expect([t.expenses.length, t.notes.length]).toEqual([0, 0]);
  });
});

describe('Splitwise-Übernahme mit Topf (Gruppenbilanz vom 29.10.)', () => {
  // Daniel +21,58 · Lars −8,28 · Markus +25,99 · Maximilian +18,90 · Schmid −8,19 · Vereinskasse −50,00
  const SW = [2158, -828, 2599, 1890, -819];
  function imported(startFirst = false) {
    const { s: s0, admin, ids } = setup();
    // setup() startet die Kasse bereits – optional wieder „frisch“ ohne Start
    let s = s0;
    if (!startFirst) s = { ...s0, ledger: [] };
    s = A.importBalances(s, ctxOf(admin), { balances: ids.map((id, i) => ({ memberId: id, amount: SW[i] })), pot: 5000, settledInCycle: 1, date: '2026-10-29' });
    return { s, admin, ids };
  }
  it('Stand je Person = Splitwise-Saldo minus gleicher Topfanteil, Summe 0, Topf 50 €', () => {
    const { s, ids } = imported();
    const st = standings(s);
    expect(ids.map((id) => st.get(id))).toEqual([1158, -1828, 1599, 890, -1819]);
    expect(sumStandings(s)).toBe(0);
    expect(potBalance(s.ledger)).toBe(5000);
    expect(cycleInfo(s)).toMatchObject({ cycleNo: 1, settledInCycle: 1, reserve: 5000, available: 0 });
  });
  it('nächster Stammtisch leert den Topf und füllt genau einmal auf', () => {
    const { s, admin, ids } = imported();
    const ev = series(s)[0];
    const t = A.closeEvent(s, ctxOf(admin), ev.id, ids.slice(0, 4));
    expect(potBalance(t.ledger)).toBe(10000);
    expect(t.ledger.filter((e) => e.kind === 'refill')).toHaveLength(1);
    expect(cycleInfo(t)).toMatchObject({ cycleNo: 2, settledInCycle: 0 });
    expect(sumStandings(t)).toBe(0);
  });
  it('ersetzt einen bereits gestarteten (noch nicht abgerechneten) Kassenstart', () => {
    const { s } = imported(true);
    expect(s.ledger.filter((e) => e.kind === 'reversal')).toHaveLength(1);
    expect(potBalance(s.ledger)).toBe(5000);
    expect(sumStandings(s)).toBe(0);
  });
  it('prüft Summe, Doppelübernahme und laufende Kasse', () => {
    const { s: s0, admin, ids } = setup();
    const fresh = { ...s0, ledger: [] };
    const bal = ids.map((id, i) => ({ memberId: id, amount: SW[i] }));
    expect(() => A.importBalances(fresh, ctxOf(admin), { balances: bal, pot: 4000, settledInCycle: 1, date: '' })).toThrow(/ergeben 50,00/);
    expect(() => A.importBalances(fresh, ctxOf(ids[1]), { balances: bal, pot: 5000, settledInCycle: 1, date: '' })).toThrow(/Admin/);
    expect(() => A.importBalances(fresh, ctxOf(admin), { balances: bal, pot: 5000, settledInCycle: 0, date: '' })).toThrow(/reicht es nicht/);
    const once = A.importBalances(fresh, ctxOf(admin), { balances: bal, pot: 5000, settledInCycle: 1, date: '' });
    expect(() => A.importBalances(once, ctxOf(admin), { balances: bal, pot: 5000, settledInCycle: 1, date: '' })).toThrow(/schon übernommen/);
    const running = A.closeEvent(s0, ctxOf(admin), series(s0)[0].id, ids);
    expect(() => A.importBalances(running, ctxOf(admin), { balances: bal, pot: 5000, settledInCycle: 1, date: '' })).toThrow(/läuft schon/);
  });
});

describe('Fotos: Bewertung, Kommentare, Titelbild', () => {
  const withPhotos = () => {
    const { s, ids } = setup();
    const ev = series(s)[0];
    let t = A.addMedia(s, ctxOf(ids[1]), { id: 'fphoto001', eventId: ev.id, width: 10, height: 10, bytes: 100 });
    t = A.addMedia(t, ctxOf(ids[2]), { id: 'fphoto002', eventId: ev.id, width: 10, height: 10, bytes: 100 });
    t = A.addMedia(t, ctxOf(ids[2]), { id: 'fphoto003', eventId: ev.id, width: 10, height: 10, bytes: 100 });
    return { t, ids, ev };
  };

  it('eine Stimme je Person und Foto; gleicher Daumen nochmal nimmt zurück', () => {
    const { t, ids } = withPhotos();
    let u = A.voteMedia(t, ctxOf(ids[0]), 'fphoto001', 1);
    u = A.voteMedia(u, ctxOf(ids[1]), 'fphoto001', 1);
    u = A.voteMedia(u, ctxOf(ids[1]), 'fphoto001', -1);
    expect(A.mediaScore(u, 'fphoto001')).toEqual({ up: 1, down: 1 });
    u = A.voteMedia(u, ctxOf(ids[0]), 'fphoto001', 1);
    expect(A.mediaScore(u, 'fphoto001')).toEqual({ up: 0, down: 1 });
    expect(() => A.voteMedia(u, ctxOf(ids[0]), 'gibtsnicht', 1)).toThrow(/nicht gefunden/);
  });

  it('Kommentare: jeder schreibt, nur Autor bearbeitet, Autor oder Admin löscht', () => {
    const { t, ids } = withPhotos();
    let u = A.addMediaComment(t, ctxOf(ids[1]), 'fphoto001', '  Prost!  ');
    const c = u.mediaComments[0];
    expect(c.text).toBe('Prost!');
    expect(() => A.addMediaComment(u, ctxOf(ids[1]), 'fphoto001', '   ')).toThrow(/leer/);
    expect(() => A.updateMediaComment(u, ctxOf(ids[2]), c.id, 'fremd')).toThrow(/eigene/);
    expect(() => A.deleteMediaComment(u, ctxOf(ids[2]), c.id)).toThrow(/eigene/);
    u = A.updateMediaComment(u, ctxOf(ids[1]), c.id, 'Prost, Leute!');
    expect(u.mediaComments[0].text).toBe('Prost, Leute!');
    expect(A.deleteMediaComment(u, ctxOf(ids[0]), c.id).mediaComments).toEqual([]); // Admin
  });

  it('Titelbild: gewählt > beliebtestes > erstes; nur Fotos des Termins', () => {
    const { t, ids, ev } = withPhotos();
    expect(A.coverOf(t, ev.id)?.id).toBe('fphoto001');
    let u = A.voteMedia(t, ctxOf(ids[0]), 'fphoto003', 1);
    expect(A.coverOf(u, ev.id)?.id).toBe('fphoto003');
    u = A.setEventCover(u, ctxOf(ids[4]), ev.id, 'fphoto002');
    expect(A.coverOf(u, ev.id)?.id).toBe('fphoto002');
    const other = series(u)[1];
    expect(() => A.setEventCover(u, ctxOf(ids[0]), other.id, 'fphoto002')).toThrow(/anderen Termin/);
    expect(A.coverOf(u, other.id)).toBeUndefined();
    u = A.setEventCover(u, ctxOf(ids[0]), ev.id, null);
    expect(A.coverOf(u, ev.id)?.id).toBe('fphoto003');
  });

  it('Foto löschen nimmt Bewertungen, Kommentare und Titelbild mit; Termin löschen alles', () => {
    const { t, ids, ev } = withPhotos();
    let u = A.voteMedia(t, ctxOf(ids[0]), 'fphoto002', 1);
    u = A.addMediaComment(u, ctxOf(ids[0]), 'fphoto002', 'x');
    u = A.setEventCover(u, ctxOf(ids[0]), ev.id, 'fphoto002');
    u = A.deleteMedia(u, ctxOf(ids[2]), 'fphoto002');
    expect([u.mediaVotes.length, u.mediaComments.length, u.events.find((e) => e.id === ev.id)?.coverMediaId]).toEqual([0, 0, undefined]);
    const r = A.createEvent(u, ctxOf(ids[1]), { type: 'event', title: 'Grillen', date: '2026-11-20', time: '19:00', location: '', description: '' });
    let w = A.addMedia(r.state, ctxOf(ids[1]), { id: 'fgrill001', eventId: r.id, width: 10, height: 10, bytes: 100 });
    w = A.voteMedia(w, ctxOf(ids[2]), 'fgrill001', 1);
    w = A.addMediaComment(w, ctxOf(ids[2]), 'fgrill001', 'lecker');
    w = A.deleteEvent(w, ctxOf(ids[1]), r.id);
    expect([w.media.some((m) => m.id === 'fgrill001'), w.mediaVotes.length, w.mediaComments.length]).toEqual([false, 0, 0]);
  });
});

describe('Statistik', () => {
  const build = () => {
    const base = setup();
    const ids = base.ids;
    let s: State = { ...base.s, members: base.s.members.map((m) => ({ ...m, joinedAt: '2026-08-01T00:00:00.000Z' })) };
    const [e1, e2, e3] = series(s);
    s = A.addExpense(s, ctxOf(ids[1]), { eventId: e1.id, payerId: ids[1], amount: 4000, description: 'Runde' });
    s = A.setRsvp(s, ctxOf(ids[3]), e3.id, ids[3], 'yes');
    s = A.setRsvp(s, ctxOf(ids[0]), e3.id, ids[0], 'yes');
    s = A.closeEvent(s, ctxOf(base.admin), e1.id, ids);
    s = A.closeEvent(s, ctxOf(base.admin), e2.id, [ids[0], ids[1]]);
    s = A.closeEvent(s, ctxOf(base.admin), e3.id, [ids[0], ids[2]]);
    return { s, ids, e3 };
  };

  it('Teilnahme, Quote, Serien und Zuverlässigkeit', () => {
    const { s, ids } = build();
    const by = new Map(memberStats(s).map((r) => [r.memberId, r]));
    expect([by.get(ids[0])!.stammtische, by.get(ids[0])!.rate, by.get(ids[0])!.bestStreak, by.get(ids[0])!.streak]).toEqual([3, 1, 3, 3]);
    expect([by.get(ids[1])!.stammtische, by.get(ids[1])!.rate, by.get(ids[1])!.bestStreak, by.get(ids[1])!.streak]).toEqual([2, 2 / 3, 2, 0]);
    expect(by.get(ids[3])!.reliability).toBe(0); // zugesagt, nicht gekommen
    expect(by.get(ids[0])!.reliability).toBe(1);
    expect(by.get(ids[4])!.reliability).toBeNull(); // nie zugesagt
  });

  it('Geld: ausgelegt, Anteil, aus dem Topf, Beiträge', () => {
    const { s, ids } = build();
    const by = new Map(memberStats(s).map((r) => [r.memberId, r]));
    expect([by.get(ids[1])!.paid, by.get(ids[1])!.paidCount, by.get(ids[1])!.consumed]).toEqual([4000, 1, 800]);
    expect(by.get(ids[0])!.consumed).toBe(800);
    expect(ids.map((id) => by.get(id)!.fromPot)).toEqual([6000, 3500, 3500, 1000, 1000]);
    expect(ids.map((id) => by.get(id)!.contributed)).toEqual([4000, 4000, 4000, 4000, 4000]);
    const g = groupStats(s);
    expect([g.stammtische, g.expenseTotal, g.potPaidOut, g.maxPresent]).toEqual([3, 4000, 15000, 5]);
    expect(g.avgPresent).toBe(3);
  });

  it('Zeitraum filtert, Rangliste teilt Plätze', () => {
    const { s, ids, e3 } = build();
    const one = memberStats(s, { from: e3.date, to: e3.date });
    expect(one.find((r) => r.memberId === ids[0])!.stammtische).toBe(1);
    expect(one.find((r) => r.memberId === ids[1])!.stammtische).toBe(0);
    expect(groupStats(s, { from: e3.date }).stammtische).toBe(1);
    const r = rank(memberStats(s), (x) => x.stammtische);
    expect(r.map((x) => x.place)).toEqual([1, 2, 2, 4, 4]);
    expect(rank(memberStats(s), (x) => x.reliability).length).toBe(2); // nur wer je zugesagt hat
  });
});

describe('Vorschläge: Was machen wir?', () => {
  const start = () => { const { s, ids, admin } = setup(); return { s, ids, admin, ev: series(s)[0] }; };

  it('Vorschlag zählt die eigene Stimme, Mehrfachstimmen erlaubt, nochmal tippen nimmt zurück', () => {
    const { s, ids, ev } = start();
    let t = A.addProposal(s, ctxOf(ids[1]), ev.id, { title: '  Bowling  ' });
    t = A.addProposal(t, { actor: ids[2], now: new Date(NOW.getTime() + 60_000) }, ev.id, { title: 'Schafkopf', note: 'Karten bringe ich mit' });
    const [bowl, schaf] = t.proposals;
    expect(bowl.title).toBe('Bowling');
    t = A.voteProposal(t, ctxOf(ids[0]), schaf.id);
    t = A.voteProposal(t, ctxOf(ids[0]), bowl.id);
    t = A.voteProposal(t, ctxOf(ids[3]), schaf.id);
    expect(A.proposalsOf(t, ev.id).map((x) => [x.p.title, x.voters.length])).toEqual([['Schafkopf', 3], ['Bowling', 2]]);
    t = A.voteProposal(t, ctxOf(ids[3]), schaf.id);
    expect(A.proposalsOf(t, ev.id).map((x) => x.voters.length)).toEqual([2, 2]);
    expect(A.proposalsOf(t, ev.id)[0].p.title).toBe('Bowling'); // Gleichstand → älterer zuerst
  });

  it('Prüfungen: leer, zu lang, doppelt, fremd bearbeiten, nach Abschluss', () => {
    const { s, ids, admin, ev } = start();
    expect(() => A.addProposal(s, ctxOf(ids[1]), ev.id, { title: ' ' })).toThrow(/beschreiben/);
    expect(() => A.addProposal(s, ctxOf(ids[1]), ev.id, { title: 'x'.repeat(81) })).toThrow(/kürzer/);
    let t = A.addProposal(s, ctxOf(ids[1]), ev.id, { title: 'Bowling' });
    expect(() => A.addProposal(t, ctxOf(ids[2]), ev.id, { title: 'bowling' })).toThrow(/schon vorgeschlagen/);
    const p = t.proposals[0];
    expect(() => A.updateProposal(t, ctxOf(ids[2]), p.id, { title: 'Kegeln' })).toThrow(/eigene/);
    expect(() => A.deleteProposal(t, ctxOf(ids[2]), p.id)).toThrow(/eigene/);
    t = A.updateProposal(t, ctxOf(ids[1]), p.id, { title: 'Kegeln', note: 'Bahn 3' });
    expect([t.proposals[0].title, t.proposals[0].note]).toEqual(['Kegeln', 'Bahn 3']);
    t = A.closeEvent(t, ctxOf(admin), ev.id, ids);
    expect(() => A.voteProposal(t, ctxOf(ids[2]), p.id)).toThrow(/abgeschlossen/);
    expect(() => A.addProposal(t, ctxOf(ids[2]), ev.id, { title: 'Billard' })).toThrow(/abgeschlossen/);
  });

  it('Festlegen nur Admin; Löschen räumt Stimmen und Festlegung auf', () => {
    const { s, ids, admin, ev } = start();
    let t = A.addProposal(s, ctxOf(ids[1]), ev.id, { title: 'Bowling' });
    const p = t.proposals[0];
    t = A.voteProposal(t, ctxOf(ids[2]), p.id);
    expect(() => A.decideProposal(t, ctxOf(ids[1]), ev.id, p.id)).toThrow(/Admin/);
    t = A.decideProposal(t, ctxOf(admin), ev.id, p.id);
    expect(t.events.find((e) => e.id === ev.id)!.decidedProposalId).toBe(p.id);
    t = A.deleteProposal(t, ctxOf(ids[1]), p.id);
    expect([t.proposals.length, t.proposalVotes.length, t.events.find((e) => e.id === ev.id)!.decidedProposalId]).toEqual([0, 0, undefined]);
  });

  it('Event-Ersteller darf festlegen; Termin mit Vorschlägen bleibt bei Serienänderung erhalten', () => {
    const { s, ids, admin, ev } = start();
    const r = A.createEvent(s, ctxOf(ids[2]), { type: 'event', title: 'Ausflug', date: '2026-11-21', time: '10:00', location: '', description: '' });
    let t = A.addProposal(r.state, ctxOf(ids[3]), r.id, { title: 'Wandern' });
    t = A.decideProposal(t, ctxOf(ids[2]), r.id, t.proposals[0].id);
    t = A.addProposal(t, ctxOf(ids[1]), ev.id, { title: 'Bowling' });
    t = A.updateSeries(t, ctxOf(admin), { startDate: ev.date, intervalWeeks: 2, time: '20:00', title: 'Stammtisch' });
    expect(t.events.some((e) => e.id === ev.id)).toBe(true);
    const d = A.deleteEvent(t, ctxOf(ids[2]), r.id);
    expect(d.proposals.map((p) => p.title)).toEqual(['Bowling']);
  });
});
