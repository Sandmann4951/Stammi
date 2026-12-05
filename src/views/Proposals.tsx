// „Was machen wir?“ – Vorschläge je Termin, Abstimmung (mehrere Stimmen pro Person) und Festlegen.
import { useState } from 'react';
import * as A from '@engine/actions';
import { activeMembers } from '@engine/finance';
import { call } from '@engine/registry';
import type { Proposal, StEvent } from '@engine/types';
import { useStore } from '../store';
import { Avatar, Icon, memberName, Section } from '../ui';

const SUGGEST = ['Schafkopf', 'Bowling', 'Biergarten', 'Billard', 'Darts', 'Kegeln'];

function ProposalItem({ ev, p, voters, lead, total, open }: { ev: StEvent; p: Proposal; voters: string[]; lead: boolean; total: number; open: boolean }) {
  const { state, me, run, tryRun } = useStore();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(p.title);
  const [note, setNote] = useState(p.note);
  const [err, setErr] = useState<string | null>(null);
  const voted = voters.includes(me.id);
  const decided = ev.decidedProposalId === p.id;
  const canDecide = A.canDecide(state, me.id, ev);
  const mine = p.authorId === me.id;
  const members = new Map(state.members.map((m) => [m.id, m]));
  const save = () => {
    const r = tryRun(call('updateProposal', p.id, { title, note }));
    if (r.ok) { setEditing(false); setErr(null); } else setErr(r.error);
  };
  return (
    <li className={`prop${voted ? ' voted' : ''}${lead ? ' lead' : ''}${decided ? ' decided' : ''}`}>
      <button type="button" className="prop-vote" aria-pressed={voted} disabled={!open}
        aria-label={`${voted ? 'Stimme zurücknehmen' : 'Dafür stimmen'}: ${p.title}, ${voters.length} Stimme${voters.length === 1 ? '' : 'n'}`}
        onClick={() => run(call('voteProposal', p.id))}>
        <Icon name={voted ? 'check' : 'up'} size={20} stroke={2.2} />
        <span>{voters.length}</span>
      </button>
      <div className="prop-main">
        {editing ? (
          <form className="prop-edit" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <input id={`prop-t-${p.id}`} value={title} onChange={(e) => { setTitle(e.target.value); setErr(null); }} maxLength={80} aria-label="Vorschlag" autoFocus />
            <textarea id={`prop-n-${p.id}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} placeholder="Details (optional)" aria-label="Details" />
            {err && <p className="form-error">{err}</p>}
            <div className="row-actions">
              <button className="btn small primary" type="submit" disabled={!title.trim()}>Speichern</button>
              <button className="btn small ghost" type="button" onClick={() => { setTitle(p.title); setNote(p.note); setEditing(false); setErr(null); }}>Abbrechen</button>
            </div>
          </form>
        ) : (<>
          <div className="prop-title">
            <strong>{p.title}</strong>
            {decided ? <span className="prop-badge done"><Icon name="check" size={12} stroke={2.6} /> festgelegt</span>
              : lead && <span className="prop-badge">vorne</span>}
          </div>
          {p.note && <p className="prop-note">{p.note}</p>}
          <div className="prop-bar" aria-hidden="true"><i style={{ width: `${total ? (voters.length / total) * 100 : 0}%` }} /></div>
          <div className="prop-meta">
            {voters.length > 0 && <span className="prop-faces">{voters.slice(0, 6).map((id) => <Avatar key={id} member={members.get(id)} size={20} />)}</span>}
            <span>{voters.length ? voters.map((id) => (id === me.id ? 'ich' : memberName(state, id))).join(', ') : 'noch keine Stimme'}</span>
          </div>
          <p className="prop-by">Vorschlag von {mine ? 'mir' : memberName(state, p.authorId)}</p>
          <div className="prop-actions">
            {open && canDecide && !decided && <button className="link strong" type="button" onClick={() => run(call('decideProposal', ev.id, p.id))}>Festlegen</button>}
            {open && mine && <button className="link" type="button" onClick={() => setEditing(true)}>Bearbeiten</button>}
            {open && (mine || canDecide) && <button className="link danger" type="button" onClick={() => run(call('deleteProposal', p.id), 'Vorschlag gelöscht')}>Löschen</button>}
          </div>
        </>)}
      </div>
    </li>
  );
}

export function Proposals({ ev }: { ev: StEvent }) {
  const { state, me, run, tryRun } = useStore();
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [details, setDetails] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const open = ev.status === 'planned';
  const list = A.proposalsOf(state, ev.id);
  if (!open && !list.length) return null;
  const total = activeMembers(state).length;
  const decided = list.find((x) => x.p.id === ev.decidedProposalId)?.p;
  const lead = !decided && list.length > 1 && list[0].voters.length > list[1].voters.length ? list[0].p.id : !decided && list.length === 1 && list[0].voters.length > 1 ? list[0].p.id : undefined;
  const canDecide = A.canDecide(state, me.id, ev);
  const taken = new Set(list.map((x) => x.p.title.toLowerCase()));
  const ideas = state.ideas.filter((i) => i.status === 'open' && !taken.has(i.title.toLowerCase()) && !list.some((x) => x.p.ideaId === i.id)).slice(0, 4);
  const quick = list.length ? [] : SUGGEST.filter((t) => !taken.has(t.toLowerCase())).slice(0, 4);
  const add = (input: { title: string; note?: string; ideaId?: string }) => {
    const r = tryRun(call('addProposal', ev.id, input));
    if (r.ok) { setTitle(''); setNote(''); setDetails(false); setErr(null); } else setErr(r.error);
  };

  return (
    <Section title="Was machen wir?" id="vorschlaege">
      {decided && (
        <div className="prop-decided">
          <span className="pd-icon"><Icon name="trophy" size={22} /></span>
          <div>
            <small>Festgelegt</small>
            <strong>{decided.title}</strong>
            {decided.note && <span>{decided.note}</span>}
          </div>
          {open && canDecide && <button className="link" type="button" onClick={() => run(call('decideProposal', ev.id, null))}>Wieder öffnen</button>}
        </div>
      )}
      {list.length > 0 ? (
        <ul className="props">
          {list.map((x) => <ProposalItem key={x.p.id} ev={ev} p={x.p} voters={x.voters} lead={lead === x.p.id} total={total} open={open} />)}
        </ul>
      ) : <p className="muted-line">Noch keine Vorschläge. Schlag was vor – die anderen stimmen ab.</p>}
      {open && (
        <form className="prop-add" onSubmit={(e) => { e.preventDefault(); add({ title, note }); }}>
          <div className="prop-add-row">
            <Avatar member={me} size={32} />
            <input id={`prop-new-${ev.id}`} value={title} onChange={(e) => { setTitle(e.target.value); setErr(null); }} maxLength={80} enterKeyHint="send"
              placeholder={list.length ? 'Noch eine Idee …' : 'z. B. Schafkopf, Bowling, Biergarten …'} aria-label="Neuer Vorschlag" />
            <button className="btn small primary" type="submit" disabled={!title.trim()}>Vorschlagen</button>
          </div>
          {details ? (
            <textarea id={`prop-note-${ev.id}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} placeholder="Details, z. B. Uhrzeit, Kosten, wer reserviert" aria-label="Details zum Vorschlag" />
          ) : title.trim() && <button className="link small" type="button" onClick={() => setDetails(true)}>+ Details hinzufügen</button>}
          {err && <p className="form-error" role="alert">{err}</p>}
          {(ideas.length > 0 || quick.length > 0) && (
            <div className="prop-quick">
              <span>{ideas.length ? 'Aus dem Ideenpool:' : 'Schnell vorschlagen:'}</span>
              {ideas.map((i) => <button key={i.id} type="button" className="chip" onClick={() => add({ title: i.title.slice(0, 80), ideaId: i.id })}><Icon name="bulb" size={14} /> {i.title}</button>)}
              {!ideas.length && quick.map((t) => <button key={t} type="button" className="chip" onClick={() => add({ title: t })}><Icon name="plus" size={14} /> {t}</button>)}
            </div>
          )}
        </form>
      )}
      {open && list.length > 0 && !decided && (
        <p className="fineprint">Für alles stimmen, worauf du Lust hast – mehrere Stimmen sind erlaubt.{canDecide ? ' Du kannst am Ende festlegen, was es wird.' : ''}</p>
      )}
    </Section>
  );
}

/** Kurzinfo für die Übersicht: festgelegt oder wer gerade vorne liegt. */
export function ProposalHint({ ev }: { ev: StEvent }) {
  const { state } = useStore();
  const list = A.proposalsOf(state, ev.id);
  const decided = list.find((x) => x.p.id === ev.decidedProposalId)?.p;
  if (decided) return <p className="prop-hint done"><Icon name="trophy" size={16} /> <span>Wir machen: <strong>{decided.title}</strong></span></p>;
  if (!list.length) return <p className="prop-hint"><Icon name="bulb" size={16} /> <span>Was machen wir? <strong>Schlag was vor</strong></span><Icon name="chev" size={16} /></p>;
  const top = list[0];
  const tie = list.length > 1 && list[1].voters.length === top.voters.length;
  return (
    <p className="prop-hint"><Icon name="bulb" size={16} />
      <span>{tie ? 'Gleichstand' : <>Vorne: <strong>{top.p.title}</strong> ({top.voters.length})</>} · {list.length} Vorschl{list.length === 1 ? 'ag' : 'äge'} – <strong>abstimmen</strong></span>
      <Icon name="chev" size={16} />
    </p>
  );
}
