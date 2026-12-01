const hits = new Map();
const imgHits = new Map();

const STYLE_MAP = { Realistic: "photorealistic, highly detailed", Anime: "anime", "Digital Art": "digital art", "3D Render": "3D render", Sketch: "pencil sketch" };
const RATIO_HINT = { "16:9": "wide cinematic landscape composition", "9:16": "tall vertical composition", "4:5": "portrait composition" };
const FILE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"];

function buildPrompt({ mode, text, o1, o2 }, hasImg) {
  let p = null;
  if (mode === "email")
    p = `You are an expert email writer. Write a ${o2.toLowerCase()} email in a ${o1.toLowerCase()} tone about the following. Include a subject line, greeting and sign-off. Output only the email.\n\nTopic: ${text}`;
  if (mode === "caption")
    p = `You are a social media copywriter. Write 3 different caption options for ${o1} with a ${o2.toLowerCase()} vibe, with fitting emojis and hashtags suited to the platform. Number them 1 to 3. Output only the captions.\n\nPost: ${text}`;
  if (mode === "notes")
    p = `You are a helpful study tutor. Turn the following text or topic into: ${o1}. Detail level: ${o2}. Be accurate, clear and well organised. Use plain text with simple dashes for lists, no markdown symbols like ** or #.\n\nContent:\n${text}`;
  if (mode === "translate")
    p = `Translate the following text from ${o1 === "Auto-Detect" ? "its original language" : o1} into ${o2}. Keep the meaning and tone. Output only the translation.\n\nText: ${text}`;
  if (mode === "rewrite")
    p = `Rewrite the following text. Style: ${o1}. Output format: ${o2}. Keep the original meaning. Output only the rewritten text.\n\nText: ${text}`;
  if (p && hasImg) p += "\n\n(An image is attached. Use it as context.)";
  return p;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 20) return res.status(429).json({ error: "Too many requests. Please wait a minute." });
  recent.push(now);
  hits.set(ip, recent);

  const b = req.body || {};
  const gkey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const gurl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  // ---------- Image generation (Cloudflare Workers AI) ----------
  if (String(b.mode || "") === "image") {
    const text = String(b.text || "").trim().slice(0, 600);
    const style = String(b.o1 || "").slice(0, 40);
    const ratio = String(b.o2 || "").slice(0, 10);
    if (!text) return res.status(400).json({ error: "Please describe the image." });

    const day = (imgHits.get(ip) || []).filter((t) => now - t < 86400000);
    if (day.length >= 5)
      return res.status(429).json({ error: "Daily free image limit reached. Please try again tomorrow." });

    const token = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
    const acct = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
    if (!token || !acct) return res.status(500).json({ error: "Image tool is not configured yet." });

    const styleText = STYLE_MAP[style] || (style && style !== "Default" ? style : "");
    const hint = RATIO_HINT[ratio] || "";
    let finalPrompt = [text, styleText, hint].filter(Boolean).join(", ");

    const ref = typeof b.refImage === "string" ? b.refImage : "";
    if (ref) {
      if (ref.length > 3500000) return res.status(413).json({ error: "That photo is too large. Please use a smaller one." });
      if (!gkey) return res.status(500).json({ error: "Server is not configured yet." });
      try {
        const gr = await fetch(gurl, {
          method: "POST",
          signal: AbortSignal.timeout(25000),
          headers: { "Content-Type": "application/json", "x-goog-api-key": gkey },
          body: JSON.stringify({
            contents: [{ parts: [
              { inlineData: { mimeType: "image/jpeg", data: ref } },
              { text: `Look at this image. Write ONE detailed text-to-image prompt (max 90 words) that recreates its subject and composition with this change applied: "${text}". Preferred style: ${styleText || "Default"}. Output only the prompt.` },
            ] }],
            generationConfig: { maxOutputTokens: 300 },
          }),
        });
        const gd = await gr.json().catch(() => ({}));
        const p = ((gd.candidates && gd.candidates[0] && gd.candidates[0].content && gd.candidates[0].content.parts) || [])
          .map((x) => x.text || "").join("").trim();
        if (!gr.ok || !p) return res.status(502).json({ error: "Could not read that photo. Please try another one." });
        finalPrompt = [p.slice(0, 1400), hint].filter(Boolean).join(", ");
      } catch (e) {
        return res.status(502).json({ error: "Reading the photo timed out. Please try again." });
      }
    }

    try {
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acct)}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
        {
          method: "POST",
          signal: AbortSignal.timeout(40000),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: finalPrompt.slice(0, 2000), steps: 4 }),
        }
      );
      const d = await r.json().catch(() => ({}));
      const img = d && d.result && d.result.image;
      if (!r.ok || !img) {
        const msg = d && d.errors && d.errors[0] && d.errors[0].message;
        const bad = r.status === 401 || r.status === 403 || /authentication|permission/i.test(msg || "");
        return res.status(502).json({
          error: bad
            ? "Image service rejected the Cloudflare token or Account ID. Please check both in Vercel settings."
            : "Image error: " + (msg || r.status),
        });
      }
      day.push(now);
      imgHits.set(ip, day);
      return res.status(200).json({ image: "data:image/jpeg;base64," + img });
    } catch (e) {
      return res.status(502).json({ error: "Image request failed or timed out. Please try again." });
    }
  }

  // ---------- Text, chat and file tools (Gemini) ----------
  if (!gkey) return res.status(500).json({ error: "Server is not configured yet." });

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
    if (fileText) last.parts[0].text = "Attached file content:\n" + fileText + "\n\n---\n" + last.parts[0].text;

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
    const ri = typeof b.refImage === "string" ? b.refImage : "";
    if (ri.length > 3500000) return res.status(413).json({ error: "That image is too large. Please use a smaller one." });
    const prompt = clean.text ? buildPrompt(clean, !!ri) : null;
    if (!prompt) return res.status(400).json({ error: "Please enter some text." });
    const parts = [{ text: prompt }];
    if (ri) parts.unshift({ inlineData: { mimeType: "image/jpeg", data: ri } });
    payload = { contents: [{ parts }], generationConfig: { maxOutputTokens: 2000 } };
  }

  try {
    const r = await fetch(gurl, {
      method: "POST",
      signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": gkey },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!r.ok) return res.status(502).json({ error: "AI error: " + ((d.error && d.error.message) || r.status) });
    const out = (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    return res.status(200).json({ text: out || "No text came back. Please try again." });
  } catch (e) {
    return res.status(502).json({ error: "Request failed or timed out: " + (e && e.message ? e.message : "unknown") });
  }
};
