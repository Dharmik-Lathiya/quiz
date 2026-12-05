import 'dotenv/config';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';
import {
  solveMCQ,
  solveTrueFalse,
  solveMatch,
  solveArrange,
  solveFillBlank,
} from './solver.js';
import { getSavedAnswer, saveQuestionAnswer } from './kb.js';

const MODE = (process.env.MODE || 'practice').toLowerCase();
const QUIZ_URL =
  MODE === 'live'
    ? process.env.LIVE_URL || process.env.QUIZ_URL || 'https://quiz.g3q.ai/'
    : process.env.QUIZ_URL || 'https://quiz.g3q.ai/practice-quiz#gb2';
const USER_DATA_DIR = path.resolve('./user-data');

if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEYS) {
  console.error('Error: Set GROQ_API_KEY or GEMINI_API_KEY in .env');
  process.exit(1);
}

function getSubmitButton(page) {
  return page.locator('[data-testid="quiz-submit-button"]:visible').first();
}

/**
 * Drag an element from sourceBox to targetBox using smooth mouse steps.
 */
async function dragAndDropByBox(page, sourceBox, targetBox) {
  const startX = sourceBox.x + sourceBox.width / 2;
  const startY = sourceBox.y + sourceBox.height / 2;
  const endX = targetBox.x + targetBox.width / 2;
  const endY = targetBox.y + targetBox.height / 2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 15 });
  await page.mouse.up();
  await page.waitForTimeout(250);
}

/**
 * Detect the current question type on the page (supports English & Gujarati).
 */
async function detectQuestionType(page) {
  const card = page.locator('[data-quiz-question-card="true"]');
  const cardText = (await card.count()) ? await card.innerText() : await page.locator('body').innerText();

  if (/___\s*\d+/.test(cardText)) {
    return 'fill_blank';
  }
  if (
    cardText.includes('Drop here') ||
    cardText.includes('Select an option below') ||
    cardText.includes('અહીં મૂકો')
  ) {
    return 'match';
  }
  const hasDraggables =
    (await card.locator('[draggable="true"], [data-rbd-draggable-id], [class*="cursor-grab"], [role="listitem"]').count()) > 0;
  if (
    cardText.includes('Drag to rearrange') ||
    /ક્રમ(માં|ને)?\s*ગોઠવો/.test(cardText) ||
    hasDraggables
  ) {
    return 'arrange';
  }
  const hasTrue = (await card.getByText(/^(True|સાચું)$/i).count()) > 0;
  const hasFalse = (await card.getByText(/^(False|ખોટું)$/i).count()) > 0;
  if (hasTrue && hasFalse) {
    return 'true_false';
  }
  return 'mcq';
}

async function getQuestionText(page) {
  const card = page.locator('[data-quiz-question-card="true"]');
  if (await card.count()) {
    const firstBlock = card.locator('h1, h2, h3, p, div').first();
    return (await firstBlock.innerText()).trim();
  }
  return '';
}

async function handleFillBlank(page, saved) {
  const card = page.locator('[data-quiz-question-card="true"]');
  const blankButtons = card.locator('button', { hasText: /___\s*\d+/ });
  const optionButtons = card.locator('button[draggable="true"]');

  const sentence = (await card.locator('div').first().innerText()).replace(/\s+/g, ' ').trim();
  const optCount = await optionButtons.count();
  const options = [];
  for (let i = 0; i < optCount; i++) {
    options.push((await optionButtons.nth(i).innerText()).trim());
  }

  const blankCount = await blankButtons.count();
  let selectedAnswers;
  let fromKB = false;
  if (saved?.type === 'fill_blank' && Array.isArray(saved.answers) && saved.answers.length === blankCount) {
    selectedAnswers = saved.answers;
    fromKB = true;
    console.log('  [KB HIT] Using saved Fill Blank answers:', selectedAnswers);
  } else {
    console.log('  [Fill Blank] Sentence:', sentence);
    console.log('  [Fill Blank] Options:', options);
    const indices = await solveFillBlank(sentence, options, blankCount);
    selectedAnswers = indices.map((i) => options[i] ?? '').filter(Boolean);
    console.log('  [Fill Blank] Selected answers:', selectedAnswers);
  }

  for (let b = 0; b < blankCount; b++) {
    const optText = selectedAnswers[b];
    if (!optText) continue;
    await card.getByRole('button', { name: optText, exact: true }).last().click();
    await page.waitForTimeout(150);
    await blankButtons.first().click();
    await page.waitForTimeout(150);
  }

  await getSubmitButton(page).click();
  return { type: 'fill_blank', answers: selectedAnswers, fromKB };
}

async function handleMCQ(page, question, saved) {
  const card = page.locator('[data-quiz-question-card="true"]');
  const optionButtons = card.locator('button:not([data-testid="quiz-submit-button"])');
  const count = await optionButtons.count();

  const options = [];
  for (let i = 0; i < count; i++) {
    options.push((await optionButtons.nth(i).innerText()).trim());
  }

  let idx = -1;
  let fromKB = false;
  if (saved?.type === 'mcq' && typeof saved.answer === 'string') {
    idx = options.findIndex((o) => o === saved.answer);
    if (idx !== -1) {
      fromKB = true;
      console.log(`  [KB HIT] Using saved MCQ answer: ${options[idx]}`);
    }
  }
  if (idx === -1) {
    console.log('  [MCQ] Options:', options);
    idx = await solveMCQ(question, options);
    console.log(`  [MCQ] Selected index ${idx}: ${options[idx]}`);
  }

  await optionButtons.nth(idx).click();
  await getSubmitButton(page).click();
  return { type: 'mcq', answer: options[idx], fromKB };
}

async function handleTrueFalse(page, question, saved) {
  const card = page.locator('[data-quiz-question-card="true"]');
  let answer;
  let fromKB = false;
  if (saved?.type === 'true_false' && saved.answer) {
    answer = saved.answer;
    fromKB = true;
    console.log(`  [KB HIT] Using saved True/False: ${answer}`);
  } else {
    answer = await solveTrueFalse(question);
    console.log(`  [True/False] Answer: ${answer}`);
  }

  const pattern = answer === 'True' ? /^(True|સાચું)$/i : /^(False|ખોટું)$/i;
  await card.getByText(pattern).first().click();
  await getSubmitButton(page).click();
  return { type: 'true_false', answer, fromKB };
}

async function handleMatch(page, question, saved) {
  const card = page.locator('[data-quiz-question-card="true"]');

  const data = await card.evaluate((root) => {
    const dropEls = Array.from(root.querySelectorAll('*')).filter((el) => {
      const t = el.textContent?.trim();
      return el.childNodes.length === 1 && (t === 'Drop here' || t === 'અહીં મૂકો');
    });

    const leftItems = dropEls.map((el) => {
      let box = el;
      while (box && box !== root && !box.previousElementSibling) {
        box = box.parentElement;
      }
      return box?.previousElementSibling?.textContent?.trim() || '';
    });

    const optionEls = Array.from(root.querySelectorAll('button[draggable="true"]'));
    const rightOptions = optionEls.map((el) => el.textContent?.trim() || '').filter(Boolean);

    return { leftItems, rightOptions };
  });

  let textPairs;
  let fromKB = false;
  if (
    saved?.type === 'match' &&
    Array.isArray(saved.pairs) &&
    saved.pairs.length === data.leftItems.length &&
    saved.pairs.every(
      (p) =>
        typeof p.left === 'string' &&
        typeof p.option === 'string' &&
        data.leftItems.includes(p.left) &&
        data.rightOptions.includes(p.option)
    )
  ) {
    textPairs = saved.pairs;
    fromKB = true;
    console.log('  [KB HIT] Using saved Match pairs:', textPairs);
  } else {
    console.log('  [Match] Left:', data.leftItems);
    console.log('  [Match] Options:', data.rightOptions);
    const pairs = await solveMatch(question, data.leftItems, data.rightOptions);
    textPairs = pairs
      .map(({ leftIndex, optionIndex }) => ({
        left: data.leftItems[leftIndex] || '',
        option: data.rightOptions[optionIndex] || '',
      }))
      .filter((p) => p.left && p.option);
    console.log('  [Match] Pairs:', textPairs);
  }

  for (const { left, option } of textPairs) {
    await card.getByText(option, { exact: true }).last().click();
    await page.waitForTimeout(150);
    await card.getByText(left, { exact: true }).first().click();
    await page.waitForTimeout(150);
  }

  await getSubmitButton(page).click();
  return {
    type: 'match',
    pairs: textPairs,
    leftItems: data.leftItems,
    rightOptions: data.rightOptions,
    fromKB,
  };
}

async function handleArrange(page, question, saved) {
  const card = page.locator('[data-quiz-question-card="true"]');
  let draggables = card.locator('[draggable="true"], [data-rbd-draggable-id]');
  if ((await draggables.count()) === 0) {
    draggables = card.locator('[class*="cursor-grab"], [role="listitem"]');
  }

  const cleanItem = (t) => t.replace(/\s*\d+$/, '').trim();

  const getItems = async () => {
    return draggables.evaluateAll((els) =>
      els.map((el) => el.textContent?.replace(/\s+/g, ' ').trim() || '')
    );
  };

  let currentItems = await getItems();
  const initialItems = [...currentItems];
  console.log('  [Arrange] Current:', currentItems);

  let desiredTexts;
  let fromKB = false;
  if (saved?.type === 'arrange' && Array.isArray(saved.orderedTexts) && saved.orderedTexts.length === currentItems.length) {
    desiredTexts = saved.orderedTexts.map(
      (txt) => currentItems.find((c) => cleanItem(c) === cleanItem(txt)) || txt
    );
    fromKB = true;
    console.log('  [KB HIT] Using saved Arrange order:', desiredTexts);
  } else {
    const targetOrder = await solveArrange(question, currentItems);
    console.log('  [Arrange] Target order:', targetOrder);
    desiredTexts = targetOrder.map((idx) => currentItems[idx]);
  }

  for (let targetPos = 0; targetPos < desiredTexts.length; targetPos++) {
    const desiredText = desiredTexts[targetPos];
    currentItems = await getItems();
    const currentPos = currentItems.findIndex(
      (c) => c === desiredText || cleanItem(c) === cleanItem(desiredText)
    );

    if (currentPos !== -1 && currentPos !== targetPos) {
      const sourceBox = await draggables.nth(currentPos).boundingBox();
      const targetBox = await draggables.nth(targetPos).boundingBox();
      if (sourceBox && targetBox) {
        await dragAndDropByBox(page, sourceBox, targetBox);
      }
    }
  }

  await getSubmitButton(page).click();
  return {
    type: 'arrange',
    orderedTexts: desiredTexts.map(cleanItem),
    initialItems: initialItems.map(cleanItem),
    fromKB,
  };
}

async function main() {
  console.log('Launching browser with persistent session...');
  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: process.env.HEADLESS === 'true',
    viewport: { width: 1280, height: 800 },
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(QUIZ_URL, { waitUntil: 'domcontentloaded' });

  console.log(`Mode: ${MODE.toUpperCase()}`);
  if (MODE === 'live') {
    const rl = readline.createInterface({ input, output });
    console.log('\n>>> LIVE MODE: Browser is on hold.');
    console.log('>>> Complete login and navigate to the final round manually.');
    while (true) {
      const answer = (await rl.question('>>> Type "yes" to start quiz automation: ')).trim().toLowerCase();
      if (answer === 'yes' || answer === 'y') break;
    }
    rl.close();
    console.log('>>> Starting automation! Waiting for Submit button...\n');
  } else {
    console.log('\n>>> Please log in (if needed) and start the quiz in the browser.');
    console.log('>>> Waiting for Question 1/10 (Submit button) to appear...\n');
  }

  await getSubmitButton(page).waitFor({ timeout: 0 });

  let kbHits = 0;
  let apiCalls = 0;

  for (let q = 1; q <= 10; q++) {
    console.log(`\n--- Question ${q}/10 ---`);
    await page.waitForTimeout(500);

    const type = await detectQuestionType(page);
    const question = await getQuestionText(page);
    const saved = getSavedAnswer(question);
    console.log(`  Type: ${type}`);
    console.log(`  Question: ${question}`);

    let submitted = null;
    if (type === 'fill_blank') {
      submitted = await handleFillBlank(page, saved);
    } else if (type === 'mcq') {
      submitted = await handleMCQ(page, question, saved);
    } else if (type === 'true_false') {
      submitted = await handleTrueFalse(page, question, saved);
    } else if (type === 'match') {
      submitted = await handleMatch(page, question, saved);
    } else if (type === 'arrange') {
      submitted = await handleArrange(page, question, saved);
    }

    if (submitted?.fromKB) {
      kbHits++;
    } else {
      apiCalls++;
    }

    // Wait for "Did you know?" modal and click "Next question" (English or Gujarati)
    const nextBtn = page
      .locator('button:visible:enabled:not([data-testid="quiz-submit-button"])')
      .filter({ hasText: /next|આગલો|આગળ|નેક્સ્ટ|ચાલુ|પૂર્ણ|result|પરિણામ/i })
      .first();
    await nextBtn.waitFor({ timeout: 15000 });

    const modalText = await page.locator('body').innerText();
    const isCorrect =
      modalText.includes('સાચો જવાબ!') || modalText.includes('Correct Answer!');
    console.log(`  Result: ${isCorrect ? 'CORRECT' : 'INCORRECT'}`);

    if (isCorrect && submitted) {
      const { initialItems: _omit, leftItems: _omitL, rightOptions: _omitR, fromKB: _omitKb, ...toSave } = submitted;
      saveQuestionAnswer(question, toSave);
    } else if (!isCorrect) {
      const correctLine =
        modalText.match(/(?:સાચો જવાબ|Correct Answer)\s*:\s*([^\n]+)/i)?.[1]?.trim() || '';
      if (submitted?.type === 'true_false') {
        saveQuestionAnswer(question, {
          type: 'true_false',
          answer: submitted.answer === 'True' ? 'False' : 'True',
          modalCorrectAnswer: correctLine,
        });
      } else if (submitted?.type === 'arrange' && submitted.initialItems?.length) {
        const nums = correctLine.match(/\d+/g)?.map(Number) || [];
        const orderedTexts = nums.map((n) => submitted.initialItems[n - 1]).filter(Boolean);
        if (orderedTexts.length === submitted.initialItems.length) {
          saveQuestionAnswer(question, {
            type: 'arrange',
            orderedTexts,
          });
        } else {
          saveQuestionAnswer(question, {
            type: 'arrange',
            modalCorrectAnswer: correctLine,
          });
        }
      } else if (submitted?.type === 'match' && submitted.leftItems?.length && submitted.rightOptions?.length) {
        const matches = [...correctLine.matchAll(/(\d+)\s*[→>-]+\s*([A-Z])/gi)];
        const pairs = matches
          .map((m) => {
            const left = submitted.leftItems[Number(m[1]) - 1];
            const option = submitted.rightOptions[m[2].toUpperCase().charCodeAt(0) - 65];
            return left && option ? { left, option } : null;
          })
          .filter(Boolean);
        if (pairs.length === submitted.leftItems.length) {
          saveQuestionAnswer(question, { type: 'match', pairs });
        } else {
          saveQuestionAnswer(question, { type: 'match', modalCorrectAnswer: correctLine });
        }
      } else {
        saveQuestionAnswer(question, {
          type,
          modalCorrectAnswer: correctLine,
        });
      }
    }

    await page.waitForTimeout(300);
    await nextBtn.click();
  }

  // Wait for Result - Score page and log final score
  await page.getByText(/પરિણામ - સ્કોર|Result - Score/i).first().waitFor({ timeout: 15000 });
  const summary = await page.evaluate(() => {
    const text = document.body.innerText;
    const pct = text.match(/(\d+\s*%)/)?.[1] || '';
    const nums = Array.from(document.querySelectorAll('span.font-bold')).map((el) =>
      el.textContent?.trim()
    );
    return { pct, nums };
  });

  console.log('\n=== FINAL RESULT ===');
  console.log(`Score:   ${summary.pct}`);
  if (summary.nums.length >= 3) {
    console.log(`Correct: ${summary.nums[0]}`);
    console.log(`Wrong:   ${summary.nums[1]}`);
    console.log(`Time:    ${summary.nums[2]}`);
  }
  console.log(`KB Hits: ${kbHits} (from questions.json)`);
  console.log(`API:     ${apiCalls} (called AI)`);
  console.log('====================\n');
  await context.close();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
