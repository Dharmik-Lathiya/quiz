import fs from 'node:fs';
import path from 'node:path';

const KB_PATH = path.resolve('./questions.json');

function normalizeKey(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

export function loadKB() {
  try {
    if (fs.existsSync(KB_PATH)) {
      return JSON.parse(fs.readFileSync(KB_PATH, 'utf8'));
    }
  } catch {
    // ignore corrupt file
  }
  return {};
}

export function getSavedAnswer(question) {
  const kb = loadKB();
  return kb[normalizeKey(question)] || null;
}

export function saveQuestionAnswer(question, entry) {
  const kb = loadKB();
  const key = normalizeKey(question);
  if (!key) return;
  kb[key] = {
    ...entry,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(KB_PATH, JSON.stringify(kb, null, 2), 'utf8');
}
