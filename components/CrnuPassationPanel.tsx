'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useCaisseStore } from '@/lib/store';
import { formatMoney } from '@/lib/utils';

export default function CrnuPassationPanel() {
  const currentUser = useCaisseStore((state) => state.currentUser);
  const passation = useCaisseStore((state) => state.passation);
  const transferCrnuCaisse = useCaisseStore((state) => state.transferCrnuCaisse);
  const receiveCrnuCaisse = useCaisseStore((state) => state.receiveCrnuCaisse);

  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const me = currentUser?.id || '';
  const holderId = passation?.holderId || '';
  const holderName = passation?.holderName || '';
  const pendingToId = passation?.pendingToId || '';
  const pendingToName = passation?.pendingToName || '';
  const others = (passation?.accounts || []).filter((account) => account.id !== holderId);
  const iAmHolder = !!holderId && me === holderId && !pendingToId;
  const iReceive = !!pendingToId && me === pendingToId;
  const targetName = others.find((account) => account.id === target)?.name || '';

  const onTransfer = async () => {
    if (!target) {
      setError('Choisissez le compte qui prend la relève.');
      return;
    }
    if (!confirm(`Transférer la caisse à ${targetName} ? La journée reste ouverte.`)) return;
    setBusy(true);
    setError('');
    const result = await transferCrnuCaisse(target);
    setBusy(false);
    if (!result.ok) setError(result.error || 'Transfert refusé.');
    else setTarget('');
  };

  const onReceive = async () => {
    setBusy(true);
    setError('');
    const result = await receiveCrnuCaisse();
    setBusy(false);
    if (!result.ok) setError(result.error || 'Réception refusée.');
  };

  return (
    <div className="mt-5 rounded-2xl border border-white/10 bg-black/25 p-4">
      <div className="min-w-0">
        <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-slate-400">
          Relève des comptes {passation?.caisseCode || currentUser?.caisseCode || ''}
        </p>
        <p className="mt-1 text-lg font-extrabold text-white">En poste : {holderName || '…'}</p>
        {pendingToId ? (
          <p className="mt-1 text-xs text-amber-200">
            Transfert en attente de {pendingToName}
            {passation?.pendingFromName ? ` — cédé par ${passation.pendingFromName}` : ''}. La journée n’est pas
            clôturée.
          </p>
        ) : (
          <p className="mt-1 text-xs text-slate-400">
            Le premier compte de la caisse est en poste. Un seul compte voit et modifie les données.
          </p>
        )}
      </div>

      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
        {iAmHolder && (
          <>
            <label className="block min-w-[14rem] flex-1 text-[11px] font-semibold text-slate-300">
              Compte suivant
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-xl border border-white/15 bg-slate-950/80 px-3 text-sm font-bold text-white focus:border-sky-400 focus:outline-none"
              >
                <option value="">Choisir…</option>
                {others.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={onTransfer}
              disabled={busy || !target}
              className="h-10 rounded-xl bg-amber-400 px-4 text-xs font-extrabold text-slate-950 transition hover:bg-amber-300 disabled:opacity-50"
            >
              {busy ? 'Transfert…' : 'Transférer Caisse'}
            </button>
          </>
        )}

        {iReceive && (
          <div className="flex flex-1 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs text-slate-200">
              <span className="font-semibold text-white">Total physique (TT) </span>
              <span className="font-mono font-bold text-emerald-300">
                {formatMoney(passation?.ttPhysique || 0)} TND
              </span>
              <span className="mx-2 text-slate-500">·</span>
              <span className="font-semibold text-white">Écart </span>
              <span className="font-mono font-bold text-sky-300">
                {formatMoney(passation?.ecartReste || 0)} TND
              </span>
            </div>
            <button
              type="button"
              onClick={onReceive}
              disabled={busy}
              className="h-10 rounded-xl bg-emerald-400 px-4 text-xs font-extrabold text-slate-950 transition hover:bg-emerald-300 disabled:opacity-50"
            >
              {busy ? 'Réception…' : 'Réception Caisse'}
            </button>
          </div>
        )}
      </div>

      {error && <p className="mt-3 text-xs font-semibold text-rose-300">{error}</p>}
    </div>
  );
}

export function CrnuLockedScreen() {
  const passation = useCaisseStore((state) => state.passation);
  const holderName = passation?.holderName || '';
  const pendingToName = passation?.pendingToName || '';
  return (
    <div className="mx-auto max-w-lg rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
      <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-slate-400">
        Caisse {passation?.caisseCode || ''}
      </p>
      <h1 className="mt-2 text-xl font-extrabold text-slate-900">Accès fermé</h1>
      <p className="mt-2 text-sm text-slate-600">
        {pendingToName
          ? `La caisse est en attente de réception par ${pendingToName}. Tant que ce compte n’a pas accepté, les données restent masquées.`
          : `Seul le compte ${holderName || 'en poste'} peut voir et modifier la caisse.`}
      </p>
      <Link
        href="/"
        className="mt-5 inline-flex h-10 items-center rounded-xl bg-slate-900 px-4 text-xs font-bold text-white"
      >
        Retour au tableau de bord
      </Link>
    </div>
  );
}
