const hits = new Map();

function buildPrompt({ mode, text, o1, o2 }) {
  if (mode === "ask")
    return `You are INDRANIL ADAK AI, a helpful and friendly assistant. Answer the question clearly and accurately. Keep it concise unless more detail is needed. Use plain text, no markdown symbols like ** or #.\n\nQuestion: ${text}`;
  if (mode === "email")
    return `You are an expert email writer. Write a ${o2.toLowerCase()} email in a ${o1.toLowerCase()} tone about the following. Include a subject line, greeting and sign-off. Output only the email.\n\nTopic: ${text}`;
  if (mode === "caption")
    return `You are a social media copywriter. Write 3 different caption options for ${o1} in a ${o2.toLowerCase()} style, with fitting emojis and hashtags suited to the platform. Number them 1 to 3. Output only the captions.\n\nPost: ${text}`;
  if (mode === "notes")
    return `You are a helpful study tutor. Turn the following text or topic into: ${o1}. Be accurate, clear and well organised. Use plain text with simple dashes for lists, no markdown symbols like ** or #.\n\nContent:\n${text}`;
  if (mode === "translate")
    return `Translate the following text into ${o1}. Keep the meaning and tone. Output only the translation.\n\nText: ${text}`;
  if (mode === "rewrite")
    return `Rewrite the following text: ${o1}. Keep the original meaning. Output only the rewritten text.\n\nText: ${text}`;
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 10) return res.status(429).json({ error: "Too many requests. Please wait a minute." });
  recent.push(now);
  hits.set(ip, recent);

  const b = req.body || {};
  const clean = {
    mode: String(b.mode || ""),
    text: String(b.text || "").slice(0, 6000),
    o1: String(b.o1 || "").slice(0, 60),
    o2: String(b.o2 || "").slice(0, 60),
  };
  const prompt = clean.text ? buildPrompt(clean) : null;
  if (!prompt) return res.status(400).json({ error: "Please enter some text." });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: "Server is not configured yet." });
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        signal: AbortSignal.timeout(25000),
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 2000 },
        }),
      }
    );
    const d = await r.json();
    if (!r.ok) return res.status(502).json({ error: "AI error: " + ((d.error && d.error.message) || r.status) });
    const out = (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    return res.status(200).json({ text: out || "No text came back. Please try again." });
  } catch (e) {
    return res.status(502).json({ error: "Request failed or timed out: " + (e && e.message ? e.message : "unknown") });
  }
};
