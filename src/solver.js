import { GoogleGenAI, Type } from '@google/genai';

const API_KEYS = [
  ...(process.env.GEMINI_API_KEYS ? process.env.GEMINI_API_KEYS.split(',').map((k) => k.trim()) : []),
  process.env.GEMINI_API_KEY,
  process.env.GEMINI_API_KEY_2,
  process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4,
].filter(Boolean);

const clients = API_KEYS.map((apiKey) => new GoogleGenAI({ apiKey }));
let currentClientIndex = 0;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const GROQ_API_KEY = process.env.GROQ_API_KEY?.trim();
const GROQ_MODEL = process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-120b';
const VERIFY_COUNT = Math.max(1, Number(process.env.VERIFY_COUNT || 3));

const USE_SEARCH = process.env.USE_SEARCH === 'true';
const USE_AI = process.env.USE_AI !== 'false';

function shuffledIndices(length) {
  const arr = Array.from({ length }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function callGroq(prompt, temperature = 0) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content:
            'You are an expert on Indian & Gujarat government schemes, history, and general knowledge. Carefully verify every fact, date, number, and grammatical fit (e.g., date in a date blank, city in a city blank) before answering. Always respond with valid JSON matching the requested schema.',
        },
        { role: 'user', content: prompt },
      ],
      response_format: { type: 'json_object' },
      temperature,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Groq API error ${res.status}: ${text}`);
  }
  const data = await res.json();
  return data.choices[0].message.content;
}

/**
 * Run a solver query VERIFY_COUNT times in parallel and return the majority-vote JSON result.
 */
async function solveWithConsensus(params) {
  if (VERIFY_COUNT <= 1) {
    const res = await generateWithRetry(params);
    return JSON.parse(res.text);
  }

  const attempts = Array.from({ length: VERIFY_COUNT }, (_, i) =>
    generateWithRetry(params, 5, i === 0 ? 0 : 0.2)
      .then((r) => JSON.parse(r.text))
      .catch((err) => {
        console.warn('  [Consensus attempt failed]:', err.message);
        return null;
      })
  );

  const results = (await Promise.all(attempts)).filter(Boolean);
  if (results.length === 0) {
    throw new Error('All consensus attempts failed');
  }

  const counts = new Map();
  for (const r of results) {
    const key = JSON.stringify(r);
    counts.set(key, { count: (counts.get(key)?.count || 0) + 1, value: r });
  }

  let best = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) {
      best = entry;
    }
  }
  return best.value;
}

async function generateWithRetry(params, retries = 5, temperature = 0) {
  if (GROQ_API_KEY) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const text = await callGroq(params.contents, temperature);
        return { text };
      } catch (err) {
        const isDailyLimit = /tokens per day|TPD/i.test(err.message);
        const isRetryable = !isDailyLimit && /429|5\d\d|rate_limit|timeout/i.test(err.message);
        if (isRetryable && attempt < retries) {
          const delay = Math.min(2000 * 2 ** attempt, 15000);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        if (clients.length > 0) {
          console.warn('  [Groq failed, falling back to Gemini]:', err.message);
          break;
        }
        throw err;
      }
    }
  }
  const requestParams = USE_SEARCH
    ? {
        ...params,
        config: {
          ...params.config,
          tools: [{ googleSearch: {} }],
        },
      }
    : params;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const client = clients[currentClientIndex];
    try {
      return await client.models.generateContent(requestParams);
    } catch (err) {
      const status = err?.status || err?.code;
      if ((status === 503 || status === 429) && attempt < retries) {
        if (clients.length > 1) {
          currentClientIndex = (currentClientIndex + 1) % clients.length;
          console.warn(`  [Gemini] ${status} error, switching to API key #${currentClientIndex + 1}...`);
          await new Promise((r) => setTimeout(r, 500));
        } else {
          const delayMs = 1500 * Math.pow(2, attempt);
          console.warn(`  [Gemini] ${status} temporary error, retrying in ${delayMs}ms...`);
          await new Promise((r) => setTimeout(r, delayMs));
        }
        continue;
      }
      throw err;
    }
  }
}

/**
 * Solve a Multiple Choice Question (MCQ).
 * @param {string} question
 * @param {string[]} options
 * @returns {Promise<number>} 0-based index of the correct option
 */
export async function solveMCQ(question, options) {
  if (!USE_AI) {
    return Math.floor(Math.random() * options.length);
  }
  const prompt = `Answer this multiple choice question accurately.
Question: ${question}
Options:
${options.map((opt, i) => `${i}: ${opt}`).join('\n')}

Return JSON: {"index": <0-based integer of the correct option>}`;

  const data = await solveWithConsensus({
    model: MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          index: { type: Type.INTEGER, description: '0-based index of the correct option' },
        },
        required: ['index'],
      },
    },
  });

  return data.index;
}

/**
 * Solve a True/False question.
 * @param {string} question
 * @returns {Promise<'True' | 'False'>}
 */
export async function solveTrueFalse(question) {
  if (!USE_AI) {
    return Math.random() < 0.5 ? 'True' : 'False';
  }
  const prompt = `Determine whether the following statement is True or False.
Statement: ${question}

Return JSON: {"answer": "True"} or {"answer": "False"}`;

  const data = await solveWithConsensus({
    model: MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          answer: { type: Type.STRING, enum: ['True', 'False'] },
        },
        required: ['answer'],
      },
    },
  });

  return data.answer;
}

/**
 * Solve a Match-the-following question.
 * @param {string} question
 * @param {string[]} leftItems
 * @param {string[]} rightOptions
 * @returns {Promise<Array<{ leftIndex: number, optionIndex: number }>>}
 */
export async function solveMatch(question, leftItems, rightOptions) {
  if (!USE_AI) {
    const order = shuffledIndices(rightOptions.length);
    return leftItems.map((_, i) => ({
      leftIndex: i,
      optionIndex: order[i % order.length],
    }));
  }
  const prompt = `Match each item on the left with the correct option on the right.
Question: ${question}
Left items:
${leftItems.map((item, i) => `${i}: ${item}`).join('\n')}

Right options:
${rightOptions.map((opt, i) => `${i}: ${opt}`).join('\n')}

Return JSON: {"pairs": [{"leftIndex": 0, "optionIndex": 0}, ...]}`;

  const data = await solveWithConsensus({
    model: MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          pairs: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                leftIndex: { type: Type.INTEGER },
                optionIndex: { type: Type.INTEGER },
              },
              required: ['leftIndex', 'optionIndex'],
            },
          },
        },
        required: ['pairs'],
      },
    },
  });

  return data.pairs;
}

/**
 * Solve an Arrange-in-order question.
 * @param {string} question
 * @param {string[]} items Current items in top-to-bottom order
 * @returns {Promise<number[]>} Array of 0-based indices in the correct top-to-bottom order
 */
export async function solveArrange(question, items) {
  if (!USE_AI) {
    return shuffledIndices(items.length);
  }
  const prompt = `Arrange the following items in the correct logical/chronological order.
Question: ${question}
Items (current order):
${items.map((item, i) => `${i}: ${item}`).join('\n')}

Return JSON: {"order": [<0-based integers from first (top) to last (bottom)>]}`;

  const data = await solveWithConsensus({
    model: MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          order: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
          },
        },
        required: ['order'],
      },
    },
  });

  return data.order;
}

/**
 * Solve a Fill-in-the-blank question (supports 1 or more blanks like ___ 1, ___ 2).
 * @param {string} sentenceWithBlanks
 * @param {string[]} options
 * @returns {Promise<number[]>} Array of 0-based option indices for blank 1, blank 2, etc.
 */
export async function solveFillBlank(sentenceWithBlanks, options, blankCount = 1) {
  if (!USE_AI) {
    return shuffledIndices(options.length).slice(0, blankCount);
  }
  const prompt = `Fill in the ${blankCount} blank(s) in the following sentence using the given options.
Sentence: ${sentenceWithBlanks}
Options:
${options.map((opt, i) => `${i}: ${opt}`).join('\n')}

Return JSON: {"indices": [<exactly ${blankCount} 0-based integers corresponding to each blank in order>]}`;

  const data = await solveWithConsensus({
    model: MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          indices: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
          },
        },
        required: ['indices'],
      },
    },
  });

  return data.indices;
}
