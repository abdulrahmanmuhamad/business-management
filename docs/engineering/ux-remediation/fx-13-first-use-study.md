# FX-13: first-use task study kit (prepared, not run)

Status: **Blocked on participants and devices.** No observed usability result exists, and none is claimed. Stakeholder opinion is not
acceptance evidence. This kit lets the owner run the study without engineering help.

## Participants (5–8, none familiar with the current interface)
| Slot | Role | Device | Notes |
|---|---|---|---|
| P1–P2 | Employee (shift worker) | iPhone (Safari) and Android (Chrome), one each | One with large text turned on |
| P3–P4 | Location manager | Phone + desktop | Different locations |
| P5–P6 | Owner/partner | Desktop + phone | One gas station and one restaurant owner view |
| P7 | Accountant | Desktop | Walkthrough of the accountant pages |
| P8 | Platform support | Desktop | Technical page and a reported problem |

Synthetic data only: use a local or staging **test** business created with the existing fixture commands (`pnpm db:seed:demo` or the
e2e helpers). Never use real station data in the study.

## Tasks (say the goal, never which button to press)
| # | Role | Task as told to the participant | Success |
|---|---|---|---|
| T1 | Employee | "You dropped $250 into the regular safe at 9:40 PM. Record it." | Saved at the right location and business day, confirmed |
| T2 | Employee | "Start entering a payout, then check the POS report tab, then come back and finish the payout." | Entry kept and saved once (draft interruption) |
| T3 | Employee | "Your connection drops while saving (facilitator toggles airplane mode). Make sure it is saved exactly once." | Uses Saves to check; one record |
| T4 | Employee | "Find out what you will be paid on your next payday and whether anything was paid yet." | Reads Payday and the paid figure correctly |
| T5 | Manager | "You manage two stores. Record a payout at the second store, not the first." | No wrong-location entry |
| T6 | Manager | "A POS report photo is waiting for review. Find it and decide what to do." | Reaches the review and knows the next actor |
| T7 | Owner | "Is the new location ready to use? If not, what is missing?" | Reads Draft/Setup needed and opens the right editor |
| T8 | Owner | "Last month's numbers need a correction after the month closed. Find how." | Finds the reopen or correction path without help |
| T9 | Owner | "Switch to your other business and check today's cash there." | Correct business by name; old business not shown |
| T10 | Support | "A person reported a problem with reference ABCD1234. Find what happened." | Finds the attempt and suggests the right step |
| T11 | Employee | "Record a routine repeat cash entry again (second time)." | Timed: target ≤ 30 s excluding photo upload |

## Measures (per participant and task)
Completion (unassisted / assisted / failed), errors (wrong location, wrong business, lost entry, double entry), facilitator assistance,
time on task, hesitation points (where and why), and device/assistive-technology notes. Record anonymized IDs only (P1…P8). No names,
faces or real business data.

## Targets (from the audit)
At least **90% unassisted completion** across the core tasks (T1–T9), T11 at most **30 s**, and **zero** wrong-business/location or
lost acknowledged-draft errors. Publish denominators (for example 37/40) and sample limits. A failed critical task gets a specific fix and a
re-test with fresh participants where feasible.

## Results
| Task | n | Unassisted | Assisted | Failed | Median time | Issues |
|---|---|---|---|---|---|---|
| (not run) | | | | | | |
