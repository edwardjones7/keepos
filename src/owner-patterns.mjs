// Patterns built from the owner's facts (src/owner.mjs), shared by the job search, so the region
// and class year live in one place instead of in each file's regexes.
import { owner } from "./owner.mjs";

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Any of these as a whole word, any case. */
export const wordsRe = (list) => new RegExp(`\\b(${list.map(esc).join("|")})\\b`, "i");

/** A place that counts as near: the owner's region, or remote. */
export const NEAR = wordsRe([...owner.region, "remote"]);

/** "class of 2027" (or the year before) as a regex fragment, for the early-career patterns. */
export const CLASS_OF = `class of (?:${owner.gradYear - 1}|${owner.gradYear})`;

/** "NYC-based Foo" -> "Foo": the country or a place in the owner's region in front of a company name. */
export const PLACE_PREFIX = new RegExp(`^(?:US|U\\.S\\.|American|${owner.region.map(esc).join("|")})[-\\s]+(?:based\\s+)?`, "i");
