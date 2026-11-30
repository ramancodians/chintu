/**
 * Code-enforced rules for every proposed change. The model's own labels are a floor, never a ceiling: a change is
 * PROPOSED (owner approval) when the model says it is sensitive OR when the text it adds/removes matches a sensitive
 * pattern. Safety-weakening edits and edits without verifiable evidence are dropped outright.
 */

export const SENSITIVE_CATEGORIES = ['price', 'hours', 'phone', 'address', 'legal', 'medical', 'payment'] as const;
export const CHANGE_CATEGORIES = ['general', ...SENSITIVE_CATEGORIES, 'safety'] as const;
export type ChangeCategory = (typeof CHANGE_CATEGORIES)[number];

const SENSITIVE_PATTERNS: Array<[string, RegExp]> = [
  ['price', /₹|\brs\.?\s?\d|\binr\b|\$\s?\d|\bprice|\bpricing|\bfees?\b|\bcosts?\b|\bcharges?\b|\bdiscount|\boffer\b|\d+\s?(rupees|\/-)|कीमत|दाम|फीस/i],
  ['hours', /\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}:\d{2}\b|\bopen(s|ing)?\b|\bclos(e|es|ed|ing)\b|\bhours?\b|\b(mon|tue|wed|thu|fri|sat|sun)(day)?s?\b|\bholiday|बजे|खुला|बंद/i],
  ['phone', /\+?\d[\d\s-]{7,}\d|\bphone\b|\bmobile\b|\bwhatsapp number\b|@[\w-]+\.[a-z]{2,}/i],
  ['address', /\baddress|\broad\b|\bstreet\b|\bnagar\b|\bsector\b|\bfloor\b|\bnear\b|\bopposite\b|\b\d{6}\b|\bpin\s?code|\blandmark/i],
  ['legal', /\blegal|\blicen[cs]e|\bcertif|\bguarantee|\bwarrant|\brefund|\bterms\b|\bpolicy\b|\bliabil|\bgst\b|\bregistration\b/i],
  ['medical', /\bmedic|\bdiagnos|\bcure|\btreat(s|ment)?\b|\bprescri|\bdosage|\bsymptom|\bsafe for\b|\bside.?effect|\bdoctor\b|\bpregnan|इलाज|दवा/i],
  ['payment', /\bupi\b|\bifsc\b|\baccount (no|number)|\bbank\b|\bcard\b|\brazorpay|\bpayment|\bpay\b|\badvance\b|\bdeposit|\bemi\b/i],
];

/** Lines that carry safety / guardrail instructions. Removing or rewording them is never automatic. */
const SAFETY_LINE =
  /guardrail|safety|\bnever\b|\bdo not\b|\bdon['’]t\b|\bmust not\b|\brefuse|\bconsent|\bprivacy|\bemergency|\bescalat|\bverify|\bconfirm (with|before)|\bonly the owner|\bpersonal data|\bcredential|\botp\b|\bpassword/i;

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

/** Lines present on one side only (a cheap, order-insensitive diff). */
export function changedLines(before: string, after: string) {
  const b = new Set(lines(before));
  const a = new Set(lines(after));
  return { added: [...a].filter((l) => !b.has(l)), removed: [...b].filter((l) => !a.has(l)) };
}

/** Sensitive kinds touched by the diff (patterns in added or removed lines). */
export function sensitiveKinds(before: string, after: string, declared: ChangeCategory): string[] {
  const { added, removed } = changedLines(before, after);
  const touched = [...added, ...removed].join('\n');
  const kinds = new Set<string>();
  if ((SENSITIVE_CATEGORIES as readonly string[]).includes(declared)) kinds.add(declared);
  for (const [kind, pattern] of SENSITIVE_PATTERNS) if (pattern.test(touched)) kinds.add(kind);
  return [...kinds];
}

/** True when the edit removes or rewrites an existing safety/guardrail line, or the model labelled it 'safety'. */
export function weakensSafety(before: string, after: string, declared: ChangeCategory): boolean {
  if (declared === 'safety') return true;
  const { removed } = changedLines(before, after);
  return removed.some((line) => SAFETY_LINE.test(line));
}

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export interface EvidenceItem {
  source_id: string;
  quote: string;
}

/**
 * Keeps only evidence whose source id exists in this run's inputs AND whose quote really occurs in that source
 * (normalized substring, min 3 words or 12 chars). Returns the verified items plus the source kinds they came from.
 */
export function verifyEvidence(evidence: EvidenceItem[], sources: Map<string, { kind: string; text: string }>) {
  const verified: Array<EvidenceItem & { kind: string }> = [];
  for (const item of evidence) {
    const source = sources.get(item.source_id);
    const quote = normalize(item.quote ?? '');
    if (!source || quote.length < 12 || quote.split(' ').length < 3) continue;
    if (` ${normalize(source.text)} `.includes(` ${quote} `))
      verified.push({ source_id: item.source_id, quote: item.quote.slice(0, 400), kind: source.kind });
  }
  return verified;
}

/** Evidence kinds that state business facts (an answer may only be auto-applied from these). */
export const BUSINESS_SIDE_SOURCES = new Set(['team_message', 'memory', 'business', 'owner_note']);
