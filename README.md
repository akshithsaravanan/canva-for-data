# DataTrail

Drop in a spreadsheet, get it cleaned, then ask questions in plain English and build a dashboard from the answers. No SQL and no code.

**[Live demo](https://canva-for-data.onrender.com)**

> The hosted demo runs without an Anthropic API key, so the AI features (column explanations and the chat) are turned off there. Everything else works: cleaning, undoing fixes, grouping columns and downloading. To try the AI, [run it locally](#run-it-locally) with your own key.
>
> It's on a free server that sleeps when idle, so the first load can take up to a minute.

## Why I built it

I'm a former professional athlete, and I wanted to explore 120 years of Olympic results the way a curious runner would: who won the most medals, which countries lead, how things changed over time. I didn't want to write a query to find out.

So I worked backwards from someone with good questions and no technical background. They would want to know how their data was cleaned, whether they can undo it, what each column means, and how an answer was worked out. Those questions became the features.

## What it does

**Cleans your data, and shows its work**
- Empties placeholders like "NA", removes copied rows, standardizes dates, and takes symbols and units out of numbers.
- Splits joined columns, such as "HR-Florida", and matches a second file to the first when they share a column.
- Lists every fix in plain words. You can see the rows it changed and switch it off.
- Already have clean data? Choose "Clean data: No" and it's left as it is.

**Lets you shape it**
- Group any column's values into a new column. For example, turn country codes into "EU" and "Americas", with everything else as "Unknown".
- Compare the cleaned data with the original, and download the result as a CSV.

**Answers questions with AI**
- Ask in the chat, by typing or by voice, and get a chart, a plain answer or a short list of key takeaways.
- Pin charts and findings to a board, then filter the whole board at once.
- Open "How this was built" under any chart to see exactly what was counted.

It reads CSV, TSV, Excel, OpenDocument, JSON, JSON Lines and Parquet.

## How it works

```mermaid
flowchart LR
  F[Your file] --> W[Web Worker<br/>parse, clean, query]
  W --> UI[React app<br/>table, charts, board]
  UI -- column summary + question --> S[Express server]
  S -- prompt --> C[Claude API]
  C -- chart description --> S
  S -- checked reply --> UI
  UI -- chart description --> W
```

**The AI describes charts; code does the math.** The model gets a summary of the columns (names, types, common values, ranges) and totals the app has already computed, never the rows themselves. It replies with a chart description (type, grouping, measure, filters). The app checks that against the real data and computes every number itself. Sentences that quote a number the model wasn't given are removed.

**Files stay in the browser.** Parsing, cleaning and querying run in a Web Worker, so the page stays responsive on the 271,116-row Olympic dataset.

**Cleaning is rule-based, not AI.** The same file always gives the same result, and each fix records what it changed so it can be undone.

**Repeated questions are free.** AI answers are cached on disk, keyed by a hash of the question, the data summary and the chat so far. The cache holds up to 5,000 answers and drops the oldest first. Daily limits, in total and per visitor, cap API spending.

## Tech stack

| Part | Tools |
|---|---|
| Frontend | React, TypeScript, Vite, Recharts |
| Data processing | Web Workers, Papa Parse, SheetJS, hyparquet |
| Backend | Node.js, Express, Zod |
| AI | Anthropic API (Claude) with structured outputs |
| Hosting | Render |

## Run it locally

You need [Node.js](https://nodejs.org) 22 or newer. An [Anthropic API key](https://console.anthropic.com) is optional and only needed for the AI features.

```bash
git clone https://github.com/akshithsaravanan/datatrail.git
cd datatrail
npm install
cp .env.example .env   # then add your key after ANTHROPIC_API_KEY=
npm run dev
```

Open http://localhost:5173 and click "Try it with 120 years of Olympic results", or upload your own file.

## Settings

These go in `.env`:

| Name | What it does | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | Turns on the AI features | none |
| `CLAUDE_MODEL` | Which Claude model to use | `claude-opus-5-5` |
| `AI_DAILY_LIMIT` | AI requests per day, for everyone together | `300` |
| `AI_PER_VISITOR_LIMIT` | AI requests per day, per visitor | `40` |

## Project structure

```
src/clean/       parsing, cleaning rules, grouping, and the query engine (runs in the worker)
src/components/  the screens: upload, data table, fixes, chat, board
src/charts/      chart drawing and color themes
src/shared/      types and checks used by both the app and the server
server/          AI routes, answer cache, and usage limits
public/sample/   the Olympic demo data
```

## What's next

- Accounts, so data, boards and chats are saved between visits
- More cleaning: near-duplicate rows, typos, and impossible values like an age of 250
- Grouping number columns by range, such as 1900–1950
- The interface and answers in more languages

## Data

The demo uses [120 years of Olympic history](https://www.kaggle.com/datasets/heesoo37/120-years-of-olympic-history-athletes-and-results) from Kaggle.
