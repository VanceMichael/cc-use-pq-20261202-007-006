import type { Dossier } from './evidence.js';

export type Minute = number;
export type TravelMode = 'walk' | 'assisted';
export type Purpose = 'survey' | 'inspection';
export type Role = 'dispatcher' | 'custodian' | 'escort' | 'crew';
export type Status = 'held' | 'issued' | 'active' | 'suspended' | 'expired' | 'cancelled' | 'completed';

export interface Interval {
  start: Minute;
  end: Minute;
}

export interface Post {
  id: string;
  label: string;
  allowWait: boolean;
}

export interface Reach {
  id: string;
  from: string;
  to: string;
  custodian: string;
  duration: number;
  capacity: number;
  assisted: boolean;
  purposes: Purpose[];
  openings: Interval[];
}

export interface Escort {
  id: string;
  principals: string[];
  reaches: string[];
  modes: TravelMode[];
  availability: Interval[];
  maximumParty: number;
}

export interface Principal {
  id: string;
  role: Role;
}

export interface Catalog {
  id: string;
  posts: Post[];
  reaches: Reach[];
  escorts: Escort[];
  principals: Principal[];
}

export interface Request {
  id: string;
  owner: string;
  party: number;
  mode: TravelMode;
  purpose: Purpose;
  from: string;
  to: string;
  earliest: Minute;
  deadline: Minute;
  milestones: string[];
}

export interface Leg extends Interval {
  reach: string;
  from: string;
  to: string;
}

export interface Itinerary {
  catalog: string;
  escort: string;
  start: Minute;
  end: Minute;
  legs: Leg[];
}

export interface Closure extends Interval {
  id: string;
  reach: string;
  reason: string;
  announcedAt: Minute;
  by: string;
  liftedAt?: Minute;
  liftedBy?: string;
}

export interface PermitReceipt {
  revision: number;
  issuedAt: Minute;
  by: string;
  digest: string;
  confirmedBy: string[];
}

export type BranchStatus = 'reserved' | 'released' | 'chosen';

export interface BranchState {
  id: string;
  condition: string;
  primary: boolean;
  plan: Itinerary;
  requiredConfirmers: string[];
  confirmations: Record<string, Minute>;
  blockingClosures: string[];
  status: BranchStatus;
}

export interface Selection {
  branch: string;
  condition: string;
  at: Minute;
  by: string;
  evidence: string;
  reason: string;
  notice?: string;
}

export interface Entry {
  leg: number;
  at: Minute;
  by: string;
}

export interface Crossing extends Entry {
  leftAt: Minute;
  leftBy: string;
  disposition: 'normal' | 'closed-while-inside';
}

export interface Travel {
  cursor: number;
  checkedInAt?: Minute;
  inside?: Entry;
  crossings: Crossing[];
  lastAt?: Minute;
  finishedAt?: Minute;
}

export interface Case {
  request: Request;
  phase: Status;
  revision: number;
  plan: Itinerary;
  holdUntil: Minute;
  receipt?: PermitReceipt;
  superseded: PermitReceipt[];
  requiredConfirmers: string[];
  confirmations: Record<string, Minute>;
  suspensions: string[];
  travel: Travel;
  changedAt: Minute;
  endReason?: string;
  branches?: BranchState[];
  selection?: Selection;
}

export interface Delivery {
  id: number;
  recipient: string;
  case: string;
  kind: string;
  revision: number;
  detail: string;
  queuedAt: Minute;
  acceptedAt?: Minute;
}

export interface ArchiveLine {
  number: number;
  at: Minute;
  case?: string;
  actor: string;
  type: string;
  revision?: number;
  data?: unknown;
}

export interface State {
  version: number;
  catalog: Catalog;
  lastAt: Minute;
  cases: Case[];
  closures: Closure[];
  outbox: Delivery[];
  history: ArchiveLine[];
  dossier: Dossier;
}

export const live: ReadonlySet<Status> = new Set(['held', 'issued', 'active']);
export const terminal: ReadonlySet<Status> = new Set(['expired', 'cancelled', 'completed']);
export const maximumPlanMinutes = 360;
export const maximumParty = 40;
export const maximumTime = 100_000_000;

export function overlaps(a: Interval, b: Interval) {
  return a.start < b.end && b.start < a.end;
}

export function encloses(outer: Interval, part: Interval) {
  return outer.start <= part.start && outer.end >= part.end;
}

export function pointIn(interval: Interval, minute: Minute) {
  return interval.start <= minute && minute < interval.end;
}

export class DomainError extends Error {
  constructor(public readonly code: string, detail: string, public readonly status = 422) {
    super(detail);
    this.name = 'DomainError';
  }
}

export function requireCondition(condition: unknown, code: string, detail: string, status = 422): asserts condition {
  if (!condition) throw new DomainError(code, detail, status);
}

export function ordinal(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function initialState(catalog: Catalog): State {
  return { version: 0, catalog, lastAt: 0, cases: [], closures: [], history: [], outbox: [], dossier: { observations: [], reviews: [], closeouts: [] } };
}

export function findCase(state: State, id: string): Case {
  const record = state.cases.find(value => value.request.id === id);
  requireCondition(record, 'missing-case', '找不到该踏勘申请', 404);
  return record;
}

export function findReach(catalog: Catalog, id: string): Reach {
  const reach = catalog.reaches.find(value => value.id === id);
  requireCondition(reach, 'missing-reach', '找不到该通行段', 404);
  return reach;
}

export function principal(catalog: Catalog, id: string): Principal {
  const found = catalog.principals.find(value => value.id === id);
  requireCondition(found, 'unknown-actor', '该人员未登记', 403);
  return found;
}

export function canRead(record: Case, catalog: Catalog, actor: string) {
  const who = principal(catalog, actor);
  if (who.role === 'dispatcher' || record.request.owner === actor) return true;
  if (record.requiredConfirmers.includes(actor)) return true;
  if (isForked(record)) {
    if (record.branches.some(branch => branch.requiredConfirmers.includes(actor))) return true;
    return record.branches.some(branch =>
      catalog.escorts.find(item => item.id === branch.plan.escort)?.principals.includes(actor) === true);
  }
  const escort = catalog.escorts.find(item => item.id === record.plan.escort);
  return escort?.principals.includes(actor) === true;
}

export function getClosure(state: State, id: string) {
  const row = state.closures.find(item => item.id === id);
  requireCondition(row, 'missing-closure', '找不到该封闭通知', 404);
  return row;
}

export function isForked(record: Case): record is Case & { branches: BranchState[] } {
  return record.branches !== undefined && record.branches.length > 0;
}

export function findBranch(record: Case, branchId: string): BranchState {
  const branch = record.branches?.find(item => item.id === branchId);
  requireCondition(branch, 'missing-branch', '该许可没有这个分支', 404);
  return branch;
}

export function liveBranches(record: Case & { branches: BranchState[] }): BranchState[] {
  return record.branches.filter(branch => branch.status === 'reserved' || branch.status === 'chosen');
}

export function mergeIntervals(parts: Interval[]): Interval[] {
  const ordered = [...parts].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const part of ordered) {
    const last = merged.at(-1);
    if (last && part.start <= last.end) last.end = Math.max(last.end, part.end);
    else merged.push({ start: part.start, end: part.end });
  }
  return merged;
}
