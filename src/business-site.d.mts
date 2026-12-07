// Types for src/business-site.mjs (plain JS so bare `node` can run the MCP server that uses it).

export interface SiteBooking {
  id: string;
  created_at: string;
  name: string;
  email?: string;
  company?: string | null;
  message?: string | null;
  starts_at: string;
  ends_at?: string;
  timezone?: string | null;
  status: string;
  meet_url?: string | null;
}
export interface SiteContact { id: number; created_at: string; name: string; email: string; company?: string | null; project_type?: string | null; message: string; source_path?: string | null; status: string }
export interface SiteLead { id: number; created_at: string; name: string; email: string; source_path?: string | null; utm_source?: string | null; utm_medium?: string | null; utm_campaign?: string | null; status: string }
export interface SiteSale { id: number; created_at: string; name?: string | null; email: string; product: string; amount_cents: number | null; currency?: string | null; status: string }

/** What example.com's /api/rook/ answers (your-website app/api/rook/route.ts). */
export interface SiteSummary {
  ok: true;
  now: string;
  days: number;
  traffic: {
    totals: { sessions: number; pageviews: number; ctaClicks: number; calendlyClicks: number; formSubmits: number; clicks: number };
    topPages: { path: string; count: number }[];
    topReferrers: { referrer: string; count: number }[];
    topCountries: { country: string; count: number }[];
    topClicks: { name: string; count: number }[];
    daily: { date: string; pageviews: number; sessions: number }[];
    recent: { id: number; occurred_at: string; type: string; path: string; referrer: string | null; country: string | null }[];
  } | null;
  funnel: { bookClicks: number | null; bookSubmits: number | null };
  live: { count: number; visitors: { path: string | null; country: string | null }[] };
  bookings: { upcoming: SiteBooking[]; booked: SiteBooking[] };
  leads: SiteLead[];
  subscribers: { new: number | null; active: number | null };
  contacts: SiteContact[];
  sales: { count: number; revenueCents: number; list: SiteSale[] };
}

export const UNTRUSTED: string;
export function siteConfigured(): boolean;
export function fetchSite(days?: number): Promise<SiteSummary>;
export function fillDays(daily: { date: string; pageviews: number; sessions: number }[] | undefined, days: number, now?: number): { date: string; pageviews: number; sessions: number }[];
export function overviewText(s: SiteSummary, tz: string): string;
export function bookingsText(s: SiteSummary, tz: string): string;
export function leadsText(s: SiteSummary, tz: string): string;
export function salesText(s: SiteSummary, tz: string): string;
