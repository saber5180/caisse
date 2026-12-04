import { NextResponse } from 'next/server';
import { getPool } from './db';
import {
  CrnuPassationEvent,
  CrnuPassationState,
  HandoverAccount,
  isCaisseCode,
} from './crnu-operators';

const EMPTY: CrnuPassationState = {
  caisseCode: '',
  holderId: '',
  holderName: '',
  pendingToId: '',
  pendingToName: '',
  pendingFromId: '',
  pendingFromName: '',
  pendingAt: null,
  ttPhysique: 0,
  ecartReste: 0,
  accounts: [],
};

function accountName(row: { display_name?: string; username?: string }): string {
  return String(row.display_name || row.username || '').trim();
}

export async function listCaisseAccounts(caisseCode: string): Promise<HandoverAccount[]> {
  const res = await getPool().query(
    `SELECT id, username, display_name
     FROM caisse_accounts
     WHERE role = 'cashier' AND UPPER(caisse_code) = $1
     ORDER BY created_at ASC NULLS LAST, id ASC`,
    [caisseCode.toUpperCase()]
  );
  return res.rows.map((row) => ({
    id: row.id,
    name: accountName(row) || row.username,
  }));
}

export async function readHandover(caisseCode: string): Promise<CrnuPassationState> {
  const code = caisseCode.toUpperCase();
  if (!isCaisseCode(code)) return { ...EMPTY };
  const accounts = await listCaisseAccounts(code);
  const first = accounts[0];
  if (!first) return { ...EMPTY, caisseCode: code };

  const pool = getPool();
  await pool.query(
    `INSERT INTO caisse_shift_handover (caisse_code, holder_id, holder_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (caisse_code) DO NOTHING`,
    [code, first.id, first.name]
  );
  const res = await pool.query(`SELECT * FROM caisse_shift_handover WHERE caisse_code = $1`, [code]);
  const row = res.rows[0];
  let holderId = String(row?.holder_id || '');
  let holderName = String(row?.holder_name || '');
  const known = accounts.find((account) => account.id === holderId);
  if (!known) {
    holderId = first.id;
    holderName = first.name;
    if (!row?.pending_to_id) {
      await pool.query(
        `UPDATE caisse_shift_handover
         SET holder_id = $2, holder_name = $3, updated_at = CURRENT_TIMESTAMP
         WHERE caisse_code = $1`,
        [code, holderId, holderName]
      );
    }
  } else {
    holderName = known.name;
  }

  const pendingTo = accounts.find((account) => account.id === row?.pending_to_id);
  const pendingFrom = accounts.find((account) => account.id === row?.pending_from_id);

  return {
    caisseCode: code,
    holderId,
    holderName,
    pendingToId: pendingTo?.id || '',
    pendingToName: pendingTo?.name || '',
    pendingFromId: pendingFrom?.id || '',
    pendingFromName: pendingFrom?.name || '',
    pendingAt: row?.pending_at ? new Date(row.pending_at).toISOString() : null,
    ttPhysique: parseFloat(row?.tt_physique) || 0,
    ecartReste: parseFloat(row?.ecart_reste) || 0,
    accounts,
  };
}

export async function listHandoverEvents(caisseCode?: string | null): Promise<CrnuPassationEvent[]> {
  const pool = getPool();
  const res = caisseCode
    ? await pool.query(
        `SELECT id, caisse_code, kind, from_op, to_op, tt_physique, ecart_reste, created_at
         FROM caisse_passation_log
         WHERE UPPER(caisse_code) = $1
         ORDER BY created_at DESC
         LIMIT 80`,
        [caisseCode.toUpperCase()]
      )
    : await pool.query(
        `SELECT id, caisse_code, kind, from_op, to_op, tt_physique, ecart_reste, created_at
         FROM caisse_passation_log
         WHERE caisse_code <> ''
         ORDER BY created_at DESC
         LIMIT 80`
      );
  return res.rows.map((row) => ({
    id: row.id,
    caisseCode: String(row.caisse_code || '').toUpperCase(),
    kind: row.kind === 'RECEPTION' ? 'RECEPTION' : 'TRANSFERT',
    fromOp: row.from_op || '',
    toOp: row.to_op || '',
    ttPhysique: parseFloat(row.tt_physique) || 0,
    ecartReste: parseFloat(row.ecart_reste) || 0,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  }));
}

/** Refuse l'écriture si un autre compte de la même caisse détient la journée. */
export async function assertCrnuHolder(
  account: {
    id: string;
    role?: string;
    caisse_code?: string | null;
  },
  _req?: unknown
): Promise<NextResponse | null> {
  if (account.role !== 'cashier') return null;
  const code = String(account.caisse_code || '').toUpperCase();
  if (!isCaisseCode(code)) return null;
  const state = await readHandover(code);
  if (state.accounts.length < 2) return null;
  if (state.pendingToId || state.holderId !== account.id) {
    const who = state.pendingToName || state.holderName || 'un autre compte';
    return NextResponse.json(
      {
        error: state.pendingToId
          ? `Caisse en attente de réception par ${state.pendingToName}.`
          : `Caisse détenue par ${who}.`,
        reason: 'passation',
      },
      { status: 403 }
    );
  }
  return null;
}
