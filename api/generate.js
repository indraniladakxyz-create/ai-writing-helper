const hits = new Map();
const imgHits = new Map();

function buildPrompt({ mode, text, o1, o2 }) {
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

const FILE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"];

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 20) return res.status(429).json({ error: "Too many requests. Please wait a minute." });
  recent.push(now);
  hits.set(ip, recent);

  const b = req.body || {};

  // ---------- Image generation (Cloudflare Workers AI, free tier) ----------
  if (String(b.mode || "") === "image") {
    const text = String(b.text || "").trim().slice(0, 600);
    const style = String(b.o1 || "").slice(0, 40);
    if (!text) return res.status(400).json({ error: "Please describe the image." });

    const day = (imgHits.get(ip) || []).filter((t) => now - t < 86400000);
    if (day.length >= 5)
      return res.status(429).json({ error: "Daily free image limit reached. Please try again tomorrow." });

    const token = process.env.CLOUDFLARE_API_TOKEN;
    const acct = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!token || !acct) return res.status(500).json({ error: "Image tool is not configured yet." });

    try {
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${acct}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
        {
          method: "POST",
          signal: AbortSignal.timeout(40000),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: style && style !== "Default" ? `${text}, ${style} style` : text,
            steps: 4,
          }),
        }
      );
      const d = await r.json().catch(() => ({}));
      const img = d && d.result && d.result.image;
      if (!r.ok || !img) {
        const msg = d && d.errors && d.errors[0] && d.errors[0].message;
        return res.status(502).json({ error: "Image error: " + (msg || r.status) });
      }
      day.push(now);
      imgHits.set(ip, day);
      return res.status(200).json({ image: "data:image/jpeg;base64," + img });
    } catch (e) {
      return res.status(502).json({ error: "Image request failed or timed out. Please try again." });
    }
  }

  // ---------- Text, chat and file tools (Gemini) ----------
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: "Server is not configured yet." });
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  let payload;

  if (String(b.mode || "") === "chat") {
    let msgs = Array.isArray(b.messages) ? b.messages.slice(-12) : [];
    msgs = msgs
      .map((m) => ({
        role: m && m.role === "model" ? "model" : "user",
        text: String((m && m.text) || "").slice(0, 3000),
      }))
      .filter((m) => m.text.trim());
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== "user")
      return res.status(400).json({ error: "Please type a message." });

    const contents = msgs.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
    const last = contents[contents.length - 1];

    const fileText = String(b.fileText || "").slice(0, 20000);
    if (fileText) {
      last.parts[0].text = "Attached file content:\n" + fileText + "\n\n---\n" + last.parts[0].text;
    }

    const f = b.file;
    if (f && typeof f.data === "string") {
      if (!FILE_TYPES.includes(f.mime)) return res.status(400).json({ error: "This file type is not supported." });
      if (f.data.length > 4000000) return res.status(413).json({ error: "That file is too large. Please use a smaller one." });
      last.parts.unshift({ inlineData: { mimeType: f.mime, data: f.data } });
    }

    payload = {
      systemInstruction: {
        parts: [{ text: "You are INDRANIL AI, a friendly and helpful assistant created by Indranil Adak. Chat naturally, remember the conversation, and answer clearly and accurately. If an image or file is attached, use it to answer. Keep replies concise unless more detail is needed. Use plain text, no markdown symbols like ** or #." }],
      },
      contents,
      generationConfig: { maxOutputTokens: 2000 },
    };
  } else {
    const clean = {
      mode: String(b.mode || ""),
      text: String(b.text || "").slice(0, 6000),
      o1: String(b.o1 || "").slice(0, 60),
      o2: String(b.o2 || "").slice(0, 60),
    };
    const prompt = clean.text ? buildPrompt(clean) : null;
    if (!prompt) return res.status(400).json({ error: "Please enter some text." });
    payload = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 2000 },
    };
  }

  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        signal: AbortSignal.timeout(30000),
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(payload),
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
