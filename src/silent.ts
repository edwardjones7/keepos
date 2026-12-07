const OWN_LINE = /^[\s*`_]*NOTHING_TO_SEND[\s*`_.]*$/m;
const AT_END = /NOTHING_TO_SEND[\s*`_.]*$/;

/**
 * Whether a run chose to say nothing. Models often explain themselves before the marker, so an exact
 * match lets that reasoning reach the owner's phone. A mention mid-sentence still sends: self-review
 * proposals can quote the marker when they discuss a job.
 */
export function isSilent(text: string): boolean {
  return !text.trim() || OWN_LINE.test(text) || AT_END.test(text);
}
