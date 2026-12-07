// Your own facts that the code needs to make decisions: where a job counts as near, the
// graduation year that makes a posting early-career, the product Virgil speaks for, and so on.
// Set them in .env; the defaults are neutral, and every feature that needs one is off until you
// turn it on, so an empty .env is fine.

const list = (v, fallback) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : fallback);

export const owner = {
  // Places a job or a funding round counts as near, as whole words. "remote" always counts.
  region: list(process.env.JOB_REGION, ["remote"]).map((s) => s.toLowerCase()),
  // The same region for a news search (Google News query syntax), e.g. ("New York" OR NYC).
  regionQuery: process.env.JOB_REGION_QUERY || "",
  // US state codes for SEC Form D filings, e.g. NY,NJ.
  regionStates: list(process.env.JOB_REGION_STATES, []),
  // The city a LinkedIn "hiring" search names.
  regionCity: process.env.JOB_REGION_CITY || "",
  // Postings that name this class year (or the year before) count as early-career.
  gradYear: Number(process.env.GRAD_YEAR) || new Date().getFullYear() + 1,
  // What Virgil speaks for on Reddit (VIRGIL=true turns him on).
  product: {
    name: process.env.PRODUCT_NAME || "Product",
    url: process.env.PRODUCT_URL || "https://example.com",
    // What it helps with, as words a post would use, e.g. chess,openings.
    topics: list(process.env.PRODUCT_TOPICS, ["product"]),
    subs: list(process.env.VIRGIL_SUBS, ["SideProject", "IndieDev"]),
    // What someone who needs the product says, matched in a thread's title and body.
    terms: list(process.env.VIRGIL_TERMS, []).map((s) => s.toLowerCase()),
    // The Discord channel where each waitlist signup lands as one bot message.
    waitlistChannel: process.env.WAITLIST_CHANNEL || "waitlist",
  },
  // How the homework platform titles your course, to read its name off the page.
  homeworkCourse: new RegExp(process.env.HOMEWORK_COURSE_PATTERN || "[A-Z]{2,5}\\s?\\d{3}[^\\n]*"),
};
