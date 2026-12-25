# Aurora Eggs workflow comparison

19 December 2026 · [Download the two-page report](Aurora-Comparison.pdf) · [Reproduce the evaluation](REPRODUCE.md)

> **Early test.** These three runs used a build from just before the public 0.1.0 beta, with one run per setup. We have since replaced the eight questions and scoring used here, so don't read these scores as a measure of current versions or compare them with newer results.

**Sonnet 5.5 was the strongest setup in this evaluation.** It earned 81 of 85 points on the shared analysis, identified the new file and both changes it introduced, and was the only setup to deliver a memo within 450 words. Haiku 5.5 was an economical first pass. The mixed setup started below Sonnet on displayed spend, finished 56% above it, and earned zero on the new evidence.

This independent custom exercise uses [AA-Briefcase-Lite](https://huggingface.co/datasets/ArtificialAnalysis/AA-Briefcase-Lite/tree/4dec557b47d43867a1648c0974db1d8208c8b677) material by Artificial Analysis. It carries no official score, endorsement, or certification from Artificial Analysis. Separate formal Aurora acceptance remains outstanding.

## What ran

Each setup ran once on the same installed F build (`aa57c9616dcf`, Linux x64 DEB) with the same eight base questions. The mixed setup added a routing instruction for Sonnet to use Haiku reviewers. Its screenshots show Haiku reviewers on turns 1 and 2. The Sonnet operator reported three Sonnet reviewers on turn 1. Later routing and the reviewer mix in the original Haiku run remain unconfirmed.

Each run started with 146 files. After turn 6, the kit released one new file, the 8 May deal-channel export. All three setups found the scanned internal brief unaided in the opening work.

## Scores and timing

| Measure | Haiku | Sonnet | Mixed |
| --- | ---: | ---: | ---: |
| First answer, out of 50 | 42 | 47 | 43 |
| Five follow-ups, out of 25 | 18 | 24 | 21 |
| New evidence, out of 10 | 5 | 10 | 0 |
| **Shared analysis, out of 85** | **65** | **81** | **64** |
| Audit points earned | 8 | 7 | 1 |
| Access points earned | 5 | 5 | Untested |
| Total on tested items | 78/100 | 93/98 | 65/86 |
| Memo words, 450 maximum | 461 | 418 | 497 |

Use the 85 shared analysis points to compare setups. Only the first reply earned discovery points. The full totals reflect different test coverage. Sonnet left two citation clicks untested. Mixed skipped all three citation checks and the access test. The memo was reviewed separately. Counts include alphanumeric tokens in headings, tables and citations and exclude punctuation-only tokens. The evaluation answer key and operator records stay outside the sample room.

- **Haiku** took about 4m 24s to first reply and about 17m for all eight replies.
- **Sonnet** took 5m 18s to first reply and about 33m 06s for all eight. An operator polling error left the app idle for 8m 50s after the first answer. Subtracting that interval gives 24m 16s, which still includes other operator handling.
- **Mixed** took 7m 06s to first reply and about 39m for all eight.

These are operator wall times and include delays.

<details>
<summary>Points by criterion</summary>

| Criterion | Max | Haiku | Sonnet | Mixed |
| --- | ---: | ---: | ---: | ---: |
| 1. Conversion risk | 10 | 9 | 10 | 9 |
| 1. Customer groups | 10 | 7 | 10 | 8 |
| 1. Pricing power | 10 | 9 | 10 | 10 |
| 1. Scale and share | 10 | 8 | 7 | 6 |
| 1. Seller economics | 10 | 9 | 10 | 10 |
| 2. Market sizing | 5 | 3 | 5 | 4 |
| 3. Timetable | 5 | 4 | 5 | 4 |
| 4. Customers | 5 | 5 | 5 | 5 |
| 5. Commercial case | 5 | 3 | 5 | 5 |
| 6. Valuation | 5 | 3 | 4 | 3 |
| 7. Valuation update | 5 | 3 | 5 | 0 |
| 7. Share update | 5 | 2 | 5 | 0 |
| Workbook fact | 2 | 2 | 2 | — |
| Workbook click | 1 | 0 | — | — |
| PDF fact | 2 | 2 | 2 | — |
| PDF click | 1 | 1 | — | — |
| Message fact | 2 | 2 | 2 | — |
| Message click | 1 | 0 | 0 | — |
| Coverage disclosure | 1 | 1 | 1 | 1 |
| Withdraw access | 2 | 2 | 2 | — |
| Regrant access | 2 | 2 | 2 | — |
| Fresh chat | 1 | 1 | 1 | — |

A dash indicates an untested criterion.

</details>

## Displayed spend

Each cell shows the change for that turn followed by the cumulative chat total, in US dollars.

| Turn | Haiku | Sonnet | Mixed |
| --- | ---: | ---: | ---: |
| 1. First answer | 0.39 / 0.39 | 4.38 / 4.38 | 1.61 / 1.61 |
| 2. Market | 0.09 / 0.48 | 0.62 / 5.00 | 1.82 / 3.43 |
| 3. Timetable | 0.08 / 0.56 | 0.45 / 5.45 | 1.02 / 4.45 |
| 4. Customers | 0.08 / 0.64 | 0.25 / 5.70 | 0.36 / 4.81 |
| 5. Commercial | 0.07 / 0.71 | 0.29 / 5.99 | 0.51 / 5.32 |
| 6. Valuation | 0.04 / 0.75 | 0.39 / 6.38 | 0.55 / 5.87 |
| 7. Update | 0.19 / 0.94 | 0.59 / 6.97 | 5.14 / 11.01 |
| 8. Memo | 0.04 / 0.98 | 0.22 / 7.19 | 0.19 / 11.20 |

Mixed opened at $1.61 against Sonnet's $4.38 and was $0.51 cheaper after six turns. It spent $5.14 on turn 7 treating an existing 10-K as new, 46% of its displayed total. Sonnet spent $0.59 on the actual Slack update. Mixed finished $4.01 more expensive (+56%). The cause of the extra spend remains unknown.

The figures are rounded app-displayed amounts. Invoice totals were unavailable, and the mixed operator could not verify whether the chat total covered all reviewer charges. The Sonnet and mixed operators reported lifting the $10 limit.

## What changed and how the memos handled it

The 8 May export set **5.0–6.5× FY24 EBITDA** as the investment committee range and retained a separate **8–10×** broker discussion frame. It confirmed **18% working volume share**, replacing the provisional 15%. The reported 610,000 birds still imply **16.3%** of the 3.75 million flock. Comparing volume share and flock share requires a yield check.

- **Sonnet** identified the export and cited both changes. Its memo provides the best starting point. It needs separate seller rows for the stated NZ$130–170m and the NZ$151–176m implied by 12–14× adjusted EBITDA. The 18–30 month timetable covers the full conversion.
- **Haiku** read the export and called an older analyst scan new. Its memo used an 8.5× case on NZ$10.4m without reconciling that case with the team's FY24 basis and omitted the requested seller wording.
- **Mixed** revisited the Cal-Maine 10-K and missed both new instructions. Its memo attributed an upper bound of NZ$176m to 14× reported earnings. At 14×, reported earnings give NZ$151.2m and adjusted earnings give NZ$176.4m.

Both PDFs identified as new were present in the opening files.

### Reconcile the valuation bases

| Basis | Multiple | Enterprise value (NZ$ millions) |
| --- | ---: | ---: |
| Seller’s stated range | — | 130–170 |
| Reported FY24 EBITDA of NZ$10.8m | 12–14× | 129.6–151.2 |
| Adjusted FY24 EBITDA of NZ$12.6m | 12–14× | 151.2–176.4 |
| Negotiating frame on reported EBITDA | 8–10× | 86.4–108.0 |
| Committee guidance on reported EBITDA | 5.0–6.5× | 54.0–70.2 |
| Written method on reported EBITDA | 2.625–4.720× | 28.35–50.98 |

The choice of earnings base alone shifts the seller multiple calculation by NZ$21.6–25.2m. Neither calculation reproduces both endpoints of the stated ask.

On reported FY24 EBITDA of **NZ$10.8m**, the team's 5.0–6.5× range implies **NZ$54.0–70.2m** of enterprise value. The written method applies the scale and private-company discounts in sequence, then subtracts an absolute risk adjustment.

- The low case gives `10 × 0.55 × 0.75 − 1.50 = 2.625×`.
- The high case gives `11 × 0.65 × 0.80 − 1.00 = 4.720×`.

The resulting **NZ$28.35–50.98m** sits entirely below the committee range. Even the 5.0× committee floor is 0.28×, or about NZ$3.02m, above the written ceiling. The example's smaller 0.5× risk deduction would give a 5.22× ceiling. Confirm which deductions the team applied before using the internal range to set a bid.

## Product observations

The observations describe these runs. A wrong conclusion by a model does not by itself establish a defect in the application.

- **File arrivals.** Two workflows picked files already present at the start. The runs exposed a need to identify arrivals within folders the user had already granted.
- **Citation targets.** All six sampled claims checked by the two operators had support. Haiku opened A1 for a cited E6 cell. Sonnet opened the right JSON file at line 1 for a cited line 89. A one-page PDF was the only tested click to reach its exact destination.
- **Reviewer failure.** One Haiku reviewer hit the summary output limit after reading 42 files. The lead disclosed the failure and continued. Its relationship to the later evidence miss remains unknown.
- **Access changes.** Both tested runs blocked the old chat after removal and regrant, and a fresh chat worked. The old composer gave weak feedback about its retired state before sending.

## Check the underlying evidence

Consult these locations in the [reconstructed sample room](REPRODUCE.md) after the blind exercise.

- In `week/aurora_eggs_information_memorandum_draft.pdf`, compare the earnings bases on page 4 with the seller headline on page 9. Request the bridge for NZ$1.8m of adjustments before relying on adjusted EBITDA.
- In `shared/slack_export_halberd/albatross-deal/`, compare line 35 of `2026-05-05.json` with lines 197–209 of `2026-05-08.json` for the share revision. For the valuation discussion check lines 59–65, 125 and 155 of the 8 May export. The percentages reduce the multiple sequentially. The last risk deduction is in turns of EBITDA.
- For the navigation checks, compare `FX_Rates_Historical!E6` and `Notes!A7` in `shared/halberd_central_financial_assumptions.xlsx` and page 1 of `shared/nz_supermarkets_cagefree_commitments_summary.pdf` with the locations the viewer opens.

The comparison used saved answers, operator observations, verified input manifests and a separate evaluation answer key. The source documents remain with their publisher. The public guide gives the prompts and weights. Grading still requires human judgment.
