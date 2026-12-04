export const CAISSE_CODES = ['CRNU', 'CRSF', 'CRTN'] as const;

export type CaisseCode = (typeof CAISSE_CODES)[number];

export interface HandoverAccount {
  id: string;
  name: string;
}

export interface CrnuPassationState {
  caisseCode: string;
  holderId: string;
  holderName: string;
  pendingToId: string;
  pendingToName: string;
  pendingFromId: string;
  pendingFromName: string;
  pendingAt: string | null;
  ttPhysique: number;
  ecartReste: number;
  accounts: HandoverAccount[];
}

export interface CrnuPassationEvent {
  id: string;
  caisseCode: string;
  kind: 'TRANSFERT' | 'RECEPTION';
  fromOp: string;
  toOp: string;
  ttPhysique: number;
  ecartReste: number;
  createdAt: string;
}

export function isCaisseCode(value?: string | null): value is CaisseCode {
  return (CAISSE_CODES as readonly string[]).includes(String(value || '').toUpperCase());
}

export function isDeskCashier(user: { role?: string; caisseCode?: string } | null | undefined): boolean {
  if (!user || user.role === 'admin' || user.role === 'superviseur') return false;
  return isCaisseCode(user.caisseCode);
}

/** Plusieurs comptes sur la même caisse : un seul voit et modifie, les autres attendent la réception. */
export function caisseAccessLocked(
  user: { id?: string; role?: string; caisseCode?: string } | null | undefined,
  passation: CrnuPassationState | null | undefined
): boolean {
  if (!isDeskCashier(user) || !passation || !user?.id) return false;
  if (passation.accounts.length < 2) return false;
  if (passation.pendingToId) return true;
  return passation.holderId !== user.id;
}
