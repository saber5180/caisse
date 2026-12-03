'use client';

import { useEffect, useRef, useState } from 'react';
import { BilletterieHistoryEntry } from '@/types/caisse';
import SheetModal from '@/components/SheetModal';

export default function BanqueNoteField({
  entry,
  onSaved,
}: {
  entry: BilletterieHistoryEntry;
  onSaved: (note: string) => void;
}) {
  const saved = (entry.noteVersement || '').trim();
  const [value, setValue] = useState(saved);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const valueRef = useRef(saved);
  const lastSaved = useRef(saved);
  const pending = useRef<string | null>(null);
  const hideTimer = useRef<number | null>(null);

  useEffect(() => {
    const next = (entry.noteVersement || '').trim();
    lastSaved.current = next;
    if (!open) {
      valueRef.current = next;
      setValue(next);
    }
  }, [entry.id, entry.accountId, entry.noteVersement, open]);

  useEffect(() => {
    return () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    };
  }, []);

  const close = () => {
    valueRef.current = lastSaved.current;
    setValue(lastSaved.current);
    if (status !== 'saved') setStatus('idle');
    setOpen(false);
  };

  const save = async () => {
    const next = valueRef.current.trim().slice(0, 80);
    if (next === lastSaved.current) {
      setOpen(false);
      return;
    }
    if (next === pending.current) return;
    pending.current = next;
    setStatus('saving');
    try {
      const res = await fetch('/api/caisse/billetterie/history', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          noteOnly: true,
          id: entry.id,
          accountId: entry.accountId,
          caisseCode: entry.caisseCode,
          noteVersement: next,
        }),
      });
      if (!res.ok) {
        setStatus('error');
        return;
      }
      lastSaved.current = next;
      valueRef.current = next;
      setValue(next);
      onSaved(next);
      setStatus('saved');
      setOpen(false);
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setStatus('idle'), 1600);
    } catch {
      setStatus('error');
    } finally {
      if (pending.current === next) pending.current = null;
    }
  };

  const code = (entry.caisseCode || entry.caissierNom || '').toUpperCase();
  const when = entry.isOpenDay
    ? 'Journée en cours'
    : new Date(entry.dateCloture).toLocaleDateString('fr-FR');

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          valueRef.current = lastSaved.current;
          setValue(lastSaved.current);
          setStatus((current) => (current === 'saved' ? current : 'idle'));
          setOpen(true);
        }}
        className="w-full text-left"
        title="Modifier la banque ou la note"
      >
        <span className="flex items-baseline justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Banque / note</span>
          {status === 'saved' && <span className="text-[10px] font-semibold text-emerald-600">Enregistré</span>}
          {status === 'error' && <span className="text-[10px] font-semibold text-rose-600">Échec</span>}
        </span>
        <span className={`mt-0.5 block truncate font-mono text-xs font-bold tracking-wide sm:text-sm ${saved ? 'text-slate-900' : 'text-slate-300'}`}>
          {saved || '—'}
        </span>
      </button>

      {open && (
        <SheetModal
          title="Banque / note"
          subtitle={[code, when].filter(Boolean).join(' · ')}
          onClose={close}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            className="space-y-4"
          >
            <div>
              <label htmlFor={`banque-note-${entry.id}`} className="label">
                Banque / note
              </label>
              <input
                id={`banque-note-${entry.id}`}
                autoFocus
                value={value}
                maxLength={80}
                onChange={(e) => {
                  const next = e.target.value;
                  valueRef.current = next;
                  setValue(next);
                  if (status === 'error') setStatus('idle');
                }}
                onFocus={(e) => e.target.select()}
                placeholder=""
                aria-label="Banque / note"
                spellCheck={false}
                autoCapitalize="characters"
                className="input mt-1 h-12 font-mono text-lg font-bold tracking-wide"
              />
              {status === 'error' && (
                <p className="mt-2 text-xs font-semibold text-rose-600">Enregistrement impossible. Réessayez.</p>
              )}
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button type="button" onClick={close} className="btn-ghost w-full sm:w-auto">
                Annuler
              </button>
              <button type="submit" disabled={status === 'saving'} className="btn-primary w-full sm:w-auto">
                {status === 'saving' ? 'Enregistrement…' : 'Enregistrer'}
              </button>
            </div>
          </form>
        </SheetModal>
      )}
    </>
  );
}
