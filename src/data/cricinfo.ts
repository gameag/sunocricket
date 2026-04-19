// ESPNcricinfo data fetcher — extracts rich ball commentary from __NEXT_DATA__
// Copied from commentary/src/cricinfo.ts

import puppeteer, { type Browser } from "puppeteer";
import type { CricinfoCommentary, CricinfoData } from "../types.js";

let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browser || !browser.connected) {
    browser = await puppeteer.launch({
      headless: "shell",
      args: ["--no-sandbox"],
    });
  }
  return browser;
}

const cache = new Map<
  string,
  { url: string; data: CricinfoData; fetchedAt: number }
>();
const CACHE_TTL = 12_000;

export async function getCricinfoData(
  matchId: string,
  seriesId: string,
  matchSlug: string
): Promise<CricinfoData | null> {
  const cached = cache.get(matchId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
    return cached.data;
  }

  try {
    const url = `https://www.espncricinfo.com/series/${matchSlug}-${seriesId}/${matchId}/live-cricket-score`;
    const b = await getBrowser();
    const page = await b.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
    );

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    const nextData = await page.evaluate(() => {
      return document.getElementById("__NEXT_DATA__")?.textContent || null;
    });
    await page.close();

    if (!nextData) return null;

    const parsed = JSON.parse(nextData);
    const content = parsed.props?.appPageProps?.data?.data?.content;
    if (!content) return null;

    const ballComments: CricinfoCommentary[] = (
      content.recentBallCommentary?.ballComments || []
    ).map((b: any) => ({
      oversActual: b.oversActual,
      overNumber: b.overNumber,
      ballNumber: b.ballNumber,
      totalRuns: b.totalRuns,
      batsmanRuns: b.batsmanRuns,
      isFour: b.isFour,
      isSix: b.isSix,
      isWicket: b.isWicket,
      dismissalType: b.dismissalType,
      dismissalText: b.dismissalText,
      pitchLine: b.pitchLine,
      pitchLength: b.pitchLength,
      shotType: b.shotType,
      wagonZone: b.wagonZone,
      title: b.title ?? "",
      commentText: (b.commentTextItems?.[0]?.html ?? "").replace(
        /<[^>]*>/g,
        ""
      ),
      batsmanPlayerId: b.batsmanPlayerId,
      bowlerPlayerId: b.bowlerPlayerId,
    }));

    const liveInfo = content.supportInfo?.liveInfo;
    const data: CricinfoData = {
      ballComments,
      currentRunRate: liveInfo?.currentRunRate ?? null,
      requiredRunRate: liveInfo?.requiredRunrate ?? null,
    };

    cache.set(matchId, { url, data, fetchedAt: Date.now() });
    return data;
  } catch {
    return null;
  }
}

let matchLookupCache: Map<
  string,
  { matchId: string; seriesId: string; slug: string }
> = new Map();

export async function findCricinfoMatch(
  team1Short: string,
  team2Short: string
): Promise<{ matchId: string; seriesId: string; slug: string } | null> {
  const key = [team1Short, team2Short].sort().join("-");
  if (matchLookupCache.has(key)) return matchLookupCache.get(key)!;

  try {
    const b = await getBrowser();
    const page = await b.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
    );

    await page.goto("https://www.espncricinfo.com/live-cricket-score", {
      waitUntil: "networkidle2",
      timeout: 20000,
    });

    const matchData = await page.evaluate(() => {
      return (
        (window as any).__NEXT_DATA__?.props?.appPageProps?.data?.data
          ?.matches ||
        (window as any).__NEXT_DATA__?.props?.appPageProps?.data?.matches ||
        null
      );
    });

    let matches: any[] = [];
    if (matchData) {
      matches = matchData;
    } else {
      const nextData = await page.evaluate(() => {
        return document.getElementById("__NEXT_DATA__")?.textContent || null;
      });
      if (nextData) {
        const d = JSON.parse(nextData);
        const findMatches = (obj: any, depth = 0): any[] => {
          if (depth > 6 || !obj || typeof obj !== "object") return [];
          if (obj.matches && Array.isArray(obj.matches)) return obj.matches;
          for (const v of Object.values(obj)) {
            const r = findMatches(v, depth + 1);
            if (r.length > 0) return r;
          }
          return [];
        };
        matches = findMatches(d);
      }
    }

    await page.close();

    for (const m of matches) {
      const match = m.match || m;
      const t1 =
        match.teams?.[0]?.team?.abbreviation?.toUpperCase() || "";
      const t2 =
        match.teams?.[1]?.team?.abbreviation?.toUpperCase() || "";
      if (
        [t1, t2].includes(team1Short.toUpperCase()) &&
        [t1, t2].includes(team2Short.toUpperCase())
      ) {
        const result = {
          matchId: String(match.objectId),
          seriesId: String(match.series?.objectId || ""),
          slug: match.series?.slug || "",
        };
        matchLookupCache.set(key, result);
        return result;
      }
    }
  } catch {}

  return null;
}

export async function closeBrowser() {
  if (browser) {
    await browser.close();
    browser = null;
  }
}
