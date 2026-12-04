import { NextRequest, NextResponse } from 'next/server';
import { ensureDefaultAccountsAndSeed, getSessionUser } from '@/lib/auth';
import { getPool } from '@/lib/db';
import { listHandoverEvents, readHandover } from '@/lib/crnu-passation';
import { isCaisseCode } from '@/lib/crnu-operators';

export const dynamic = 'force-dynamic';

function round3(n: number): number {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function sheetTotals(items: any[], srfMoins: number, pieceDepense: number, ver: number, recette: number) {
  const list = Array.isArray(items) ? items : [];
  const totalCoupures = round3(
    list.reduce((sum, item) => sum + (Number(item?.nombre) || 0) * (Number(item?.valeur) || 0), 0)
  );
  const srfPieces = round3(
    list
      .filter((item) => !item?.isBillet && Number(item?.valeur) < 5)
      .reduce((sum, item) => sum + (Number(item?.nombre) || 0) * (Number(item?.valeur) || 0), 0)
  );
  const ttPhysique = round3(totalCoupures + srfMoins + pieceDepense + ver);
  const ecartReste = round3(ttPhysique - recette);
  return { totalCoupures, srfPieces, ttPhysique, ecartReste };
}

async function sessionAccount() {
  const session = await getSessionUser();
  if (!session) return { error: NextResponse.json({ error: 'Non authentifié' }, { status: 401 }) };
  const pool = getPool();
  const accRes = await pool.query(
    `SELECT id, username, display_name, role, caisse_code, custom_db_url
     FROM caisse_accounts WHERE id = $1`,
    [session.id]
  );
  if (accRes.rows.length === 0) {
    return { error: NextResponse.json({ error: 'Compte introuvable' }, { status: 404 }) };
  }
  return { account: accRes.rows[0], pool };
}

function poolFor(url?: string | null) {
  return url ? getPool(url) : getPool();
}

async function saveSheet(pool: ReturnType<typeof getPool>, accountId: string, sheet: any) {
  await pool.query(
    `INSERT INTO caisse_billetterie (account_id, items, srf_moins, ver, piece_depense, note_versement, recette_theorique, updated_at)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
     ON CONFLICT (account_id) DO UPDATE SET
       items = EXCLUDED.items,
       srf_moins = EXCLUDED.srf_moins,
       ver = EXCLUDED.ver,
       piece_depense = EXCLUDED.piece_depense,
       note_versement = EXCLUDED.note_versement,
       recette_theorique = EXCLUDED.recette_theorique,
       updated_at = CURRENT_TIMESTAMP`,
    [
      accountId,
      JSON.stringify(sheet.items || []),
      sheet.srfMoins,
      sheet.ver,
      sheet.pieceDepense,
      sheet.noteVersement,
      sheet.recetteTheorique,
    ]
  );
}

async function saveHistory(
  pool: ReturnType<typeof getPool>,
  accountId: string,
  historyId: string,
  sheet: any,
  totals: ReturnType<typeof sheetTotals>,
  who: string,
  notes: string
) {
  await pool.query(
    `INSERT INTO caisse_billetterie_history (
       id, account_id, date_cloture, total_coupures, srf_pieces, srf_moins, ver, piece_depense, note_versement,
       tt_physique, recette_theorique, ecart_reste, items, archived_transactions, caissier_nom, notes
     ) VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, '[]'::jsonb, $13, $14)`,
    [
      historyId,
      accountId,
      totals.totalCoupures,
      totals.srfPieces,
      sheet.srfMoins,
      sheet.ver,
      sheet.pieceDepense,
      sheet.noteVersement,
      totals.ttPhysique,
      sheet.recetteTheorique,
      totals.ecartReste,
      JSON.stringify(sheet.items || []),
      who,
      notes,
    ]
  );
}

async function moveOpenDesk(fromId: string, toId: string, fromUrl?: string | null, toUrl?: string | null) {
  const fromPool = poolFor(fromUrl);
  const toPool = poolFor(toUrl);
  const txns = await fromPool.query(
    `SELECT id, date, code_chauffeur, nom_chauffeur, recette, t_payer, res_a_payer, versement, status, raw_data, created_at
     FROM caisse_transactions WHERE account_id = $1`,
    [fromId]
  );
  for (const row of txns.rows) {
    await toPool.query(
      `INSERT INTO caisse_transactions (
         id, account_id, date, code_chauffeur, nom_chauffeur, recette, t_payer, res_a_payer, versement, status, raw_data, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (account_id, id) DO UPDATE SET
         date = EXCLUDED.date, code_chauffeur = EXCLUDED.code_chauffeur, nom_chauffeur = EXCLUDED.nom_chauffeur,
         recette = EXCLUDED.recette, t_payer = EXCLUDED.t_payer, res_a_payer = EXCLUDED.res_a_payer,
         versement = EXCLUDED.versement, status = EXCLUDED.status, raw_data = EXCLUDED.raw_data`,
      [
        row.id,
        toId,
        row.date,
        row.code_chauffeur,
        row.nom_chauffeur,
        row.recette,
        row.t_payer,
        row.res_a_payer,
        row.versement,
        row.status,
        row.raw_data,
        row.created_at,
      ]
    );
  }
  await fromPool.query('DELETE FROM caisse_transactions WHERE account_id = $1', [fromId]);

  const desk = await fromPool.query('SELECT * FROM caisse_desk_state WHERE account_id = $1', [fromId]);
  if (desk.rows[0]) {
    const d = desk.rows[0];
    await toPool.query(
      `INSERT INTO caisse_desk_state (account_id, desk_rows, desk_recette, desk_versement, desk_tr_input, selected_driver_id, updated_at)
       VALUES ($1, $2::jsonb, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (account_id) DO UPDATE SET
         desk_rows = EXCLUDED.desk_rows, desk_recette = EXCLUDED.desk_recette, desk_versement = EXCLUDED.desk_versement,
         desk_tr_input = EXCLUDED.desk_tr_input, selected_driver_id = EXCLUDED.selected_driver_id, updated_at = CURRENT_TIMESTAMP`,
      [toId, JSON.stringify(d.desk_rows || []), d.desk_recette, d.desk_versement, d.desk_tr_input || '', d.selected_driver_id]
    );
    await fromPool.query('DELETE FROM caisse_desk_state WHERE account_id = $1', [fromId]);
  }

  const hero = await fromPool.query('SELECT * FROM caisse_hero_state WHERE account_id = $1', [fromId]);
  if (hero.rows[0]) {
    const h = hero.rows[0];
    await toPool.query(
      `INSERT INTO caisse_hero_state (account_id, serie1, serie2, serie3, sous_serie, valeur, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, CURRENT_TIMESTAMP)
       ON CONFLICT (account_id) DO UPDATE SET
         serie1 = EXCLUDED.serie1, serie2 = EXCLUDED.serie2, serie3 = EXCLUDED.serie3,
         sous_serie = EXCLUDED.sous_serie, valeur = EXCLUDED.valeur, updated_at = CURRENT_TIMESTAMP`,
      [toId, h.serie1 || '', h.serie2 || '', h.serie3 || '', h.sous_serie || '', h.valeur || '']
    );
  }
}

export async function GET() {
  try {
    await ensureDefaultAccountsAndSeed();
    const ctx = await sessionAccount();
    if (ctx.error || !ctx.account) return ctx.error!;
    const code = String(ctx.account.caisse_code || '').toUpperCase();
    const isDesk = ctx.account.role === 'cashier' && isCaisseCode(code);
    const canRead = isDesk || ctx.account.role === 'admin' || ctx.account.role === 'superviseur';
    if (!canRead) return NextResponse.json({ success: true, passation: null, events: [] });
    const passation = isDesk ? await readHandover(code) : null;
    const events = await listHandoverEvents(isDesk ? code : null);
    return NextResponse.json({ success: true, passation, events });
  } catch (error: any) {
    console.error('Passation GET error:', error);
    return NextResponse.json({ error: error?.message || 'Erreur passation' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureDefaultAccountsAndSeed();
    const ctx = await sessionAccount();
    if (ctx.error || !ctx.account) return ctx.error!;
    const { account, pool } = ctx;
    const code = String(account.caisse_code || '').toUpperCase();
    if (account.role !== 'cashier' || !isCaisseCode(code)) {
      return NextResponse.json({ error: 'La passation concerne les comptes d’une caisse.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '');
    const current = await readHandover(code);
    const me = current.accounts.find((item) => item.id === account.id);
    if (!me) {
      return NextResponse.json({ error: 'Ce compte n’appartient pas à cette caisse.' }, { status: 403 });
    }
    const targetPool = poolFor(account.custom_db_url);

    const normalizeSheet = (snap: any) => {
      const items = Array.isArray(snap?.items) ? snap.items : [];
      const sheet = {
        items,
        srfMoins: round3(snap?.srfMoins),
        pieceDepense: round3(snap?.pieceDepense),
        ver: round3(snap?.ver),
        recetteTheorique: round3(snap?.recetteTheorique),
        noteVersement: String(snap?.noteVersement || '').slice(0, 240),
      };
      return { sheet, totals: sheetTotals(items, sheet.srfMoins, sheet.pieceDepense, sheet.ver, sheet.recetteTheorique) };
    };

    if (action === 'transfer') {
      if (current.accounts.length < 2) {
        return NextResponse.json({ error: 'Aucun autre compte sur cette caisse.' }, { status: 409 });
      }
      if (current.pendingToId) {
        return NextResponse.json(
          { error: `Un transfert est déjà en attente pour ${current.pendingToName}.` },
          { status: 409 }
        );
      }
      if (current.holderId !== account.id) {
        return NextResponse.json(
          { error: `Seul ${current.holderName}, en poste, peut transférer la caisse.` },
          { status: 403 }
        );
      }
      const target = current.accounts.find((item) => item.id === String(body.target || ''));
      if (!target || target.id === account.id) {
        return NextResponse.json({ error: 'Choisissez le compte qui prend la relève.' }, { status: 400 });
      }

      const { sheet, totals } = normalizeSheet(body.snapshot || {});
      const notes = `Passation — Transfert de caisse ${me.name} → ${target.name} (journée ouverte)`;
      const logId = `pas-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      await saveSheet(targetPool, account.id, sheet);
      await saveHistory(targetPool, account.id, `pv-${logId}`, sheet, totals, `${me.name} → ${target.name}`, notes);
      await pool.query(
        `INSERT INTO caisse_passation_log (id, account_id, caisse_code, kind, from_op, to_op, tt_physique, ecart_reste)
         VALUES ($1, $2, $3, 'TRANSFERT', $4, $5, $6, $7)`,
        [logId, account.id, code, me.name, target.name, totals.ttPhysique, totals.ecartReste]
      );
      await pool.query(
        `UPDATE caisse_shift_handover
         SET pending_to_id = $2, pending_to_name = $3, pending_from_id = $4, pending_from_name = $5,
             pending_at = CURRENT_TIMESTAMP, snapshot = $6::jsonb, tt_physique = $7, ecart_reste = $8,
             updated_at = CURRENT_TIMESTAMP
         WHERE caisse_code = $1`,
        [code, target.id, target.name, me.id, me.name, JSON.stringify({ ...sheet, ...totals }), totals.ttPhysique, totals.ecartReste]
      );
      return NextResponse.json({ success: true, passation: await readHandover(code), message: notes });
    }

    if (action === 'receive') {
      if (!current.pendingToId) {
        return NextResponse.json({ error: 'Aucun transfert en attente.' }, { status: 409 });
      }
      if (current.pendingToId !== account.id) {
        return NextResponse.json(
          { error: `La réception est réservée à ${current.pendingToName}.` },
          { status: 403 }
        );
      }
      const snapRes = await pool.query(
        'SELECT snapshot FROM caisse_shift_handover WHERE caisse_code = $1',
        [code]
      );
      const { sheet, totals } = normalizeSheet(snapRes.rows[0]?.snapshot || {});
      const fromId = current.pendingFromId;
      const fromName = current.pendingFromName || current.holderName;
      const fromRes = await pool.query('SELECT custom_db_url FROM caisse_accounts WHERE id = $1', [fromId]);
      await saveSheet(targetPool, account.id, sheet);
      if (fromId && fromId !== account.id) {
        await moveOpenDesk(fromId, account.id, fromRes.rows[0]?.custom_db_url, account.custom_db_url);
        const fromPool = poolFor(fromRes.rows[0]?.custom_db_url);
        await fromPool.query('DELETE FROM caisse_billetterie WHERE account_id = $1', [fromId]);
      }
      const notes = `Passation — Réception de caisse ${fromName} → ${me.name} (journée ouverte)`;
      const logId = `pas-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      await saveHistory(targetPool, account.id, `pv-${logId}`, sheet, totals, `${fromName} → ${me.name}`, notes);
      await pool.query(
        `INSERT INTO caisse_passation_log (id, account_id, caisse_code, kind, from_op, to_op, tt_physique, ecart_reste)
         VALUES ($1, $2, $3, 'RECEPTION', $4, $5, $6, $7)`,
        [logId, account.id, code, fromName, me.name, totals.ttPhysique, totals.ecartReste]
      );
      await pool.query(
        `UPDATE caisse_shift_handover
         SET holder_id = $2, holder_name = $3, pending_to_id = '', pending_to_name = '',
             pending_from_id = '', pending_from_name = '', pending_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE caisse_code = $1`,
        [code, me.id, me.name]
      );
      return NextResponse.json({
        success: true,
        passation: await readHandover(code),
        message: `${me.name} a pris la caisse. La journée reste ouverte.`,
      });
    }

    return NextResponse.json({ error: 'Action inconnue.' }, { status: 400 });
  } catch (error: any) {
    console.error('Passation POST error:', error);
    return NextResponse.json({ error: error?.message || 'Erreur passation' }, { status: 500 });
  }
}
