import { array, choose, fields, id, int, obj, string, unique } from './input.js';
import { requireCondition } from './model.js';

export type ObservationKind = 'condition' | 'access' | 'marker';
export type FindingSeverity = 'routine' | 'follow-up' | 'urgent';

export interface EvidenceRef {
  label: string;
  sha256: string;
  media: 'image' | 'note' | 'diagram';
}

export interface Observation {
  id: string;
  case: string;
  revision: number;
  post: string;
  visit: number;
  category: ObservationKind;
  severity: FindingSeverity;
  note: string;
  refs: EvidenceRef[];
  author: string;
  at: number;
}

export interface Review {
  observation: string;
  result: 'accept' | 'return';
  note: string;
  by: string;
  at: number;
}

export interface Closeout {
  case: string;
  revision: number;
  permit: string;
  parties: number;
  outcome: 'complete' | 'partial';
  visited: string[];
  openFindings: string[];
  observations: string[];
  reviewDigest: string;
  issueDigest: string;
  issuedAt: number;
  issuedBy: string;
}

export interface Dossier {
  observations: Observation[];
  reviews: Review[];
  closeouts: Closeout[];
}

function evidence(raw: unknown, path: string): EvidenceRef {
  const item = obj(raw, path);
  fields(item, ['label', 'sha256', 'media'], path);
  const digest = string(item.sha256, path + '.sha256', 64, 64);
  requireCondition(/^[a-f0-9]{64}$/.test(digest), 'invalid-digest', path + ' 未提供合格的材料指纹', 400);
  return {
    sha256: digest,
    label: string(item.label, path + '.label', 1, 100),
    media: choose(item.media, ['image', 'note', 'diagram'], path + '.media'),
  };
}

export function readObservation(raw: Record<string, unknown>, actor: string, at: number): Observation {
  fields(raw, ['case', 'revision', 'id', 'post', 'visit', 'category', 'severity', 'note', 'refs'], 'observation');
  return {
    id: id(raw.id, 'observation.id'),
    case: id(raw.case, 'observation.case'),
    revision: int(raw.revision, 'observation.revision', 1),
    post: id(raw.post, 'observation.post'),
    visit: int(raw.visit, 'observation.visit', 0, 360),
    category: choose(raw.category, ['condition', 'access', 'marker'], 'observation.category'),
    severity: choose(raw.severity, ['routine', 'follow-up', 'urgent'], 'observation.severity'),
    note: string(raw.note, 'observation.note', 3, 1500),
    refs: unique(array(raw.refs ?? [], 'observation.refs', 0, 12, evidence), item => item.sha256, 'observation.refs'),
    author: actor,
    at,
  };
}
