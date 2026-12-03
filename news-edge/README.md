# News sentiment paper ledger (research only)

`paper.py` reads each upcoming NBA and men's college basketball game's last 7 days of free coverage as of the run time:
ESPN news with full stories, ESPN box scores and injury report, Google News headlines, and for the NBA the team fan blog and team subreddit.
SubQ Savant scores per-team sentiment (−5 to +5 with confidence), injuries, fatigue, motivation and turmoil, plus a view on the line.

- **Paper bet:** S = home sentiment × confidence − away sentiment × confidence. When |S| ≥ 1, the side S favors is recorded at the line seen at that moment.
- **Grading:** later runs grade each row with the final score and the ESPN closing spread, and record closing-line value.

Output goes to `ledger/nba.jsonl`, `ledger/cbb.jsonl` and `ledger/runs.jsonl` (run summaries and cost).
Nothing here is read by Big Vin's site, picks, stars, ranking, staking or bankroll.
The workflow is `.github/workflows/news-edge-paper.yml`. It runs at 10:20 AM and 3:20 PM Central and needs the `SUBQ_API_KEY` repository secret.
