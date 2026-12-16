// One passage per rule (book lesson 19.13): a policy document is a title line
// and numbered rules, and a rule is what an answer cites. Used by npm run
// embed (scripts/embed.ts) and by the admin-only add_policy_document tool, so
// both split a document the same way.
//
// The format:
//   # Discounts                      <- the title (line 1)
//   Owner: Sales manager             <- any other line is kept out of the passages
//
//   1. A discount of up to 10% ...   <- a rule: a number, a dot, then the rule
//   2. ...
//
// Each passage keeps the line number of its rule in the file, counted from 1
// the way an editor shows it, so "discounts, line 5" can be checked in one look.

export interface Passage {
  line: number;
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

/** The most rules one document may have, and the longest a rule may be (the table allows 2,000). */
export const MAX_RULES = 50;
export const MAX_RULE_LENGTH = 1000;
/** The largest document accepted, in characters. */
export const MAX_DOCUMENT_LENGTH = 20_000;

const RULE = /^\s*\d{1,3}[.)]\s+(.+?)\s*$/;
const TITLE = /^\s*#\s+(.+?)\s*$/;

/** Splits a document into its title and one passage per numbered rule, or throws a message safe to show. */
export function splitPolicy(text: string, fallbackTitle?: string): SplitDocument {
  if (text.length > MAX_DOCUMENT_LENGTH) {
    throw new Error(`The document is ${text.length} characters; the most accepted is ${MAX_DOCUMENT_LENGTH}.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = lines.map((l) => TITLE.exec(l)?.[1]).find((t) => t !== undefined) ?? fallbackTitle;
  if (!title) throw new Error('The document needs a title line, such as "# Discounts".');

  const passages: Passage[] = [];
  lines.forEach((l, i) => {
    const rule = RULE.exec(l)?.[1];
    if (rule) passages.push({ line: i + 1, content: rule });
  });
  if (passages.length === 0) throw new Error('The document has no numbered rules (lines such as "1. ...").');
  if (passages.length > MAX_RULES) throw new Error(`The document has ${passages.length} rules; the most accepted is ${MAX_RULES}.`);
  const long = passages.find((p) => p.content.length > MAX_RULE_LENGTH);
  if (long) throw new Error(`The rule on line ${long.line} is longer than ${MAX_RULE_LENGTH} characters. Split it into shorter rules.`);
  return { title, passages };
}
