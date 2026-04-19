// Cricbuzz API — rich commentary, miniscore, win probability
// Copied from commentary/src/cricbuzz.ts

import type {
  CricbuzzCommentary,
  CricbuzzMiniscore,
  CricbuzzPlayerInfo,
  CricbuzzBowlerInfo,
  CricbuzzTeamInfo,
  WinProbability,
  CricbuzzData,
} from "../types.js";

const CB_IMG = "https://static.cricbuzz.com/a/img/v1";
function playerImg(id: number): string { return `${CB_IMG}/256x256/i1/c${id}/i.jpg`; }
function teamImg(id: number): string { return `${CB_IMG}/100x100/i1/c${id}/i.jpg`; }

const matchIdMap = new Map<string, string>();

async function fetchJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  return res.json();
}

export async function findCricbuzzMatchId(
  crexMatchId: string,
  team1Short: string,
  team2Short: string
): Promise<string | null> {
  if (matchIdMap.has(crexMatchId)) return matchIdMap.get(crexMatchId)!;

  try {
    const res = await fetch(
      "https://www.cricbuzz.com/cricket-match/live-scores",
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        },
        signal: AbortSignal.timeout(10_000),
      }
    );
    const html = await res.text();

    const matchIds = [...html.matchAll(/live-cricket-scores\/(\d+)/g)]
      .map((m) => m[1])
      .filter((v, i, a) => a.indexOf(v) === i);

    for (const cbId of matchIds) {
      const data = await fetchJson(
        `https://m.cricbuzz.com/api/mcenter/comm/${cbId}`
      );
      if (!data?.matchHeader) continue;

      const mh = data.matchHeader;
      const t1 = mh.team1?.shortName ?? "";
      const t2 = mh.team2?.shortName ?? "";

      const teams = [t1.toUpperCase(), t2.toUpperCase()];
      if (
        teams.includes(team1Short.toUpperCase()) &&
        teams.includes(team2Short.toUpperCase())
      ) {
        matchIdMap.set(crexMatchId, cbId);
        return cbId;
      }
    }
  } catch {
    // Silently fail
  }

  return null;
}

export async function getCricbuzzData(
  cbMatchId: string
): Promise<CricbuzzData | null> {
  try {
    const data = await fetchJson(
      `https://m.cricbuzz.com/api/mcenter/comm/${cbMatchId}`
    );
    if (!data) return null;

    const mc = data.matchCommentary ?? {};
    const commentary: CricbuzzCommentary[] = Object.values(mc)
      .map((item: any) => ({
        text: stripHtml(item.commText ?? ""),
        overBall: item.ballMetric ?? null,
        batsmanName: item.batsmanDetails?.playerName ?? "",
        bowlerName: item.bowlerDetails?.playerName ?? "",
        event: item.event ?? [],
        timestamp: item.timestamp ?? 0,
      }))
      .sort(
        (a: CricbuzzCommentary, b: CricbuzzCommentary) =>
          b.timestamp - a.timestamp
      );

    const ms = data.miniscore;
    const miniscore: CricbuzzMiniscore | null = ms
      ? {
          status: ms.status ?? "",
          batsmanStriker: ms.batsmanStriker
            ? {
                id: ms.batsmanStriker.id,
                name: ms.batsmanStriker.name,
                runs: ms.batsmanStriker.runs,
                balls: ms.batsmanStriker.balls,
                fours: ms.batsmanStriker.fours,
                sixes: ms.batsmanStriker.sixes,
                strikeRate: ms.batsmanStriker.strikeRate,
                imageUrl: playerImg(ms.batsmanStriker.id),
              }
            : null,
          batsmanNonStriker: ms.batsmanNonStriker
            ? {
                id: ms.batsmanNonStriker.id,
                name: ms.batsmanNonStriker.name,
                runs: ms.batsmanNonStriker.runs,
                balls: ms.batsmanNonStriker.balls,
                fours: ms.batsmanNonStriker.fours,
                sixes: ms.batsmanNonStriker.sixes,
                strikeRate: ms.batsmanNonStriker.strikeRate,
                imageUrl: playerImg(ms.batsmanNonStriker.id),
              }
            : null,
          bowlerStriker: ms.bowlerStriker
            ? {
                id: ms.bowlerStriker.id,
                name: ms.bowlerStriker.name,
                overs: ms.bowlerStriker.overs,
                maidens: ms.bowlerStriker.maidens,
                runs: ms.bowlerStriker.runs,
                wickets: ms.bowlerStriker.wickets,
                economy: ms.bowlerStriker.economy,
                imageUrl: playerImg(ms.bowlerStriker.id),
              }
            : null,
        }
      : null;

    const wp = data.winProbability;
    const winProbability: WinProbability | null = wp
      ? {
          team1: {
            shortName: wp.team1?.shortName ?? "",
            percent: wp.team1?.percent ?? 0,
          },
          team2: {
            shortName: wp.team2?.shortName ?? "",
            percent: wp.team2?.percent ?? 0,
          },
        }
      : null;

    // Extract team info with logos
    const mh = data.matchHeader;
    const team1: CricbuzzTeamInfo | null = mh?.team1
      ? { id: mh.team1.id, shortName: mh.team1.shortName ?? "", logoUrl: teamImg(mh.team1.id) }
      : null;
    const team2: CricbuzzTeamInfo | null = mh?.team2
      ? { id: mh.team2.id, shortName: mh.team2.shortName ?? "", logoUrl: teamImg(mh.team2.id) }
      : null;

    return { commentary, miniscore, winProbability, cricbuzzMatchId: cbMatchId, team1, team2 };
  } catch {
    return null;
  }
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}
