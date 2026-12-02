# JARVIS Study Widget

A floating, always-on-top study panel for macOS. Upload lecture material per subject, and each day JARVIS writes one MCQ and one FRQ challenge problem per subject from your notes. It gives tiered hints, grades your answers, logs everything with full solutions, and generates exam simulations before a midterm.

## Install as a Mac app

```bash
npm install
npm run install:mac
```

This builds `JARVIS.app`, installs it to `/Applications` (replacing an older copy), and launches it. JARVIS then starts automatically at login; turn that off in **CONFIG → CONTROLS** or in the menu-bar icon's menu. After changing the code, run `npm run install:mac` again.

The app is ad-hoc signed for your own Mac, not notarized for distribution. Your API key is kept in the macOS login keychain, as the item "JARVIS Anthropic API Key". It's read through Apple's `security` tool, so rebuilding the app never triggers keychain prompts. If something goes wrong, `jarvis.log` in the data folder records each startup (it never contains the key).

For development, `npm start` runs JARVIS straight from source. Quit the installed app first, since both share the same data folder and only one can run at a time.

On first launch JARVIS opens **CONFIG** so you can enter your name and API key.

## Getting an Anthropic API key

1. Go to <https://console.anthropic.com/settings/keys> and sign up or log in.
2. Add credit under **Settings → Billing**. Usage is pay-as-you-go; $5 lasts a long time.
3. Click **Create Key**, copy the key (it starts with `sk-ant-`), paste it into **CONFIG → API KEY**, and click **LINK**.

The key is stored only on your Mac, encrypted with the macOS keychain.

**Cost:** JARVIS writes problems with Claude Sonnet 5.5 and caps spending at **$4/month**. To stay under the cap:

- **Daily sets** go through Anthropic's Message Batches API at half price. From 7 pm, while the widget is running, JARVIS queues tomorrow's sets so they're ready by morning. If a set isn't ready when you open the widget, it's queued then; that usually takes a few minutes. **GENERATE NOW · FULL PRICE** skips the queue.
- Daily sets use lean settings: low thinking effort and about 12k tokens of your newest notes.
- **FRQ grading** (against the answer key Sonnet wrote) and **image reading** use Claude Haiku 5.5.

| Model for problem writing (CONFIG) | 3 subjects, per month |
|---|---|
| Sonnet 5.5 (default) | about $3–4 |
| Haiku 5.5 | under $1 |
| Opus 5.5 | about $7–9 |

Estimates include daily sets, FRQ grading and a few exam simulations. Exam simulations run immediately at full price, roughly $0.15–0.30 for 10 questions on Sonnet. **CONFIG → POWER CONSUMPTION** shows this month's actual spend, computed from each request's token counts. When the cap is reached, JARVIS stops making requests until the next month. You can change the cap there; 0 means no cap. Checking MCQ answers is free. Text from PDFs, PPTX, DOCX, TXT and MD files is extracted locally for free. Images and scanned PDFs are read by Claude once, at upload time.

## Using it

| Where | What |
|---|---|
| **HUD** | Greeting and status, subject cards (mastery %, status, exam countdown), today's mission card, streak bar, and the upload drop zone |
| **ARCHIVE** | Every problem ever generated, grouped by day. Filter by subject, result (needs review / incorrect / partial / skipped / correct) and type. Expand a problem to answer it, retry it, or reveal its solution. Export the filtered list to Markdown or PDF. |
| **EXAM** | Set the exam date (countdown), check which files the exam covers, and generate 5, 10 or 15-question simulations at exam level, weighted toward your weak topics |
| **CONFIG** | Name, API key, AI model, rename or delete subjects, open the data folder |

- **Daily problems** are prepared automatically through the half-price batch queue: overnight if JARVIS was running the evening before, otherwise when you open it. New notes for a subject without today's set also trigger a set.
- **Hints:** up to 3 per problem, from a gentle nudge to nearly the full path. Each hint used before submitting lowers that problem's credit by 15%.
- **Grading (free by default):** MCQs are checked instantly. For FRQs, work on paper, click **REVEAL SOLUTION** to see the worked solution and a "full credit needs" checklist, then grade yourself: **✓ SOLVED** (100%), **◐ PARTLY** (50%) or **✗ MISSED** (0%), minus any hint penalty. If you want written feedback, the link under the problem lets you type your answer for AI grading instead (about 0.2¢).
- **Mastery** is the average score of your 20 most recent attempted problems in a subject. **CALIBRATED** means at least 75%, **NEEDS ATTN** at least 50%, and **CRITICAL** below that.
- **Streak** counts consecutive days on which you attempted at least one problem.
- **Problem quality:** for each problem, Claude first names the closest example in your notes and how its problem differs, solves the problem and double-checks it, and only then writes MCQ choices around the verified answer. JARVIS also checks numeric MCQ answer keys and discards and regenerates any that don't match. If a problem still looks wrong or too easy, click **Replace today's set** under the mission card (about 5¢).
- **PDFs are read page by page as images**, so handwritten solutions, annotations and figures are captured, not only typed text. A copy of each upload is kept so it can be re-read later (↻ in the EXAM tab's file list).
- **Uploads:** PDF, PNG/JPG/WEBP/GIF, PPTX, DOCX, TXT, MD. Choose the subject in the drop zone's **ROUTING TO** menu. Re-uploading a file with the same name replaces it.

## Window controls

- JARVIS starts as a small **orb** on the left edge of the screen. A badge on it shows the number of open challenges.
- **Click the orb** to open the panel beside it. **Drag the orb** to move it; it snaps to the nearest side edge and remembers where you put it.
- **Click ×** in the panel, click the big reactor, or press **Esc** to close the panel back to the orb. **Cmd+Shift+J** toggles between the two from anywhere.
- **Hover over the orb** to show a small red **×**. Clicking it closes JARVIS from the screen. It keeps running in the menu bar so tomorrow's set is still prepared; bring it back with Cmd+Shift+J or the menu-bar ring icon. Use **Quit** in that menu to stop it fully.
- The menu-bar icon also has **Reset position**, **Launch at login** and **Quit**.

## Data

Everything is stored locally in `~/Library/Application Support/JARVIS/jarvis-data/`:

- `data.json` holds subjects, problems, attempts and settings.
- `notes/` holds the text extracted from your uploads.

**CONFIG → OPEN DATA FOLDER** opens it. Set `JARVIS_DATA_DIR=/some/folder` to use a different location.

## Project layout

```
src/main.js        window/orb/tray/hotkey, IPC, daily scheduling, mastery & streak, export
src/ai.js          Claude API: problem generation (structured JSON), FRQ grading, transcription
src/ingest.js      PDF / PPTX / DOCX / TXT / image → text
src/store.js       JSON persistence
src/preload.js     safe IPC bridge
src/shared/md.js   Markdown + KaTeX renderer (UI and PDF export)
src/renderer/      the widget UI
```
