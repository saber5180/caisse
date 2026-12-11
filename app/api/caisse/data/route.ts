import { NextRequest, NextResponse } from 'next/server';
import {
  getSessionUser,
  ensureDefaultAccountsAndSeed,
  GLOBAL_FLEET_ACCOUNT_ID,
} from '@/lib/auth';
import { getPool } from '@/lib/db';
import {
  Driver,
  TransactionRecord,
  BilletterieItem,
  DeskRow,
  CaisseLiveSummary,
  FleetPayment,
} from '@/types/caisse';
import {
  allCashierRows,
  belongsToCaisse,
  fetchHistoryFromPool,
  fetchTransactionsFromPool,
  isMainPoolUrl,
  loadCashierAccounts,
  type CashierCode,
} from '@/lib/cashierAccounts';
import { logAudit } from '@/lib/audit';
import { cleanScannerTr } from '@/lib/utils';
import { listHandoverEvents, readHandover, assertCrnuHolder } from '@/lib/crnu-passation';
import { isCaisseCode } from '@/lib/crnu-operators';

const CAISSE_CODES_MAP: Record<string, { code: 'CRNU' | 'CRSF' | 'CRTN'; name: string }> = {
  'acc-crnu': { code: 'CRNU', name: 'Caisse CRNU' },
  'acc-crsf': { code: 'CRSF', name: 'Caisse CRSF' },
  'acc-crtn': { code: 'CRTN', name: 'Caisse CRTN' },
};

function currentShiftStartMs(now = new Date()): number {
  // La vacation court de 12:30 à 12:30. Minuit reste dans la même vacation.
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Tunis',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  let start = new Date(`${parts.year}-${parts.month}-${parts.day}T12:30:00+01:00`).getTime();
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  if (minutes < 12 * 60 + 30) start -= 24 * 60 * 60 * 1000;
  return start;
}

function deskCaisseCode(r: any): 'CRNU' | 'CRSF' | 'CRTN' | '' {
  const raw = r?.raw_data && typeof r.raw_data === 'object' ? r.raw_data : {};
  const candidates = [raw.operatorCaisse, r.caisse_code, CAISSE_CODES_MAP[r.account_id]?.code];
  for (const candidate of candidates) {
    const code = String(candidate || '').toUpperCase();
    if (code === 'CRNU' || code === 'CRSF' || code === 'CRTN') return code;
  }
  return '';
}

function mapTxnRow(r: any): TransactionRecord {
  const tPayer = parseFloat(r.t_payer) || 0;
  const versement = parseFloat(r.versement) || 0;
  const mtEspece = Math.round((tPayer - versement) * 1000) / 1000;
  const caisseCode = deskCaisseCode(r);
  const operatorUsername = r.raw_data?.operatorUsername || '';
  const caisseName = caisseCode ? `Caisse ${caisseCode}` : '';

  return {
    id: r.id,
    accountId: r.account_id,
    caisseCode,
    caisseName,
    operatorUsername,
    date: r.date ? new Date(r.date).toISOString() : new Date().toISOString(),
    codeChauffeur: r.code_chauffeur,
    nomChauffeur: r.nom_chauffeur,
    recette: parseFloat(r.recette) || 0,
    tPayer,
    mtEspece,
    resAPayer: parseFloat(r.res_a_payer) || 0,
    versement,
    status: r.status,
    rawData: r.raw_data || undefined,
  };
}

export async function GET() {
  try {
    await ensureDefaultAccountsAndSeed();
    const session = await getSessionUser();
    if (!session) {
      return NextResponse.json({ error: 'Non authentifié' }, { status: 401 });
    }

    const mainPool = getPool();
    const accRes = await mainPool.query(
      'SELECT id, username, display_name, role, caisse_code, is_blocked, force_logout_at, custom_db_url FROM caisse_accounts WHERE id = $1',
      [session.id]
    );

    if (accRes.rows.length === 0) {
      return NextResponse.json({ error: 'Compte introuvable' }, { status: 404 });
    }

    const account = accRes.rows[0];

    // Check remote block / force logout
    if (account.is_blocked && account.role !== 'admin') {
      const response = NextResponse.json(
        {
          error: `Votre caisse (${account.display_name}) a été temporairement bloquée par le Superviseur.`,
          reason: 'blocked',
        },
        { status: 403 }
      );
      response.cookies.delete('caisse_session');
      return response;
    }

    if (account.force_logout_at) {
      const forceLogoutMs = new Date(account.force_logout_at).getTime();
      const loginAtMs = session.loginAt || (session.iat ? session.iat * 1000 : 0);
      if (loginAtMs > 0 && forceLogoutMs > loginAtMs) {
        const response = NextResponse.json(
          {
            error: `Votre session (${account.display_name}) a été déconnectée à distance par le Superviseur.`,
            reason: 'force_logout',
          },
          { status: 401 }
        );
        response.cookies.delete('caisse_session');
        return response;
      }
    }

    const targetPool = account.custom_db_url ? getPool(account.custom_db_url) : mainPool;
    const isSupervisorOrAdmin = account.role === 'superviseur' || account.role === 'admin';

    // 1. Fetch ALL active transactions across all accounts so we can:
    //    a) Synchronize driver paid status globally across all caisses
    //    b) Build real-time multi-caisse summaries (CRNU, CRSF, CRTN)
    const cashierAccounts = await loadCashierAccounts(mainPool);
    const allTransRows = await fetchTransactionsFromPool(mainPool);
    const txnByKey = new Map<string, any>();
    for (const row of allTransRows) {
      txnByKey.set(`${row.account_id}::${row.id}`, row);
    }

    for (const acc of allCashierRows(cashierAccounts)) {
      if (isMainPoolUrl(acc.custom_db_url)) continue;
      try {
        const extra = await fetchTransactionsFromPool(getPool(acc.custom_db_url || undefined), acc.id);
        for (const row of extra) {
          const key = `${row.account_id}::${row.id}`;
          if (!txnByKey.has(key)) txnByKey.set(key, row);
        }
      } catch (err) {
        console.error(`Lecture transactions ${acc.username} (base dédiée) :`, err);
      }
    }

    const allTransactions: TransactionRecord[] = Array.from(txnByKey.values())
      .map(mapTxnRow)
      .filter((t) => t.caisseCode === 'CRNU' || t.caisseCode === 'CRSF' || t.caisseCode === 'CRTN');

    // 2. Fetch shared global drivers fleet (stored under GLOBAL_FLEET_ACCOUNT_ID)
    // Le statut vient de la fiche chauffeur (Bascule + encaissement), pas d'une transaction isolée :
    // payer une caisse J-1 ne doit pas marquer le circuit du jour comme payé.
    const driversRes = await mainPool.query(
      `SELECT id, nom, tr, statut, date_derniere, reclamation, caisses_dues, programme_jour, circuit_actuel, serie, sous_serie, montant_bordereau, programme_historique, programme_date, jour_paye, caisse_paye, paye_par, paye_le
       FROM caisse_drivers
       WHERE account_id = $1
       ORDER BY tr ASC, nom ASC`,
      [GLOBAL_FLEET_ACCOUNT_ID]
    );

    const drivers: Driver[] = driversRes.rows.map((r) => {
      return {
        id: r.id,
        nom: r.nom,
        tr: r.tr,
        statut: r.statut,
        dateDerniere: r.date_derniere
          ? new Date(r.date_derniere).toISOString()
          : new Date().toISOString(),
        reclamation: r.reclamation || '',
        caissesDues: r.caisses_dues || 0,
        programmeJour: r.programme_jour || '',
        circuitActuel: r.circuit_actuel || '',
        serie: r.serie || '',
        sousSerie: r.sous_serie || '',
        montantBordereau: parseFloat(r.montant_bordereau) || 0,
        programmeHistorique: Array.isArray(r.programme_historique) ? r.programme_historique : [],
        programmeDate: r.programme_date ? new Date(r.programme_date).toISOString() : undefined,
        jourPaye: Boolean(r.jour_paye),
        caissePaye: r.caisse_paye || '',
        payePar: r.paye_par || '',
        payeLe: r.paye_le ? new Date(r.paye_le).toISOString() : undefined,
      };
    }).filter((d) => d.id !== 'DRV-GLOBAL-0' && d.id !== 'DRV-GLOBAL-1' && d.tr !== '0');

    // Transactions for current view:
    // - Supervisor & Admin get all transactions across all caisses
    // - Individual Caisse (CRNU, CRSF, CRTN) gets its own active transactions
    const transactions = isSupervisorOrAdmin
      ? allTransactions
      : allTransactions.filter((t) => t.accountId === session.id);

    // 3. Build real-time Caisse Live Summary for CRNU, CRSF, CRTN
    const cashierRows = allCashierRows(cashierAccounts);
    const cashierIds = cashierRows.map((a) => a.id);
    const historyTotalsMap = new Map<
      string,
      { nb_clotures: number; total_cloture: number; total_coupures: number; total_ver: number }
    >();
    const addHistoryTotals = (rows: any[]) => {
      for (const row of rows) {
        const prev = historyTotalsMap.get(row.account_id) || {
          nb_clotures: 0,
          total_cloture: 0,
          total_coupures: 0,
          total_ver: 0,
        };
        prev.nb_clotures += parseInt(row.nb_clotures, 10) || 0;
        prev.total_cloture += parseFloat(row.total_cloture) || 0;
        prev.total_coupures += parseFloat(row.total_coupures) || 0;
        prev.total_ver += parseFloat(row.total_ver) || 0;
        historyTotalsMap.set(row.account_id, prev);
      }
    };

    if (cashierIds.length > 0) {
      const historyTotalsRes = await mainPool.query(
        `SELECT account_id,
                COUNT(*) AS nb_clotures,
                COALESCE(SUM(tt_physique), 0) AS total_cloture,
                COALESCE(SUM(total_coupures), 0) AS total_coupures,
                COALESCE(SUM(ver), 0) AS total_ver
         FROM caisse_billetterie_history
         WHERE account_id = ANY($1::text[])
           AND COALESCE(notes, '') NOT ILIKE 'Passation%'
           AND id NOT LIKE 'pv-%'
         GROUP BY account_id`,
        [cashierIds]
      );
      addHistoryTotals(historyTotalsRes.rows);
    }

    for (const acc of cashierRows) {
      if (isMainPoolUrl(acc.custom_db_url)) continue;
      try {
        const extraHist = await getPool(acc.custom_db_url || undefined).query(
          `SELECT account_id,
                  COUNT(*) AS nb_clotures,
                  COALESCE(SUM(tt_physique), 0) AS total_cloture,
                  COALESCE(SUM(total_coupures), 0) AS total_coupures,
                  COALESCE(SUM(ver), 0) AS total_ver
           FROM caisse_billetterie_history
           WHERE account_id = $1
             AND COALESCE(notes, '') NOT ILIKE 'Passation%'
             AND id NOT LIKE 'pv-%'
           GROUP BY account_id`,
          [acc.id]
        );
        addHistoryTotals(extraHist.rows);
      } catch (err) {
        console.error(`Lecture clôtures ${acc.username} (base dédiée) :`, err);
      }
    }

    const orderedCaisses: Array<{ code: CashierCode; name: string; user: string }> = [
      { code: 'CRNU', name: 'Caisse CRNU', user: 'crnu' },
      { code: 'CRSF', name: 'Caisse CRSF', user: 'crsf' },
      { code: 'CRTN', name: 'Caisse CRTN', user: 'crtn' },
    ];

    const caissesSummary: CaisseLiveSummary[] = orderedCaisses.map((item) => {
      const dbAccs = cashierAccounts.get(item.code) || [];
      const caisseTxns = allTransactions.filter((t) => belongsToCaisse(t, dbAccs, item.code));
      const montantActuel = caisseTxns.reduce((sum, t) => sum + t.tPayer, 0);
      const versement = caisseTxns.reduce((sum, t) => sum + t.versement, 0);
      const mtEspece = Math.round((montantActuel - versement) * 1000) / 1000;
      const recetteAttendue = caisseTxns.reduce((sum, t) => sum + t.recette, 0);
      const ecart = Math.round((montantActuel - recetteAttendue) * 1000) / 1000;

      const hist = dbAccs.reduce(
        (acc, row) => {
          const h = historyTotalsMap.get(row.id);
          if (!h) return acc;
          return {
            nb_clotures: acc.nb_clotures + h.nb_clotures,
            total_cloture: acc.total_cloture + h.total_cloture,
            total_coupures: acc.total_coupures + h.total_coupures,
            total_ver: acc.total_ver + h.total_ver,
          };
        },
        { nb_clotures: 0, total_cloture: 0, total_coupures: 0, total_ver: 0 }
      );

      const latest = dbAccs.reduce<(typeof dbAccs)[number] | undefined>((best, row) => {
        if (!best) return row;
        const a = row.updated_at ? new Date(row.updated_at).getTime() : 0;
        const b = best.updated_at ? new Date(best.updated_at).getTime() : 0;
        return a > b ? row : best;
      }, undefined);

      return {
        accountId: latest?.id || `acc-${item.code.toLowerCase()}`,
        caisseCode: item.code,
        displayName: item.name,
        username: dbAccs.length ? dbAccs.map((a) => a.username).join(', ') : item.user,
        isBlocked: dbAccs.length > 0 && dbAccs.every((a) => a.is_blocked),
        forceLogoutAt: latest?.force_logout_at
          ? new Date(latest.force_logout_at).toISOString()
          : null,
        updatedAt: latest?.updated_at ? new Date(latest.updated_at).toISOString() : null,
        montantActuel: Math.round(montantActuel * 1000) / 1000,
        mtEspece: Math.round(mtEspece * 1000) / 1000,
        versement: Math.round(versement * 1000) / 1000,
        recetteAttendue: Math.round(recetteAttendue * 1000) / 1000,
        ecart,
        nbTransactions: caisseTxns.length,
        totalCloture: hist.total_cloture,
        totalClotureEspece: hist.total_coupures,
        totalClotureVersement: hist.total_ver,
        nbClotures: hist.nb_clotures,
      };
    });

    // 4. Fetch billetterie for this account
    const billRes = await targetPool.query(
      'SELECT items, srf_moins, ver, piece_depense, note_versement, recette_theorique FROM caisse_billetterie WHERE account_id = $1',
      [session.id]
    );
    let billetterie = null;
    if (billRes.rows.length > 0) {
      const b = billRes.rows[0];
      billetterie = {
        items: b.items as BilletterieItem[],
        srfMoins: parseFloat(b.srf_moins) || 0,
        pieceDepense: parseFloat(b.piece_depense) || 0,
        noteVersement: b.note_versement || '',
        ver: parseFloat(b.ver) || 0,
        recetteTheorique: parseFloat(b.recette_theorique) || 0,
      };
    }

    // 5. Fetch desk state for this account
    const deskRes = await targetPool.query(
      'SELECT desk_rows, desk_recette, desk_versement, desk_tr_input, selected_driver_id FROM caisse_desk_state WHERE account_id = $1',
      [session.id]
    );
    let deskState = null;
    if (deskRes.rows.length > 0) {
      const d = deskRes.rows[0];
      const rows = Array.isArray(d.desk_rows) ? d.desk_rows : [];
      deskState = {
        deskRows: rows,
        deskRecette: parseFloat(d.desk_recette) || 0,
        deskVersement: parseFloat(d.desk_versement) || 0,
        deskTrInput: d.desk_tr_input || '',
        selectedDriverId: d.selected_driver_id || null,
      };
      if (rows.length === 0) deskState = null;
    }

    // Bordereaux déjà clôturés depuis 12:30. Minuit ne les retire pas.
    let cycleBordereaux = 0;
    if (!isSupervisorOrAdmin) {
      const startMs = currentShiftStartMs();
      const historyPools = [targetPool];
      if (account.custom_db_url && !isMainPoolUrl(account.custom_db_url)) {
        historyPools.push(mainPool);
      }
      const seen = new Set<string>();
      for (const pool of historyPools) {
        const rows = await fetchHistoryFromPool(pool, session.id);
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          if (String(row.notes || '').startsWith('Passation')) continue;
          const when = new Date(row.date_cloture).getTime();
          if (when >= startMs) cycleBordereaux += parseFloat(row.recette_theorique) || 0;
        }
      }
      cycleBordereaux = Math.round(cycleBordereaux * 1000) / 1000;
    }

    const shiftMs = currentShiftStartMs();
    const fleetPaidMap = new Map<string, FleetPayment>();
    const upsertPaid = (entry: FleetPayment) => {
      const tr = cleanScannerTr(entry.tr).toUpperCase();
      if (!tr) return;
      const prev = fleetPaidMap.get(tr);
      if (prev && new Date(prev.date).getTime() >= new Date(entry.date).getTime()) return;
      fleetPaidMap.set(tr, { ...entry, tr });
    };
    for (const t of allTransactions) {
      if (!t?.date || new Date(t.date).getTime() < shiftMs) continue;
      const raw = t.rawData && typeof t.rawData === 'object' ? t.rawData : {};
      upsertPaid({
        tr: t.codeChauffeur || '',
        caisseCode: t.caisseCode || '',
        operatorUsername: t.operatorUsername || raw.operatorUsername || '',
        operatorName:
          raw.operatorDisplayName || t.operatorUsername || raw.operatorUsername || '',
        date: t.date,
      });
    }
    for (const d of drivers) {
      if (!d.payeLe || new Date(d.payeLe).getTime() < shiftMs) continue;
      upsertPaid({
        tr: d.tr,
        caisseCode: d.caissePaye || '',
        operatorUsername: d.payePar || '',
        operatorName: d.payePar || '',
        date: d.payeLe,
      });
    }

    const caisseCode = String(account.caisse_code || '').toUpperCase();
    const isDeskCashier = account.role === 'cashier' && isCaisseCode(caisseCode);
    let passation = null;
    let passationEvents: any[] = [];
    if (isDeskCashier || account.role === 'admin' || account.role === 'superviseur') {
      if (isDeskCashier) passation = await readHandover(caisseCode);
      passationEvents = await listHandoverEvents(isDeskCashier ? caisseCode : null);
    }

    return NextResponse.json({
      success: true,
      data: {
        drivers,
        transactions,
        allTransactions: isSupervisorOrAdmin ? allTransactions : transactions,
        fleetPaidToday: Array.from(fleetPaidMap.values()),
        caissesSummary: isSupervisorOrAdmin ? caissesSummary : [],
        billetterie,
        deskState,
        cycleBordereaux,
        passation,
        passationEvents,
      },
    });
  } catch (error: any) {
    console.error('Fetch caisse data error:', error);
    return NextResponse.json(
      { error: error?.message || 'Erreur lors du chargement des données' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureDefaultAccountsAndSeed();
    const session = await getSessionUser();
    if (!session) {
      return NextResponse.json({ error: 'Non authentifié' }, { status: 401 });
    }

    const mainPool = getPool();
    const accRes = await mainPool.query(
      'SELECT id, role, display_name, caisse_code, is_blocked, force_logout_at, custom_db_url FROM caisse_accounts WHERE id = $1',
      [session.id]
    );

    if (accRes.rows.length === 0) {
      return NextResponse.json({ error: 'Compte introuvable' }, { status: 404 });
    }

    const account = accRes.rows[0];

    // Consultation-only check for Superviseur
    if (account.role === 'superviseur') {
      return NextResponse.json(
        { error: 'Compte Superviseur en mode consultation uniquement.' },
        { status: 403 }
      );
    }

    // Block check for cashiers
    if (account.is_blocked && account.role !== 'admin') {
      return NextResponse.json(
        {
          error: `Opération refusée : Votre caisse (${account.display_name}) est bloquée par le Superviseur.`,
          reason: 'blocked',
        },
        { status: 403 }
      );
    }

    const passationBlock = await assertCrnuHolder(account, req);
    if (passationBlock) return passationBlock;

    const body = await req.json();
    const { drivers, transactions, billetterie, deskState, clearAllHistory } = body;

    const targetPool = account.custom_db_url ? getPool(account.custom_db_url) : mainPool;

    if (clearAllHistory) {
      await mainPool.query('DELETE FROM caisse_drivers');
      await mainPool.query('DELETE FROM caisse_transactions');
      await mainPool.query("UPDATE caisse_desk_state SET selected_driver_id = NULL, desk_tr_input = ''");
      return NextResponse.json({ success: true, message: 'Tous les chauffeurs et historiques ont été supprimés' });
    }

    // Une suppression de chauffeur n'est acceptée que si l'écran le demande
    // explicitement. Une sauvegarde de caisse ou une clôture ne retire personne.
    if (Array.isArray(body.removedDriverIds)) {
      const removedIds = body.removedDriverIds
        .map((id: unknown) => String(id || '').trim())
        .filter(Boolean);
      if (removedIds.length > 0) {
        await mainPool.query(
          'DELETE FROM caisse_drivers WHERE account_id = $1 AND id = ANY($2::text[])',
          [GLOBAL_FLEET_ACCOUNT_ID, removedIds]
        );
      }
    }

    // 1. Save shared global drivers if provided. Upsert only: never delete the rest.
    if (Array.isArray(drivers) && drivers.length > 0) {
      const realDrivers = drivers.filter(
        (d) => d.id !== 'DRV-GLOBAL-0' && d.id !== 'DRV-GLOBAL-1' && d.id
      );

      for (const d of realDrivers) {
        await mainPool.query(
          `INSERT INTO caisse_drivers (id, account_id, nom, tr, statut, date_derniere, reclamation, caisses_dues, programme_jour, circuit_actuel, serie, sous_serie, montant_bordereau, programme_historique, programme_date, jour_paye, caisse_paye, paye_par, paye_le, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, CURRENT_TIMESTAMP)
           ON CONFLICT (account_id, id) DO UPDATE SET
             nom = EXCLUDED.nom,
             tr = EXCLUDED.tr,
             statut = EXCLUDED.statut,
             date_derniere = EXCLUDED.date_derniere,
             reclamation = EXCLUDED.reclamation,
             caisses_dues = EXCLUDED.caisses_dues,
             programme_jour = EXCLUDED.programme_jour,
             circuit_actuel = EXCLUDED.circuit_actuel,
             serie = EXCLUDED.serie,
             sous_serie = EXCLUDED.sous_serie,
             montant_bordereau = EXCLUDED.montant_bordereau,
             programme_historique = EXCLUDED.programme_historique,
             programme_date = EXCLUDED.programme_date,
             jour_paye = EXCLUDED.jour_paye,
             caisse_paye = EXCLUDED.caisse_paye,
             paye_par = EXCLUDED.paye_par,
             paye_le = EXCLUDED.paye_le,
             updated_at = CURRENT_TIMESTAMP`,
          [
            d.id,
            GLOBAL_FLEET_ACCOUNT_ID,
            d.nom,
            d.tr,
            d.statut,
            d.dateDerniere || new Date().toISOString(),
            d.reclamation || '',
            d.caissesDues || 0,
            d.programmeJour || '',
            d.circuitActuel || '',
            d.serie || '',
            d.sousSerie || '',
            d.montantBordereau || 0,
            JSON.stringify(Array.isArray(d.programmeHistorique) ? d.programmeHistorique : []),
            d.programmeDate || null,
            Boolean(d.jourPaye),
            (d.caissePaye || '').toUpperCase(),
            d.payePar || '',
            d.payeLe || null,
          ]
        );
      }
    }

    // 2. Save transactions for this caisse account (main + dedicated DB if any)
    if (Array.isArray(transactions)) {
      const txnIds = transactions.map((t) => t.id).filter(Boolean);
      const txnPools = [targetPool];
      if (account.custom_db_url && targetPool !== mainPool) {
        txnPools.push(mainPool);
      }

      for (const pool of txnPools) {
        if (txnIds.length === 0) {
          await pool.query('DELETE FROM caisse_transactions WHERE account_id = $1', [session.id]);
        } else {
          await pool.query(
            'DELETE FROM caisse_transactions WHERE account_id = $1 AND NOT (id = ANY($2::text[]))',
            [session.id, txnIds]
          );
        }
      }

      const storedRes = await targetPool.query(
        'SELECT id, raw_data FROM caisse_transactions WHERE account_id = $1',
        [session.id]
      );
      const storedById = new Map<string, Record<string, unknown>>();
      for (const row of storedRes.rows) {
        const raw = row.raw_data && typeof row.raw_data === 'object' ? row.raw_data : {};
        storedById.set(String(row.id), raw);
      }

      for (const t of transactions) {
        if (t.accountId && t.accountId !== session.id) continue;
        const txnDate = t.date || new Date().toISOString();
        const incoming = t.rawData && typeof t.rawData === 'object' ? t.rawData : {};
        const stored = storedById.get(String(t.id)) || {};
        const keptUser = String(stored.operatorUsername || '').trim();
        const keptName = String(stored.operatorDisplayName || '').trim();
        const operatorUsername =
          keptUser || String(incoming.operatorUsername || t.operatorUsername || '').trim() || session.username;
        const operatorDisplayName =
          keptName ||
          String(incoming.operatorDisplayName || '').trim() ||
          (keptUser ? keptUser : account.display_name || session.username);
        const operatorCaisse =
          String(stored.operatorCaisse || incoming.operatorCaisse || '').trim() || account.caisse_code || '';
        const txnParams = [
          t.id,
          session.id,
          txnDate,
          t.codeChauffeur,
          t.nomChauffeur,
          t.recette,
          t.tPayer,
          t.resAPayer,
          t.versement,
            t.status,
            JSON.stringify({
              ...incoming,
              operatorUsername,
              operatorDisplayName,
              operatorCaisse,
            }),
        ];
        const upsertSql = `INSERT INTO caisse_transactions (id, account_id, date, code_chauffeur, nom_chauffeur, recette, t_payer, res_a_payer, versement, status, raw_data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (account_id, id) DO UPDATE SET
             date = EXCLUDED.date,
             code_chauffeur = EXCLUDED.code_chauffeur,
             nom_chauffeur = EXCLUDED.nom_chauffeur,
             recette = EXCLUDED.recette,
             t_payer = EXCLUDED.t_payer,
             res_a_payer = EXCLUDED.res_a_payer,
             versement = EXCLUDED.versement,
             status = EXCLUDED.status,
             raw_data = EXCLUDED.raw_data`;
        for (const pool of txnPools) {
          await pool.query(upsertSql, txnParams);
        }

      }
      await logAudit(
        mainPool,
        { id: session.id, username: session.username, caisseCode: account.caisse_code },
        'journal_save',
        { count: transactions.length, caisse: account.caisse_code, user: session.username },
        account.caisse_code
      );
    }

    // 3. Save billetterie if present
    if (billetterie && Array.isArray(billetterie.items)) {
      await targetPool.query(
        `INSERT INTO caisse_billetterie (account_id, items, srf_moins, ver, piece_depense, note_versement, recette_theorique, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
         ON CONFLICT (account_id) DO UPDATE SET
           items = EXCLUDED.items,
           srf_moins = EXCLUDED.srf_moins,
           ver = EXCLUDED.ver,
           piece_depense = EXCLUDED.piece_depense,
           note_versement = EXCLUDED.note_versement,
           recette_theorique = EXCLUDED.recette_theorique,
           updated_at = CURRENT_TIMESTAMP`,
        [
          session.id,
          JSON.stringify(billetterie.items),
          billetterie.srfMoins || 0,
          billetterie.ver || 0,
          billetterie.pieceDepense || 0,
          billetterie.noteVersement || '',
          billetterie.recetteTheorique || 0,
        ]
      );
    }

    // 4. Save desk state if present
    if (deskState && Array.isArray(deskState.deskRows)) {
      await targetPool.query(
        `INSERT INTO caisse_desk_state (account_id, desk_rows, desk_recette, desk_versement, desk_tr_input, selected_driver_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
         ON CONFLICT (account_id) DO UPDATE SET
           desk_rows = EXCLUDED.desk_rows,
           desk_recette = EXCLUDED.desk_recette,
           desk_versement = EXCLUDED.desk_versement,
           desk_tr_input = EXCLUDED.desk_tr_input,
           selected_driver_id = EXCLUDED.selected_driver_id,
           updated_at = CURRENT_TIMESTAMP`,
        [
          session.id,
          JSON.stringify(deskState.deskRows),
          deskState.deskRecette || 0,
          deskState.deskVersement || 0,
          deskState.deskTrInput || '',
          deskState.selectedDriverId || null,
        ]
      );
    }

    return NextResponse.json({ success: true, message: 'Données synchronisées avec succès' });
  } catch (error: any) {
    console.error('Save caisse data error:', error);
    return NextResponse.json(
      { error: error?.message || 'Erreur lors de la sauvegarde des données' },
      { status: 500 }
    );
  }
}
