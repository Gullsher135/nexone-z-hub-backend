// Optional AI drafts (Google Gemini). Without GEMINI_API_KEY the rest of the app works as before.
const PROMPTS = {
  notice: 'Write a short, clear office notice. Plain text only.',
  task: 'Write brief task details: the goal and a few steps. Plain text only.',
  project: 'Write a 3 to 4 sentence description for this project. Plain text only.',
  quiz: 'Write multiple choice questions. Reply with only a JSON array of {"text":string,"options":[4 strings],"correctIndex":0-3}.',
};

export async function draft(req, res) {
  const { type, input } = req.body || {};
  if (!Object.hasOwn(PROMPTS, type) || !String(input || '').trim()) return res.status(400).json({ message: 'Type a title or topic first.' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ message: 'AI is not set up yet. Add GEMINI_API_KEY on the server.' });
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PROMPTS[type] }] },
        contents: [{ parts: [{ text: String(input).slice(0, 3000) }] }],
        ...(type === 'quiz' && { generationConfig: { responseMimeType: 'application/json' } }),
      }),
    });
    if (!r.ok) {
      console.error('AI error', r.status, await r.text());
      return res.status(502).json({ message: r.status === 429 ? 'Free AI limit reached. Try again later.' : 'AI request failed. Check the server logs.' });
    }
    const data = await r.json();
    const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('empty reply');
    if (type !== 'quiz') return res.json({ text });
    const questions = JSON.parse(text).filter((q) => q?.text && Array.isArray(q.options) && q.options.length === 4 && [0, 1, 2, 3].includes(q.correctIndex));
    if (!questions.length) throw new Error('no usable questions');
    return res.json({ questions });
  } catch (e) {
    console.error('AI error', e.message);
    return res.status(502).json({ message: 'AI could not make a draft. Please try again.' });
  }
}
