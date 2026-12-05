# G3Q Quiz Automation

Playwright + Gemini AI automation for `https://quiz.g3q.ai/practice-quiz#gb2`.

## Setup

1. Copy `.env.example` to `.env` and add your `GEMINI_API_KEY`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Install dependencies & Chromium (if not already installed):
   ```powershell
   npm install
   npx playwright install chromium
   ```
3. Run the automation:
   ```powershell
   npm start
   ```

## How It Works

- Opens Chromium with a persistent profile (`./user-data`) so your login session is saved after the first login.
- Waits for you to log in and start the quiz.
- Automatically detects and solves all 4 question types (MCQ, True/False, Match/Drop, Arrange in Order) using Gemini, clicks **Submit**, and clicks **Next question** until the **Result - Score** page.
