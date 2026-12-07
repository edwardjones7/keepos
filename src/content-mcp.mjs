#!/usr/bin/env node
// Herald's content cards as an MCP server for Claude ("mcp__content__*").
// There is deliberately no approve or publish tool. Approval comes only from the owner, through Telegram
// or the dashboard, and only src/publish.ts posts, so nothing an agent reads can put a post out.
// Registered by src/claude.ts when CONTENT=true.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { AGENT_STAGES, IDEA_DAYS, LEAD_KINDS, MAX_PER_THEME, NEWS_IDEA_DAYS, PLATFORMS, THEMES, X_MAX, contentStore, platformOf, slopCheck, staleAt } from "./content.mjs";
import { captureStore } from "./captures.mjs";
import { askFresh } from "./fresh-ask.mjs";
import { SHORTS_TITLE_MAX, TIKTOK_MAX, kitStore, validRef } from "./kits.mjs";
import { DAY, dayMult, dropsOf, followsDuring, postStore, standing, tagTable, validKey } from "./posts.mjs";
import { FILM_PLATFORMS, RESULTS, filmStore, readResults, resultChange, resultsDuring, validDay } from "./film.mjs";
import { renderDump } from "./dump.mjs";
import { trackedApps, recentCommits } from "./apps.mjs";
import { framesOf, isVideoAsset, renderCarousel, transcodeClip, validatePost } from "./slides.mjs";
import { describeWatchlist, parseWatchlist, watchlistPosts } from "./watchlist.mjs";
import { fetchImage, publicUrl } from "./web-image.mjs";

const store = contentStore(process.env.ROOK_DATA_DIR || "data");
const captures = captureStore(process.env.ROOK_DATA_DIR || "data");
const pulse = postStore(process.env.ROOK_DATA_DIR || "data");
const kits = kitStore(process.env.ROOK_DATA_DIR || "data");
const film = filmStore(process.env.ROOK_DATA_DIR || "data");
const VAULT = process.env.VAULT_DIR || ".";
// Where the browser saves its screenshots (src/browser.ts), so a real source page can go on a slide.
const SHOTS = path.join(process.env.ROOK_DATA_DIR || "data", "browser");

const FIELDS = {
  title: { type: "string" },
  platform: {
    type: "string",
    enum: PLATFORMS,
    description: `ig (Instagram @yourhandle: a dump, posted by Rook once the owner approves) or x (X @yourchannel: the owner posts it himself after approving). Default ig. An X card's caption is the post itself, ${X_MAX} characters at most, casual lowercase.`,
  },
  captures: { type: "array", items: { type: "string" }, description: "The inbox capture ids this post is cut from. Every Instagram card needs at least one before review." },
  caption: { type: "string", description: "Instagram: 1 to 2 plain lines, what it is and what changed. X: the post itself." },
  script: { type: "string" },
  bucket: { type: "string", enum: ["case-study", "tof-mindset", "educational", "ai-workflow", "founder-pov"] },
  pillar: { type: "string" },
  theme: {
    type: "string",
    enum: THEMES,
    description: `What it's about: my-setup (the owner's own agents and tooling), news, build (something he made for a client or himself, shown working), lesson, client-work, other. Needed for review, and a week takes at most ${MAX_PER_THEME} of one theme.`,
  },
  goal: { type: "string", enum: ["leads", "authority", "nurture", "story", "values"] },
  funnel: { type: "string", enum: ["tof", "mof", "bof"] },
  look: { type: "string", description: "The art direction in a few words, like 'broadsheet front page' or 'itemised receipt'." },
  keyword: { type: "string", description: "The CTA keyword. Unique per post so a lead traces back to it." },
  sources: { type: "array", items: { type: "string" }, description: "Where every number and claim comes from: vault paths or links." },
  flags: { type: "array", items: { type: "string" }, description: "Claims-check concerns for the owner. Replaces the list." },
  postAt: { type: "string", description: "Planned time, ISO 8601 with offset." },
  expiresAt: {
    type: "string",
    description: `When this stops being worth posting, as a date (2026-11-30): the deadline or price change in the story, or the day the news will feel old. Set it on every news card. Past it, the card leaves the board on its own. Without one, a news idea goes after ${NEWS_IDEA_DAYS} days and any other idea after ${IDEA_DAYS}.`,
  },
  formats: {
    type: "object",
    description: "The same idea for other platforms, as plain text the owner can copy. Replaces the whole set, so include every format you want kept.",
    properties: { xthread: { type: "string" }, linkedin: { type: "string" }, video: { type: "string" }, youtube: { type: "string" }, blog: { type: "string" } },
  },
};

const TOOLS = [
  {
    name: "cards",
    description: "List content cards, soonest first: id, stage, brand, bucket, planned time, title, look.",
    inputSchema: { type: "object", properties: { stage: { type: "string", description: "Only this stage." } } },
  },
  {
    name: "card",
    description: "One card in full, including its caption, assets, flags and approval state.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "create",
    description: "Add a card as an idea. Defaults to the personal brand.",
    inputSchema: { type: "object", properties: { brand: { type: "string", enum: ["personal", "business"] }, ...FIELDS } },
  },
  {
    name: "update",
    description: "Change a card's fields. Editing the caption of an approved card sends it back to the owner for review.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, ...FIELDS }, required: ["id"] },
  },
  {
    name: "captures",
    description:
      "The capture inbox: the owner's screen recordings, screenshots and photos, newest first, with which cards already use each. Every post is cut from one of these. Each line gives the files to look at with Read: sheet (8 frames across a whole recording, left to right then the next row, evenly spaced) and poster (one still). A recording's auto-trim is the window with the most happening; you can cut any other window in dump. Pass id for one capture in full.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, unused: { type: "boolean", description: "Only captures no card uses yet and nobody skipped." } } },
  },
  {
    name: "add_capture",
    description:
      "Put a file the owner sent in chat into the capture inbox, when he says it's for posting: the path from the message ([the owner sent an image ...]). Never a picture from the web: the inbox is his own captures only.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, note: { type: "string", description: "What it shows, in his words if he said." } }, required: ["path"] },
  },
  {
    name: "skip_capture",
    description: "Mark a capture as not for posting (nothing worth showing, or private data in it), with why. It stays in the inbox for the owner to see.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, why: { type: "string" } }, required: ["id", "why"] },
  },
  {
    name: "dump",
    description:
      "Cut a card's post from inbox captures in the dump frame (Agents/Maker/Dump Frame.md): each capture full-bleed, nothing on it but at most one small lowercase line. For Instagram every frame is 4:5; a 16:9 recording keeps about half its width, so set focus to where the action is (x and y from 0 to 1, default the middle) and zoom to tighten (1 to 4). For X, aspect 'source' keeps the capture's own shape. A recording becomes a silent clip of 3 to 15 seconds: start and seconds pick the window, default the auto-trim. One clip alone posts as a Reel. Replaces the card's slides and records the captures on it. Then open every file it returns with Read.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        frames: {
          type: "array",
          items: {
            type: "object",
            properties: {
              capture: { type: "string" },
              start: { type: "number" },
              seconds: { type: "number" },
              focus: { type: "array", items: { type: "number" }, description: "[x, y], 0 to 1." },
              zoom: { type: "number" },
              aspect: { type: "string", enum: ["4:5", "source"] },
              caption: { type: "string", description: "Optional. One lowercase line, 60 characters at most, no em dash. Usually leave it off." },
            },
            required: ["capture"],
          },
        },
      },
      required: ["id", "frames"],
    },
  },
  {
    name: "accounts",
    description:
      "The owner's public accounts, read live as you ask (give it up to a minute): TikTok @yourchannel (followers, bio, newest posts with views), X @yourchannel (followers, his recent posts with views and likes, median views, the top post of the month) and IG @yourhandle (followers, bio, link, recent posts with reach, reach against the account's usual). Also the paths of a screenshot of the X profile and a picture of the IG grid: open them with Read to judge how each profile looks. Every read says when it was taken. This is how his TikTok bio and views are read, so never ask him for a screenshot of them.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pulse",
    description:
      "Every post that's up on IG @yourhandle, X, TikTok and YouTube @yourchannel, whoever put it up, with its numbers now and against the account's usual for a post that age, your read, tags and guess, and which ones are over a day old and still need your verdict. Also how each tag is doing. Measured live as you ask (give it up to a minute): use these numbers, never ones from memory or a note. Fresher per post than `accounts`. Pass `key` for one post in full, with the pictures of it to open with Read.",
    inputSchema: { type: "object", properties: { key: { type: "string", description: "One post, like ig:1789..." }, days: { type: "number", description: "How far back (default 30)." } } },
  },
  {
    name: "pulse_note",
    description:
      "File what you make of a post that's up. On first look: `read` (what it is, what works, what holds it back, in two or three sentences), `tags`, and `guess` (how it'll do at 24 hours against usual: 1 is usual, 2 is double). After a day: `verdict` (what happened and your best reason, one or two sentences). Your guesses are scored, so make them honestly. Reuse tags already in `pulse` so they add up.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        read: { type: "string" },
        tags: { type: "array", items: { type: "string" }, description: "2 to 5 short lowercase tags: subject (product, ascii, setup, agents), format (screen-recording, photo, text), opening (motion-first, text-first, slow), sound (music, voice, none)." },
        guess: { type: "number" },
        verdict: { type: "string" },
        same_as: { type: "string", description: "Another post's key, when this is the same thing on another platform and `pulse` doesn't already show them together." },
      },
      required: ["key"],
    },
  },
  {
    name: "film",
    description:
      "The clips the owner films next, on his dashboard. action list: everything open, posted and dropped lately, with what he said when he dropped one. create: one clip he can really make. update: change an open one. drop: your own call, with why. link: a post that is this clip (key), which ticks it off and scores it. At most 6 open.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "update", "drop", "link"] },
        id: { type: "string" },
        title: { type: "string", description: "What it is in under 8 words, like 'ASCII hourglass that shatters'." },
        make: { type: "string", description: "What to code or set up, one or two sentences. Say which of his pieces it builds on." },
        opening: { type: "string", description: "What's on screen in the first second and a half. Never an empty or dark frame." },
        payoff: { type: "string", description: "The moment worth staying or rewatching for, and about when." },
        tests: { type: "string", description: "The one thing this clip changes from the last ones, and what result would mean it worked, as a multiple of usual." },
        words: { type: "object", description: "The caption per platform, ready to paste. The yt one is the Shorts title.", properties: { tt: { type: "string" }, ig: { type: "string" }, yt: { type: "string" }, x: { type: "string" } } },
        platforms: { type: "array", items: { type: "string", enum: FILM_PLATFORMS }, description: "Where it goes, first one first." },
        day: { type: "string", description: "YYYY-MM-DD, the day to post it." },
        sequel_to: { type: "string", description: "The post this follows up." },
        key: { type: "string", description: "link: the post it became." },
        why: { type: "string", description: "drop: why." },
      },
      required: ["action"],
    },
  },
  {
    name: "hit_plan",
    description:
      "What the owner does while a post is taking off, as a short checklist, folded on the Film next tab of Herald's page. 2 to 6 steps, the most urgent first, each one thing he can do in a few minutes by hand. Put the exact words to paste in `words` (a pinned comment, a caption). Set `platform` on a step that puts it on another platform: it ticks itself off when the post shows up there. Replaces the plain list that's already showing.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        steps: { type: "array", items: { type: "object", properties: { do: { type: "string" }, words: { type: "string" }, platform: { type: "string", enum: FILM_PLATFORMS } }, required: ["do"] } },
      },
      required: ["key", "steps"],
    },
  },
  {
    name: "kit",
    description:
      "Make a post ready for TikTok and YouTube Shorts, for the owner to upload himself. `ref` is the post's key (ig:...) or the card's id. `frames` cut a 9:16 silent clip from inbox captures, like dump: a wide recording keeps about a third of its width, so focus and zoom matter. One clip works on both; a set of pictures is a TikTok photo post and can't be a Short. Leave frames out on a card made only of pictures and its finished slides are used. For a post he put up by hand, leave frames out too: the clip Rook watched it from is used whole. With no clip either, it files the words only and he uses his original. Then open what it returns with Read.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        tiktok: { type: "string", description: "The TikTok caption: one plain lowercase line, at most 3 hashtags that fit. Written for TikTok, not pasted from Instagram." },
        shorts_title: { type: "string", description: `The Shorts title, ${SHORTS_TITLE_MAX} characters at most: plain, says what's on screen, searchable. No hashtags.` },
        shorts_description: { type: "string" },
        shorts_music: { type: "string", description: "The mood of the song for its YouTube Short, 1 to 3 words a music search understands: 'calm ambient', 'upbeat electronic', 'cinematic piano'. KeepOS finds a free song that fits and the owner can swap it." },
        sound: { type: "string", description: "What kind of sound to add in the app, in a few words." },
        frames: {
          type: "array",
          items: {
            type: "object",
            properties: { capture: { type: "string" }, start: { type: "number" }, seconds: { type: "number" }, focus: { type: "array", items: { type: "number" } }, zoom: { type: "number" } },
            required: ["capture"],
          },
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "add_artifact",
    description:
      "Put a real image or recording on a card: a screenshot or screen recording from the vault, one you just made with the browser (a page that needs a login, or a recording: browser_start_video and browser_stop_video; for a public page use capture_page, which is sharper), or a real picture from the web by `url`: a direct image link, or a news story or launch page, whose own share image is used. A web picture's source link comes back; add it to the card's sources. Use the company's or the story's own picture, never a stock photo, and never a picture of a person who isn't the subject of the story. An image returns the file name to use as the slide's `image` or `{{image:name}}`. A video (.mp4, .webm, .mov) is cut to a silent 1080x1350 MP4 of 3 to 15 seconds and returns a name for its own slide, {kind:'clip', clip:name}. Record the moment that proves the point (the agent replying, the page updating), not a tour.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        vaultPath: { type: "string", description: "A .png, .jpg, .mp4, .webm or .mov inside the vault." },
        screenshot: { type: "string", description: "The file name or path the browser's take_screenshot or stop_video gave back." },
        url: { type: "string", description: "An https link to a picture, or to a page whose share image is the picture (a launch post, a news story)." },
        start: { type: "number", description: "Video only: second to start from (default 0)." },
        seconds: { type: "number", description: "Video only: how long, 3 to 15 (default 15, or less if the recording ends sooner)." },
        fit: { type: "string", enum: ["cover", "contain"], description: "Video only: cover fills the slide and crops the sides (default); contain keeps the whole frame on black, for a wide recording where the edges matter." },
      },
      required: ["id"],
    },
  },
  {
    name: "capture_page",
    description:
      "Screenshot a public web page at 2x straight onto a card, sharp enough to fill a slide. Use this, not the browser's take_screenshot, for any page that doesn't need a login: the browser saves 1x pictures, which go blurry once a slide enlarges them, and rendering refuses a picture blown up past its pixels. Pass `selector` to crop to one part (a CSS selector, or text=Claim profile for the element holding that text); without it you get the visible window. Returns the file name for the slide's `image`, with its size in pixels. Only for pages that don't need a login.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        url: { type: "string", description: "An https page on the public internet." },
        selector: { type: "string", description: "Optional: the part of the page to capture." },
        width: { type: "number", description: "Window width in CSS pixels, 360 to 1600 (default 1280). 390 shows the phone layout." },
        height: { type: "number", description: "Window height in CSS pixels, 400 to 2000 (default 900)." },
        dark: { type: "boolean", description: "Ask the page for its dark theme." },
      },
      required: ["id", "url"],
    },
  },
  {
    name: "check",
    description: "Run the slop check on a card: forbidden words, em dashes, \"we\", and the rhythm of machine-written copy (\"X, not Y\", \"Not a rule.\", three clipped fragments). A card that fails can't go to review. Run it after every rewrite.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "feedback",
    description: "What the owner did with recent cards and why: approved, killed (with his reason), his rewrites of captions (before and after), and what he said about posts. Read it before making or judging a card. It is his taste.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "How far back (default 30)." } } },
  },
  {
    name: "watchlist",
    description:
      "Real numbers from the accounts the owner picked to learn from (Agents/Herald/Watchlist.md): their recent posts ranked by how far each beat that account's usual engagement, with the hook, format (reel, carousel with or without video, image), keyword offer and link. Study the outliers: copy the structure, never the content. Results are cached for a day, so calling it again is free.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", description: "How far back (default 30)." },
        handles: { type: "array", items: { type: "string" }, description: "Only these handles instead of the whole watchlist." },
      },
    },
  },
  {
    name: "note_feedback",
    description: "Record something the owner said about a post or about content in general, in his words as near as you can: what he liked, what he hated, what to do more or less of. Only what he actually said.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The card it's about, if any." }, note: { type: "string" } }, required: ["note"] },
  },
  {
    name: "render",
    description:
      "RETIRED for new posts: the house frame and its templates are gone (Agents/Maker/Dump Frame.md). New posts use dump, from real captures. Only for re-rendering an old card the owner asks about. Render a carousel into the card's assets, then look at the result. Refuses anything below the bar, with the reason, so fix it and render again. The main way to design is kind art: {kind:'art', html, css, image?}, a 1080x1350 slide you lay out yourself, with scripts off and no network. In the markup {{logo:slug}} and {{wordmark:slug}} are real brand logo data URIs for an img src (slugs like claude, openai, github, supabase, vercel), and {{image}} is the slide's image. Fonts: Anton, Archivo Black, Bebas Neue, Fraunces, IBM Plex Mono, Inter, JetBrains Mono, Playfair Display, Poppins, Space Grotesk. Text must be at least 26px and 30px inside the edges; mark purely decorative text with data-decor. Ready-made kinds exist as a fallback: cover (logo, headline, bar, icons[]), editorial (kicker, headline, body, one of window, list, stat, compare, source, image), cta (keyword, headline, closing). Only name tools the post is truly about. " +
      "Video slides: add video:{seconds:3-15} to an art slide and its CSS animations (@keyframes, steps() for typing, @property --n {syntax:'<integer>'} with counter() for a number climbing) render to a silent MP4; it's judged at its last frame, so everything must land on the slide by the end. A recording from add_artifact is its own slide: {kind:'clip', clip:name}. Most slides should move (Agents/Maker/House Frame.md has the motion kit): the highlighter sweeping in, red pen drawing, a window sliding up, a prompt typing, a chart drawing itself, a number climbing. Keep each 4 to 7 seconds and silent. Slide 1 must read completely on its very first frame, because that frame is the grid thumbnail: on the cover, motion only adds emphasis. A lone video goes out as a Reel.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, carousel: { type: "object", properties: { slides: { type: "array", items: { type: "object" } } }, required: ["slides"] } },
      required: ["id", "carousel"],
    },
  },
  {
    name: "scoreboard",
    description: "The numbers, in order of importance: posts shipped per week against target, leads, then per-bucket and per-post content signals. A bucket marked hunch has too few posts to conclude anything from.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "log_lead",
    description: "Record a lead the owner reports that can't be read automatically: a DM, a want-help reply, a demo-line call, a sales call or a close. Tie it to a card when he says which post it came from.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: LEAD_KINDS }, cardId: { type: "string" }, channel: { type: "string", description: "Where it came in, like instagram, tiktok or phone." } },
      required: ["kind"],
    },
  },
  {
    name: "record_tiktok",
    description: "Record a TikTok post's numbers from a screenshot the owner sent, for what a public page doesn't show (watch time, saves, traffic sources). Views, followers and bio come from pulse and accounts by themselves. Only numbers you can actually see.",
    inputSchema: {
      type: "object",
      properties: { cardId: { type: "string" }, views: { type: "number" }, likes: { type: "number" }, comments: { type: "number" }, shares: { type: "number" }, saved: { type: "number" } },
      required: ["cardId"],
    },
  },
  {
    name: "builds",
    description:
      "What the owner shipped lately: every change to Rook (KeepOS), his own agent, and every commit to the apps he tracks (the product and the rest), by date, a line each. This is what tells you what's worth capturing: a visual change is a clip to ask him for. Read the Daily notes too. Plain facts only: never pass these to Scout.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "How far back, 1 to 14. Default 2." } } },
  },
  {
    name: "set_stage",
    description:
      "Move a card through idea, production or review, or kill it. Moving to review puts it in front of the owner, so it needs a caption and rendered assets. Only the owner can approve. " +
      "Killing needs a reason, and owner: true when the owner asked for it (\"kill that one\"), so his reason goes in the feedback Maker and Critic read. Put his words in the reason, not your summary.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        stage: { type: "string", enum: AGENT_STAGES },
        reason: { type: "string", description: "Killing only: why. The owner's words if it was his call." },
        owner: { type: "boolean", description: "Killing only: true if the owner asked for the kill, false if it's your own call (it failed the critic, the news went stale). For stale, start the reason with \"Stale:\" and say what overtook it." },
      },
      required: ["id", "stage"],
    },
  },
];

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const line = (c) => {
  const t = staleAt(c);
  return [c.id, c.stage, platformOf(c) === "x" ? "X" : "IG", c.brand, c.bucket ?? "-", c.theme ?? "no theme", `added ${day(c.createdAt)}`, c.postAt ?? "unscheduled", t ? `stale after ${day(t)}` : "", c.title ?? "(untitled)", c.look ?? "no look set"].filter(Boolean).join(" | ");
};

/** This repo: every change to Rook is something the owner built, and its commit says what it does for him. */
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Every app the owner tracks (Projects/ notes with a repo:), with what landed on GitHub in the window. */
async function appBuilds(days) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const lines = [];
  for (const app of trackedApps(VAULT)) {
    if (/you\/keepos$/i.test(app.repo)) continue; // the Rook history below already covers it
    let commits;
    try {
      commits = await recentCommits(app.repo, since);
    } catch (err) {
      lines.push(`${app.name} (${app.repo}): couldn't read it: ${err.message}`);
      continue;
    }
    lines.push(commits.length
      ? `${app.name} (${app.repo}), ${commits.length} commits:\n${commits.slice(0, 25).map((c) => `  ${String(c.date ?? "").slice(0, 10)} ${c.message}`).join("\n")}`
      : `${app.name} (${app.repo}): nothing pushed.`);
  }
  return lines.length ? `The owner's tracked apps on GitHub, last ${days} days:\n${lines.join("\n")}` : "";
}

function builds(days) {
  const n = Math.min(Math.max(Number(days) || 2, 1), 14);
  return Promise.all([rookBuilds(`${n}.days.ago`), appBuilds(n).catch((err) => `Couldn't read the tracked apps: ${err.message}`)]).then((parts) => parts.filter(Boolean).join("\n\n"));
}

function rookBuilds(since) {
  return new Promise((resolve) => {
    execFile("git", ["log", `--since=${since}`, "--no-merges", "--date=short", "--format=%ad %s"], { cwd: CODE_ROOT, maxBuffer: 4 << 20 }, (err, out) => {
      if (err) return resolve(`Couldn't read the Rook repo's history: ${err.message}`);
      const rows = out.trim().split("\n").filter(Boolean);
      resolve(rows.length ? `What the owner shipped to Rook, his own agent (newest first, ${rows.length}):\n${rows.join("\n")}` : "Nothing shipped to Rook in that window.");
    });
  });
}

async function addArtifact(args) {
  const { id, vaultPath, screenshot } = args;
  if (!(await store.get(id))) throw new Error(`No card ${id}.`);
  if (args.url) return addWebImage(id, String(args.url));
  // A screenshot is looked up by its name inside the browser's folder, so no path can reach anywhere else.
  const src = screenshot ? path.join(SHOTS, path.basename(String(screenshot))) : path.resolve(VAULT, String(vaultPath ?? ""));
  if (!screenshot && path.relative(path.resolve(VAULT), src).startsWith("..")) throw new Error("That path is outside the vault.");
  if (!screenshot && !vaultPath) throw new Error("Pass vaultPath or screenshot.");
  const video = /\.(mp4|webm|mov)$/i.test(src);
  if (!video && !/\.(png|jpe?g)$/i.test(src)) throw new Error("Only .png, .jpg, .mp4, .webm and .mov files can go on a slide.");
  const name = path.basename(src).replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "");
  await fs.mkdir(store.assetsDir(id), { recursive: true });
  if (!video) {
    await fs.copyFile(src, path.join(store.assetsDir(id), name));
    return `Added. Use "image": "${name}" on an artifact slide.`;
  }
  // Recordings come in any size and codec, so each is cut to the slide spec here, once, and the
  // carousel only ever holds MP4s that Instagram takes. "clip-" keeps them apart from rendered NN.mp4.
  const clip = `clip-${name.replace(/\.[^.]+$/, "")}.mp4`;
  const out = path.join(store.assetsDir(id), clip);
  await fs.access(src).catch(() => {
    throw new Error(`No file at ${screenshot ? `${SHOTS}/${path.basename(String(screenshot))}` : vaultPath}.`);
  });
  const info = await transcodeClip(src, out, { start: args.start, seconds: args.seconds, fit: args.fit === "contain" ? "contain" : "cover" });
  return `Added a ${info.duration.toFixed(1)}s clip. Use {"kind": "clip", "clip": "${clip}"} as its own slide. See how it moves: ${path.resolve(framesOf(out))}`;
}

/** A picture from the web, kept as JPEG or PNG because those are what a slide embeds. */
async function addWebImage(id, url) {
  const { bytes, ext, source } = await fetchImage(url);
  const host = new URL(source).hostname.replace(/^www\./, "").replace(/[^\w.-]+/g, "-");
  const name = `web-${host}-${createHash("sha1").update(source).digest("hex").slice(0, 8)}.${ext === "webp" ? "jpg" : ext}`;
  await fs.mkdir(store.assetsDir(id), { recursive: true });
  const out = path.join(store.assetsDir(id), name);
  if (ext === "webp") await toJpeg(bytes, out);
  else await fs.writeFile(out, bytes);
  return `Added. Use "image": "${name}" on the slide and {{image}} in its html. Source: ${source}. Add that link to the card's sources.`;
}

const clamp = (n, lo, hi, dflt) => (Number.isFinite(Number(n)) && n !== null && n !== "" ? Math.min(hi, Math.max(lo, Number(n))) : dflt);

/**
 * A 2x screenshot of a public page in a tab of its own (see captureTab). Every request the page makes,
 * not only the first, must reach the public internet, because the model picks the URL and the page
 * is untrusted.
 */
async function capturePage(args) {
  const { id } = args;
  if (!(await store.get(id))) throw new Error(`No card ${id}.`);
  const start = await publicUrl(String(args.url ?? ""));
  const width = Math.round(clamp(args.width, 360, 1600, 1280)), height = Math.round(clamp(args.height, 400, 2000, 900));
  const allowed = new Map();
  const ok = (url) => {
    if (/^(data|blob):/.test(url)) return Promise.resolve(true);
    let host;
    try {
      host = new URL(url).host;
    } catch {
      return Promise.resolve(false);
    }
    if (!allowed.has(host)) allowed.set(host, publicUrl(url).then(() => true, () => false));
    return allowed.get(host);
  };
  const { page, shoot, close } = await captureTab(width, height, args.dark ? "dark" : "light");
  try {
    await page.route("**/*", async (route) => ((await ok(route.request().url())) ? route.continue() : route.abort()));
    // Pages with endless polling never go idle; what's drawn by then is what a reader sees.
    await page.goto(start.href, { waitUntil: "networkidle", timeout: 25_000 }).catch((err) => {
      if (!/Timeout/i.test(err.message)) throw new Error(`Couldn't open ${start.hostname}: ${err.message.split("\n")[0]}`);
    });
    // A Cloudflare-style check usually clears itself within seconds in a real browser.
    const challenged = () => page.evaluate(() => /just a moment|attention required|verif(y|ying) you are human|^\s*verifying/i.test(`${document.title}\n${document.body?.innerText.slice(0, 400) ?? ""}`)).catch(() => false);
    for (let i = 0; i < 15 && (await challenged()); i++) await page.waitForTimeout(1000);
    if (await challenged()) throw new Error(`${start.hostname} showed a bot check instead of the page. Use its share image (add_artifact with url), or the browser if you must.`);
    await page.waitForTimeout(600);
    let bytes;
    if (args.selector) {
      const target = page.locator(String(args.selector)).first();
      await target.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
        throw new Error(`Nothing on ${start.hostname} matches ${args.selector}. Try a broader selector, or none for the whole window.`);
      });
      await target.scrollIntoViewIfNeeded();
      bytes = await shoot(await target.boundingBox());
    } else bytes = await shoot(null);
    const name = `shot-${start.hostname.replace(/^www\./, "").replace(/[^\w.-]+/g, "-")}-${createHash("sha1").update(bytes).digest("hex").slice(0, 8)}.png`;
    await fs.mkdir(store.assetsDir(id), { recursive: true });
    await fs.writeFile(path.join(store.assetsDir(id), name), bytes);
    // A PNG's width and height sit at bytes 16 to 23.
    const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
    return `Added "${name}", ${w}x${h}px. Use "image": "${name}" on the slide and {{image}} in its html. Open it with Read to check the crop: ${path.resolve(store.assetsDir(id), name)}. Add ${start.href} to the card's sources.`;
  } finally {
    await close();
  }
}

/**
 * A fresh tab drawn at 2x. In the live browser (BROWSER_CDP) the 2x is set on this tab alone, so
 * The owner's /live view and any tab Hunter left open are untouched, and leaving only disconnects: it
 * never closes that browser. Without one, a throwaway headless Chromium.
 */
async function captureTab(width, height, colorScheme) {
  const { chromium } = await import("playwright");
  if (process.env.BROWSER_CDP) {
    const live = await chromium.connectOverCDP(process.env.BROWSER_CDP, { timeout: 5000 }).catch(() => null);
    const ctx = live?.contexts()[0];
    if (ctx) {
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
      await page.emulateMedia({ colorScheme });
      // Playwright's own screenshot doesn't know about that 2x and saves 1x, so ask Chromium directly.
      const shoot = async (box) => Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", ...(box ? { clip: { ...box, scale: 1 } } : {}) })).data, "base64");
      return { page, shoot, close: async () => { await page.close().catch(() => {}); await live.close().catch(() => {}); } };
    }
    await live?.close().catch(() => {});
  }
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme, serviceWorkers: "block", acceptDownloads: false });
  const page = await ctx.newPage();
  const shoot = (box) => page.screenshot({ type: "png", scale: "device", animations: "disabled", ...(box ? { clip: box } : {}) });
  return { page, shoot, close: () => browser.close() };
}

/** WebP to JPEG through ffmpeg, fed on stdin so no model-chosen string reaches a command line. */
function toJpeg(bytes, out) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-v", "error", "-y", "-f", "webp_pipe", "-i", "-", "-q:v", "2", out], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => reject(e.code === "ENOENT" ? new Error("ffmpeg isn't installed, so a WebP picture can't be used") : e));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Couldn't convert that WebP: ${err.trim().slice(0, 200)}`))));
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}

/** Full paths, so whoever judges a card can open each slide with Read. Read can't play video, so a video slide is its frame sheet. */
const slideFiles = (id, assets) => assets.map((f) => path.join(path.resolve(store.assetsDir(id)), isVideoAsset(f) ? framesOf(f) : f));

async function render({ id, carousel }) {
  const card = await store.get(id);
  if (!card) throw new Error(`No card ${id}.`);
  const problems = validatePost(carousel);
  if (problems.length) throw new Error(problems.join("; "));
  const assets = await renderCarousel(carousel, store.assetsDir(id));
  const format = assets.length > 1 ? "carousel" : isVideoAsset(assets[0]) ? "reel" : "image";
  await store.update(id, { spec: carousel, assets, format });
  return `Rendered ${assets.length} slide(s) to card ${id}. Open each with Read and judge it as a designer before you finish. A video slide shows as frames across its length:\n${slideFiles(id, assets).join("\n")}`;
}

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

function captureLine(c) {
  const size = c.width ? `${c.width}x${c.height}` : "";
  const len = c.kind === "video" ? `${c.duration ?? "?"}s, auto-trim ${c.trim?.start ?? 0}s to ${((c.trim?.start ?? 0) + (c.trim?.seconds ?? 0)).toFixed(1)}s` : "";
  const files = c.status === "ready"
    ? `\n  look: ${c.kind === "video" ? `sheet ${captures.file(c.id, "sheet.jpg")} | ` : ""}poster ${captures.file(c.id, "poster.jpg")}`
    : c.status === "error" ? `\n  error: ${c.error}` : "\n  still being cut, try again in a minute";
  const used = c.usedBy?.length ? `used by ${c.usedBy.join(", ")}` : c.skip ? "skipped" : "unused";
  return `${c.id} | ${c.kind} | ${[size, len].filter(Boolean).join(", ")} | from ${c.from}, ${ago(c.at)} | ${used}${c.note ? ` | note: ${c.note}` : ""}${files}`;
}

async function listCaptures({ id, unused }) {
  if (id) {
    const c = await captures.get(String(id));
    return c ? JSON.stringify({ ...c, files: { original: captures.file(c.id, c.original), sheet: c.kind === "video" ? captures.file(c.id, "sheet.jpg") : undefined, poster: captures.file(c.id, "poster.jpg") } }, null, 1) : `No capture ${id}.`;
  }
  const all = (await captures.list()).filter((c) => !unused || (!c.usedBy?.length && !c.skip));
  return all.length ? all.slice(0, 40).map(captureLine).join("\n") : unused ? "No unused captures. Ask the owner for a clip of something real." : "The inbox is empty. Ask the owner for a clip of something real.";
}

/** Only the owner's own files: the chat inbox where Telegram and dashboard attachments land, by bare name. */
async function addCapture({ path: p, note }) {
  const inbox = path.join(process.env.ROOK_DATA_DIR || "data", "inbox");
  const src = path.join(inbox, path.basename(String(p ?? "")));
  await fs.access(src).catch(() => {
    throw new Error(`No file ${path.basename(String(p ?? ""))} in the chat inbox. Only files the owner sent in chat can go in.`);
  });
  const cap = await captures.add(src, { name: path.basename(src), from: "chat", note });
  const done = await captures.prepare(cap.id);
  if (done.status !== "ready") throw new Error(`Couldn't read it: ${done.error}`);
  return `In the inbox as ${cap.id}.\n${captureLine(done)}`;
}

async function dump({ id, frames }) {
  const card = await store.get(id);
  if (!card) throw new Error(`No card ${id}.`);
  const list = (Array.isArray(frames) ? frames : []).map((f) => ({ ...f, aspect: f.aspect ?? (platformOf(card) === "x" ? "source" : "4:5") }));
  const assets = await renderDump(list, { captures, outDir: store.assetsDir(id) });
  const ids = [...new Set(list.map((f) => String(f.capture)))];
  const format = assets.length > 1 ? "carousel" : isVideoAsset(assets[0]) ? "reel" : "image";
  await store.update(id, { assets, format, captures: ids, spec: { dump: list } });
  for (const c of ids) await captures.use(c, id);
  return `Cut ${assets.length} frame(s) onto card ${id}. Open each with Read and judge it: is the action in frame, is anything private showing, does it look like a camera roll and not a template? A video shows as frames across its length:\n${slideFiles(id, assets).join("\n")}`;
}

async function accounts() {
  const dir = path.join(process.env.ROOK_DATA_DIR || "data", "content", "socials");
  const fresh = await askFresh(process.env.ROOK_DATA_DIR || "data", "accounts");
  const latest = await fs.readFile(path.join(dir, "latest.json"), "utf8").then(JSON.parse, () => ({}));
  const hist = (await fs.readFile(path.join(dir, "history.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const weekAgo = hist.filter((r) => r.at <= Date.now() - 6.5 * 86400_000).at(-1);
  const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : "?");
  const { x, ig } = latest;
  const out = [fresh];
  const tt = await fs.readFile(path.join(pulse.root, "status.json"), "utf8").then((s) => JSON.parse(s).tt, () => undefined);
  if (tt) {
    out.push(`TikTok @yourchannel, read ${new Date(tt.at).toISOString()}${tt.error ? ` (latest try failed: ${tt.error})` : ""}: ${tt.followers ?? "?"} followers`);
    if (tt.bio) out.push(`  bio: ${tt.bio.replace(/\n/g, " / ")}`);
    const snapsOf = await pulse.snaps();
    for (const p of (await pulse.all()).filter((q) => q.platform === "tt").sort((a, b) => b.at - a.at).slice(0, 8)) {
      const s = snapsOf(p.key).at(-1);
      out.push(`  ${day(p.at)} | ${s?.n.views ?? "?"} views at ${s ? new Date(s.at).toISOString().slice(0, 16) : "?"} | ${p.caption.split("\n")[0].slice(0, 100)}`);
    }
  }
  if (x) {
    out.push(`X @${x.handle}, read ${day(x.at)}${x.error ? ` (latest try failed: ${x.error})` : ""}: ${x.followers ?? "?"} followers${weekAgo?.x?.followers ? ` (${weekAgo.x.followers} a week before)` : ""}, median views ${x.medianViews ?? "?"} on his last 10 posts.`);
    if (x.top) out.push(`  top post this month: ${x.top.views ?? "?"} views, ${x.top.likes ?? "?"} likes: "${x.top.text}" ${x.top.url ?? ""}`);
    for (const p of (x.posts ?? []).slice(0, 10)) out.push(`  ${String(p.at ?? "").slice(0, 10)}${p.pinned ? " pinned" : ""} | ${p.views ?? "?"} views, ${p.likes ?? "?"} likes, ${p.replies ?? 0} replies | ${p.text.slice(0, 120)}`);
    if (x.bio !== undefined) out.push(`  bio: ${x.bio}`);
    if (x.shot) out.push(`  profile screenshot: ${x.shot}`);
  }
  if (ig) {
    out.push(`IG @${ig.username ?? "yourhandle"}, read ${day(ig.at)}${ig.error ? ` (latest try failed: ${ig.error})` : ""}: ${ig.followers ?? "?"} followers${weekAgo?.ig?.followers ? ` (${weekAgo.ig.followers} a week before)` : ""}, ${ig.posts ?? "?"} posts. Last post's reach ${ig.lastReach ?? "?"} against a usual of ${ig.reachBaseline ?? "?"} (median of the 10 before).`);
    out.push(`  name: ${ig.name ?? ""} | bio: ${String(ig.bio ?? "").replace(/\n/g, " / ")} | link: ${ig.website ?? "none"}`);
    for (const p of (ig.recent ?? []).slice(0, 12)) out.push(`  ${p.at ? day(p.at) : "?"} ${p.type ?? ""} | reach ${p.reach ?? "?"}, ${p.likes ?? "?"} likes, ${p.comments ?? "?"} comments | ${String(p.caption ?? "").split("\n")[0].slice(0, 100)}`);
    if (ig.grid) out.push(`  grid picture (newest top left): ${ig.grid}`);
  }
  return out.join("\n");
}

const hoursOld = (ms) => (ms < 2 * DAY ? `${Math.max(1, Math.round(ms / 3600_000))}h` : `${Math.round(ms / DAY)}d`);
const times = (s) => (s?.mult === undefined ? "nothing to compare with yet" : `${s.mult.toFixed(1)}x ${s.basis === "age" ? "usual for its age" : "where finished posts end up"} (${s.n} posts)`);

async function makeKit({ ref, tiktok, shorts_title, shorts_description, shorts_music, sound, frames }) {
  if (!validRef(ref)) throw new Error(`No post or card ${ref}.`);
  const p = (await pulse.all()).find((q) => q.key === ref);
  const card = await store.get(p ? (p.cardId ?? "") : ref).catch(() => undefined);
  if (!p && !card) throw new Error(`No post or card ${ref}.`);
  if (!tiktok && !shorts_title) throw new Error("Write the TikTok caption, the Shorts title, or both.");
  if (String(tiktok ?? "").length > TIKTOK_MAX) throw new Error(`A TikTok caption is ${TIKTOK_MAX} characters at most.`);
  if ((String(tiktok ?? "").match(/#/g) ?? []).length > 3) throw new Error("Three hashtags at most.");
  if (String(shorts_title ?? "").length > SHORTS_TITLE_MAX) throw new Error(`A Shorts title is ${SHORTS_TITLE_MAX} characters at most.`);
  const s = slopCheck({ caption: [tiktok, shorts_title, shorts_description].filter(Boolean).join("\n") });
  if (s.hard.length) throw new Error(`Rewrite the words first:\n- ${s.hard.join("\n- ")}`);
  const list = Array.isArray(frames) ? frames : [];
  if (list.length > 1) {
    const kinds = new Set(await Promise.all(list.map(async (f) => (await captures.get(String(f.capture)))?.kind)));
    if (kinds.has("video")) throw new Error("One clip, or a set of pictures. TikTok doesn't mix them.");
  }
  const pictures = !list.length && card?.assets?.length && !card.assets.some(isVideoAsset) ? card.assets.map((f) => path.join(store.assetsDir(card.id), f)) : [];
  const source = p && path.join(pulse.mediaDir(p.key), "source.mp4");
  const clip = !list.length && !pictures.length && source && (await fs.access(source).then(() => true, () => false)) ? source : undefined;
  if (!list.length && !clip && card?.assets?.some(isVideoAsset) && card.captures?.length) throw new Error("This card has a clip: pass frames to cut it 9:16 from its capture.");
  const kit = await kits.make(ref, { tiktok, shorts: shorts_title ? { title: shorts_title, description: shorts_description, ...(shorts_music ? { music: String(shorts_music).slice(0, 60) } : {}) } : undefined, sound, frames: list, pictures, clip, captures });
  const files = kit.files.map((f) => path.join(kits.dir(ref), isVideoAsset(f) ? framesOf(f) : f));
  return files.length ? `Kit ready on ${ref}. Open each and judge it: is the action in frame, is anything private showing?\n${files.join("\n")}` : `Filed the words on ${ref}. There's no capture behind it, so tell the owner to upload his original file, not a download of the post.`;
}

async function posts({ key, days }) {
  const fresh = await askFresh(process.env.ROOK_DATA_DIR || "data", "posts");
  const [all, snapsOf, notes, followers] = await Promise.all([pulse.all(), pulse.snaps(), pulse.notes(), pulse.followers()]);
  if (!all.length) return "No posts cataloged yet. The watcher looks every 10 minutes.";
  const drops = dropsOf(all, notes);
  // Counts only. What strangers wrote never reaches a session with tools (src/comments.ts).
  const readJson = (f) => fs.readFile(path.join(pulse.root, f), "utf8").then(JSON.parse, () => ({}));
  const said = new Map();
  for (const c of (await readJson("comments.json")).comments ?? []) {
    if (!c.kind) continue;
    const by = said.get(c.post) ?? said.set(c.post, {}).get(c.post);
    by[c.kind] = (by[c.kind] ?? 0) + 1;
  }
  const stories = ((await readJson("stories.json")).stories ?? []).filter((s) => Date.now() - s.at < 7 * DAY).slice(0, 14);
  const results = await readResults(process.env.ROOK_DATA_DIR || "data");
  const line = (p) => {
    const led = resultsDuring(results, p.at);
    const also = (drops.get(p.key) ?? []).filter((k) => k !== p.key);
    const n = snapsOf(p.key).at(-1)?.n ?? {}, note = notes.get(p.key), day = dayMult(p, all, snapsOf), age = Date.now() - p.at;
    const follows = followsDuring(p, followers);
    return [
      `${p.key} | ${p.platform} ${p.kind}, ${new Date(p.at).toISOString().slice(0, 10)}, ${hoursOld(age)} old | ${p.cardId ? `card ${p.cardId}` : "The owner's own"} | ${JSON.stringify(p.caption.split("\n")[0].slice(0, 90))}`,
      `  ${Object.entries(n).map(([k, v]) => `${k} ${v}`).join(", ") || "no numbers yet"} | ${times(standing(p, all, snapsOf))}${day === undefined ? "" : `, ${day.toFixed(1)}x at 24h`}${follows === undefined ? "" : ` | about ${follows} follows in its first 48h (estimate)`}`,
      led ? `  while it was in its first 48h (other posts count too): ${Object.entries(led).map(([k, v]) => `${RESULTS[k]} ${v >= 0 ? "+" : ""}${v}`).join(", ")}` : "",
      note?.guess !== undefined ? `  you guessed ${note.guess}x${day === undefined ? "" : `, it did ${day.toFixed(1)}x`}` : "",
      also.length ? `  same thing on: ${also.join(", ")}` : "",
      said.has(p.key) ? `  comments by kind: ${Object.entries(said.get(p.key)).map(([k, v]) => `${k} ${v}`).join(", ")}` : "",
      note?.tags?.length ? `  tags: ${note.tags.join(", ")}` : "",
      note?.read ? `  your read: ${note.read}` : "",
      note?.verdict ? `  your verdict: ${note.verdict}` : age > DAY && age < 7 * DAY && note?.read ? "  VERDICT DUE" : "",
    ].filter(Boolean).join("\n");
  };
  if (key) {
    const p = all.find((q) => q.key === key);
    if (!p) throw new Error(`No post ${key}.`);
    const curve = snapsOf(p.key).map((s) => `${hoursOld(s.age)}: ${s.n.views ?? s.n.reach ?? "?"}`).slice(-30).join(", ");
    return [fresh, line(p), `  his words: ${JSON.stringify(p.caption)}`, p.permalink ?? "", `  over time: ${curve || "no readings"}`,
      p.watched?.heard ? `  heard (speech-to-text, maybe lyrics): ${p.watched.heard}` : "", p.watched?.missing ?? "",
      ...(p.watched?.files ?? []).map((f) => path.join(pulse.mediaDir(p.key), f))].filter(Boolean).join("\n");
  }
  const since = Date.now() - (Number(days) || 30) * DAY;
  const tags = tagTable(all, snapsOf, notes);
  return [
    fresh,
    ...all.filter((p) => !p.goneAt && p.at >= since).map(line),
    tags.length ? `\nTags at 24 hours (under 4 posts is a hunch):\n${tags.map((t) => `  ${t.tag}: ${t.mult.toFixed(1)}x usual, ${t.n} post(s)`).join("\n")}` : "",
    stories.length ? `\nStories, last 7 days:\n${stories.map((s) => `  ${new Date(s.at).toISOString().slice(0, 16)} ${s.kind}: ${Object.entries(s.n ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "no numbers"}`).join("\n")}` : "",
    results.length ? `\nWhere views lead (now; change over 24h, 7 days): ${Object.entries(RESULTS).map(([k, label]) => `${label} ${results.findLast((r) => r[k] !== undefined)?.[k] ?? "?"} (${[1, 7].map((d) => resultChange(results, k, Date.now() - d * DAY, Date.now()) ?? "not known yet").join(", ")})`).join("; ")}. The product signups count from when tracking began.` : "",
    "Watch time is in milliseconds, skip rate is the percent who left in the first 3 seconds. Instagram doesn't report follows for Reels.",
  ].filter(Boolean).join("\n");
}

const said = (s, max) => String(s ?? "").trim().slice(0, max);
/** Words he'd paste under his own name are held to the same rules as a card's. */
function cleanWords(words) {
  const s = slopCheck({ caption: words.filter(Boolean).join("\n") });
  if (s.hard.length) throw new Error(`Rewrite the words first:\n- ${s.hard.join("\n- ")}`);
}

async function filmTool(a) {
  const all = await film.list();
  if (a.action === "list") {
    const snapsOf = await pulse.snaps(), posts = await pulse.all(), drops = dropsOf(posts, await pulse.notes());
    const recent = all.filter((f) => f.status === "open" || Date.now() - (f.updatedAt ?? f.at) < 60 * DAY);
    return recent.map((f) => {
      const did = f.key ? (drops.get(f.key) ?? [f.key]).map((k) => posts.find((p) => p.key === k)).filter(Boolean).map((p) => `${p.key} ${times(standing(p, posts, snapsOf))}`).join("; ") : "";
      return `${f.id} | ${f.status}${f.droppedBy ? ` by ${f.droppedBy}: ${f.dropped}` : ""} | ${f.day ?? "no day"} | ${f.title}\n  make: ${f.make}\n  opening: ${f.opening}\n  payoff: ${f.payoff}\n  tests: ${f.tests}${did ? `\n  did: ${did}` : ""}`;
    }).join("\n") || "Nothing planned.";
  }
  const f = a.id ? all.find((x) => x.id === a.id) : undefined;
  if (a.action !== "create" && !f) throw new Error(`No clip ${a.id}. Use list.`);
  if (a.action === "link") {
    if (!(await pulse.all()).some((p) => p.key === a.key)) throw new Error(`No post ${a.key}.`);
    const taken = all.find((x) => x.key === a.key && x.id !== f.id);
    if (taken) throw new Error(`${a.key} is already linked to ${taken.id}.`);
    await film.update(f.id, { key: a.key });
    return `Linked ${f.id} to ${a.key}.`;
  }
  if (a.action === "drop") {
    if (!said(a.why, 300)) throw new Error("Say why.");
    await film.update(f.id, { dropped: said(a.why, 300) });
    return `Dropped ${f.id}.`;
  }
  const make = a.action === "create";
  if (!make && f.status !== "open") throw new Error(`${f.id} is ${f.status}.`);
  const patch = {};
  for (const [k, max] of [["title", 90], ["make", 600], ["opening", 400], ["payoff", 400], ["tests", 400]]) if (a[k]) patch[k] = said(a[k], max);
  if (a.words) patch.words = Object.fromEntries(FILM_PLATFORMS.filter((p) => a.words[p]).map((p) => [p, said(a.words[p], 2000)]));
  if (Array.isArray(a.platforms)) patch.platforms = [...new Set(a.platforms.filter((p) => FILM_PLATFORMS.includes(p)))];
  if (a.sequel_to) patch.sequelTo = said(a.sequel_to, 80);
  if (a.day) {
    if (!validDay(a.day)) throw new Error("day is YYYY-MM-DD.");
    patch.day = a.day;
  }
  if (patch.words) cleanWords(Object.values(patch.words));
  if (!make) {
    await film.update(f.id, patch);
    return `Updated ${f.id}.`;
  }
  const missing = ["title", "make", "opening", "payoff", "tests"].filter((k) => !patch[k]);
  if (missing.length) throw new Error(`A clip needs ${missing.join(", ")}.`);
  if (!patch.platforms?.length) throw new Error("Say where it goes: platforms.");
  return `Planned ${(await film.create(patch)).id}.`;
}

async function hitPlan({ key, steps }) {
  const p = validKey(key) && (await pulse.all()).find((q) => q.key === key);
  if (!p) throw new Error(`No post ${key}.`);
  const list = (Array.isArray(steps) ? steps : [])
    .map((s) => ({ do: said(s.do, 240), ...(s.words ? { words: said(s.words, 1200) } : {}), ...(FILM_PLATFORMS.includes(s.platform) ? { platform: s.platform } : {}) }))
    .filter((s) => s.do);
  if (list.length < 2 || list.length > 6) throw new Error("2 to 6 steps.");
  cleanWords(list.map((s) => s.words));
  await film.setHit(key, list);
  return `Filed on ${key}.${p.breakoutAt ? " It's on his dashboard." : " It shows once the watcher marks the post as taking off."}`;
}

async function reviewPost({ key, read, tags, guess, verdict, same_as }) {
  const p = validKey(key) && (await pulse.all()).find((q) => q.key === key);
  if (!p) throw new Error(`No post ${key}.`);
  const patch = {};
  const text = (s) => String(s).trim().slice(0, 1200);
  if (read) Object.assign(patch, { read: text(read), readAt: Date.now() });
  if (Array.isArray(tags)) patch.tags = [...new Set(tags.map((t) => String(t).toLowerCase().trim().replace(/\s+/g, "-").slice(0, 30)).filter(Boolean))].slice(0, 5);
  if (guess !== undefined) {
    // A guess made once the numbers are in isn't a guess.
    if (Date.now() - p.at > DAY / 2) throw new Error("It's been up over 12 hours, so leave the guess out.");
    if (!(Number(guess) > 0 && Number(guess) <= 100)) throw new Error("guess is a multiple of usual, like 0.7 or 2.");
    if ((await pulse.notes()).get(key)?.guess !== undefined) throw new Error("You already guessed on this one, and it stands.");
    Object.assign(patch, { guess: Number(guess), guessAt: Date.now() });
  }
  if (verdict) {
    if (Date.now() - p.at < DAY) throw new Error("The verdict waits until it's been up a day.");
    Object.assign(patch, { verdict: text(verdict), verdictAt: Date.now() });
  }
  if (same_as) {
    if (same_as === key || !(await pulse.all()).some((q) => q.key === same_as)) throw new Error(`No other post ${same_as}.`);
    patch.sameAs = same_as;
  }
  if (!Object.keys(patch).length) throw new Error("Nothing to file: pass read, tags, guess or verdict.");
  await pulse.setNote(key, patch);
  return `Filed on ${key}.`;
}

/** Monday 00:00 UTC of the card's week: close enough to group a week of 12:00 New York posts. */
const weekOf = (iso) => {
  const d = new Date(Date.parse(iso));
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.getTime();
};

/** The topic cap. Five posts about the owner's own setup in one week is what made the board feel samey. */
async function themeRoom(card) {
  if (platformOf(card) === "x") return;
  if (!card?.theme) throw new Error(`Set the card's theme first (update theme: ${THEMES.join(", ")}).`);
  // X is a daily log, so the weekly topic cap is for the Instagram grid only (checked above).
  if (!card.postAt) return;
  const week = weekOf(card.postAt);
  const same = (await store.list()).filter(
    (c) => c.id !== card.id && platformOf(c) === "ig" && c.theme === card.theme && ["review", "ready", "posted"].includes(c.stage) && c.postAt && weekOf(c.postAt) === week,
  );
  if (same.length >= MAX_PER_THEME) {
    throw new Error(`That week already has ${same.length} ${card.theme} posts (${same.map((c) => `${c.id} "${c.title ?? ""}"`).join(", ")}). Move this one to another week with postAt, or pick a different idea.`);
  }
}

async function setStage({ id, stage, reason, owner }) {
  const card = await store.get(id);
  if (stage === "review") {
    const x = platformOf(card) === "x";
    if (!card?.caption || (!x && !card?.assets?.length)) throw new Error("A card needs a caption, and an Instagram card its frames (dump), before review.");
    // No capture, no card: an Instagram post shows something real the owner captured. An X post can be
    // words alone, but they still have to come from something real, so it needs a capture or a source.
    if (!x && !card.captures?.length) throw new Error("An Instagram card needs a real capture behind it (dump from the inbox) before review. If there isn't one, ask the owner for the clip.");
    if (x && !card.captures?.length && !card.sources?.length) throw new Error("An X card needs a capture or a source (a commit, a Daily note, the accounts read) behind it before review.");
  }
  // A kill with no reason teaches nothing, and kills asked for in chat used to vanish without a trace.
  if (stage === "review") await themeRoom(card);
  const why = String(reason ?? "").trim();
  if (stage === "killed" && !why) throw new Error("Say why it's killed (reason), and owner: true if it was his call. Maker and Critic learn from it.");
  await store.setStage(id, stage);
  if (stage === "killed") await store.addFeedback({ id, kind: "killed", reason: why.slice(0, 1000), via: owner === true ? "chat" : "Herald, not the owner" });
  return `Card ${id} is now ${stage}.`;
}

async function call(name, args = {}) {
  const { id, brand, stage, ...fields } = args;
  // Assets only ever come from render, so the files a card lists are ones this server made.
  delete fields.assets;
  switch (name) {
    case "cards": {
      const cards = (await store.list()).filter((c) => !stage || c.stage === stage);
      return cards.map(line).join("\n") || "No cards.";
    }
    case "card": {
      const card = await store.get(id);
      if (!card) return JSON.stringify({ error: `No card ${id}.` });
      return JSON.stringify({ ...card, slideFiles: slideFiles(id, card.assets ?? []) }, null, 1);
    }
    case "create":
      return `Created ${(await store.create({ ...fields, brand: brand || "personal" })).id}.`;
    case "update":
      await store.update(id, fields);
      return `Updated ${id}.`;
    case "add_artifact":
      return addArtifact(args);
    case "captures":
      return listCaptures(args);
    case "add_capture":
      return addCapture(args);
    case "skip_capture": {
      if (!String(args.why ?? "").trim()) throw new Error("Say why.");
      await captures.update(String(id), { skip: true, note: `Skipped by Herald: ${String(args.why).trim()}` });
      return `Marked ${id} as not for posting.`;
    }
    case "dump":
      return dump(args);
    case "accounts":
      return accounts();
    case "pulse":
      return posts(args);
    case "film":
      return filmTool(args);
    case "hit_plan":
      return hitPlan(args);
    case "kit":
      return makeKit(args);
    case "pulse_note":
      return reviewPost(args);
    case "capture_page":
      return capturePage(args);
    case "check": {
      const card = await store.get(id);
      if (!card) throw new Error(`No card ${id}.`);
      const s = slopCheck(card);
      const all = [...s.hard.map((x) => `MUST FIX ${x}`), ...s.rhythm.map((x) => `rhythm ${x}`)];
      if (!all.length) return "Clean. Now judge it against Writing.md yourself: the check only catches patterns, not boring.";
      return `${s.blocking ? "Fails: it can't go to review until these are rewritten." : "Passes, but one rhythm tell is left. Rewrite it unless it's truly the best line."}\n- ${all.join("\n- ")}`;
    }
    case "feedback": {
      // The distilled rules first: raw rows age out after 30 days, Taste.md keeps what held.
      const taste = (await fs.readFile(path.join(VAULT, "Agents", "Herald", "Taste.md"), "utf8").catch(() => "")).trim();
      const head = taste ? `The owner's taste, distilled from everything below and before it (Agents/Herald/Taste.md):
${taste}

Recent calls:
` : "";
      const rows = await store.feedback(Number(args.days) || 30);
      if (!rows.length) return `${head}No feedback from the owner in that window yet.`;
      const when = (t) => new Date(t).toISOString().slice(0, 10);
      return head + rows
        .map((r) => {
          const about = r.id ? ` ${r.id}${r.title ? ` "${r.title}"` : ""}${r.look ? ` (look: ${r.look})` : ""}` : "";
          if (r.kind === "edited") return `${when(r.at)} EDITED${about}\n  before: ${r.before}\n  after:  ${r.after}`;
          if (r.kind === "said") return `${when(r.at)} SAID${about}: ${r.note}`;
          const by = r.via === "Herald, not the owner" ? " by Herald, not the owner" : r.via ? ` via ${r.via}` : "";
          return `${when(r.at)} ${r.kind.toUpperCase()}${about}${by}${r.reason ? `. Why: ${r.reason}` : ""}`;
        })
        .join("\n");
    }
    case "watchlist": {
      const listed = parseWatchlist(await fs.readFile(path.join(VAULT, "Agents", "Herald", "Watchlist.md"), "utf8").catch(() => ""));
      const handles = Array.isArray(args.handles) && args.handles.length ? args.handles.map((h) => String(h).replace(/^@/, "")) : listed;
      const days = Math.min(Math.max(Number(args.days) || 30, 3), 90);
      return describeWatchlist(await watchlistPosts(process.env.ROOK_DATA_DIR || "data", handles, { days }));
    }
    case "note_feedback":
      if (!String(args.note ?? "").trim()) throw new Error("note is required.");
      await store.addFeedback({ kind: "said", ...(id ? { id } : {}), note: String(args.note).trim().slice(0, 2000) });
      return "Noted. Maker and Herald will see it next time.";
    case "render":
      return render(args);
    case "set_stage":
      return setStage(args);
    case "builds":
      return builds(args.days);
    case "scoreboard":
      return JSON.stringify(await store.scoreboard(), null, 1);
    case "log_lead":
      await store.addLead({ kind: args.kind, cardId: args.cardId, channel: args.channel });
      return `Logged a ${args.kind} lead.`;
    case "record_tiktok": {
      if (!(await store.get(args.cardId))) throw new Error(`No card ${args.cardId}.`);
      const numbers = Object.fromEntries(["views", "likes", "comments", "shares", "saved"].filter((k) => Number.isFinite(args[k])).map((k) => [k, args[k]]));
      await store.addMetrics({ cardId: args.cardId, source: "tiktok", ...numbers });
      return `Recorded TikTok numbers for ${args.cardId}.`;
    }
    default:
      throw new Error(`Unknown tool ${name}.`);
  }
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

readline.createInterface({ input: process.stdin }).on("line", async (raw) => {
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "content", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: await call(params.name, params.arguments) }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Content error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
