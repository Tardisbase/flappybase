const PLAY_CONTRACT = "0xd0eeb68dcc644910a3bde6693eae7ef1016eb408";
const BASE_RPCS = [
  "https://mainnet.base.org",
  "https://base.drpc.org",
  "https://1rpc.io/base"
];

function getCurrentWeekKey() {
  const now = new Date();
  const utc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() - day + 1);
  return utc.toISOString().slice(0, 10);
}

function isValidWallet(addr) {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{40}$/.test(addr);
}

async function fetchOnChainBestScore(wallet) {
  const cleanAddr = wallet.slice(2).toLowerCase().padStart(64, "0");
  const data = "0x5600a7f6" + cleanAddr;

  for (const rpc of BASE_RPCS) {
    try {
      const res = await fetch(rpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to: PLAY_CONTRACT, data }, "latest"]
        })
      });
      const json = await res.json();
      if (json && typeof json.result === "string" && json.result.startsWith("0x")) {
        const val = BigInt(json.result);
        if (val > 0n && val < 1000000000n) return Number(val);
        return 0;
      }
    } catch {}
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: "Missing Supabase environment variables" });
  }

  const headers = {
    "apikey": serviceKey,
    "Authorization": `Bearer ${serviceKey}`,
    "Content-Type": "application/json"
  };

  const weekKey = getCurrentWeekKey();

  try {
    if (req.method === "GET") {
      const [weeklyResp, diamondsResp] = await Promise.all([
        fetch(
          `${supabaseUrl}/rest/v1/weekly_scores?week_key=eq.${encodeURIComponent(weekKey)}&select=wallet,best_score&order=best_score.desc,updated_at.asc&limit=15`,
          { headers }
        ),
        fetch(
          `${supabaseUrl}/rest/v1/diamond_ranks?select=wallet,diamonds&order=diamonds.desc,updated_at.asc&limit=15`,
          { headers }
        )
      ]);

      const weekly = weeklyResp.ok ? await weeklyResp.json() : [];
      const diamonds = diamondsResp.ok ? await diamondsResp.json() : [];

      return res.status(200).json({
        weekKey,
        weekly: Array.isArray(weekly) ? weekly : [],
        diamonds: Array.isArray(diamonds) ? diamonds : []
      });
    }

    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
      const wallet = String(body.wallet || "").toLowerCase();
      if (!isValidWallet(wallet)) {
        return res.status(400).json({ error: "Invalid wallet address" });
      }

      const submittedScore = Math.max(0, Math.floor(Number(body.score || 0)));
      const verifiedChainScore = await fetchOnChainBestScore(wallet);
      const finalScore = verifiedChainScore !== null
        ? Math.max(verifiedChainScore, submittedScore)
        : submittedScore;

      const rawDiamonds = Number(body.diamonds);
      const safeDiamonds = Number.isFinite(rawDiamonds) && rawDiamonds >= 0
        ? Math.min(rawDiamonds, 1000000000)
        : null;

      if (finalScore > 0) {
        const existingRes = await fetch(
          `${supabaseUrl}/rest/v1/weekly_scores?week_key=eq.${encodeURIComponent(weekKey)}&wallet=eq.${encodeURIComponent(wallet)}&select=best_score`,
          { headers }
        );
        const existingRows = existingRes.ok ? await existingRes.json() : [];
        const prevBest = Array.isArray(existingRows) && existingRows[0] ? Number(existingRows[0].best_score || 0) : 0;
        const nextBest = Math.max(prevBest, finalScore);

        await fetch(`${supabaseUrl}/rest/v1/weekly_scores?on_conflict=week_key,wallet`, {
          method: "POST",
          headers: { ...headers, "Prefer": "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify([{
            week_key: weekKey,
            wallet,
            best_score: nextBest,
            updated_at: new Date().toISOString()
          }])
        });
      }

      if (safeDiamonds !== null) {
        await fetch(`${supabaseUrl}/rest/v1/diamond_ranks?on_conflict=wallet`, {
          method: "POST",
          headers: { ...headers, "Prefer": "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify([{
            wallet,
            diamonds: Math.round(safeDiamonds * 10) / 10,
            updated_at: new Date().toISOString()
          }])
        });
      }

      return res.status(200).json({ ok: true, weekKey, bestScore: finalScore });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: "Leaderboard server error", detail: String(err.message || err) });
  }
}
