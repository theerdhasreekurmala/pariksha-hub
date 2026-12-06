/**
 * Marks in integer quarter-points: correct +4, wrong -1, blank 0 (so a wrong answer costs a
 * quarter of a correct one). Dropped question: everyone +4, including blanks. Multiple correct:
 * any accepted option is correct. '?' (unreadable) sheets go to manual review, not scoring.
 */
export interface Key {
  answers: string;
  multi: Record<string, string>;
  dropped: number[];
}

export interface QuestionMark {
  q: number;
  answer: string;
  accepted: string; // accepted options, or "DROPPED"
  marks: number; // quarter-points
}

export function acceptedFor(key: Key, q: number): string {
  if (key.dropped.includes(q)) return "DROPPED";
  return key.multi[String(q)] ?? key.answers[q - 1]!;
}

export function markQuestion(key: Key, q: number, answer: string): QuestionMark {
  const accepted = acceptedFor(key, q);
  let marks: number;
  if (accepted === "DROPPED") marks = 4;
  else if (answer === "-") marks = 0;
  else marks = accepted.includes(answer) ? 4 : -1;
  return { q, answer, accepted, marks };
}

export function scoreSheet(key: Key, answers: string) {
  let quarterPoints = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  const perQuestion: QuestionMark[] = [];
  for (let q = 1; q <= answers.length; q++) {
    const m = markQuestion(key, q, answers[q - 1]!);
    perQuestion.push(m);
    quarterPoints += m.marks;
    if (m.accepted === "DROPPED" || m.marks === 4) correct++;
    else if (m.marks === -1) wrong++;
    else blank++;
  }
  return { quarterPoints, correct, wrong, blank, perQuestion };
}
