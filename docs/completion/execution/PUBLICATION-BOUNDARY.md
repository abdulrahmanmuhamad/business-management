# Review-branch publication boundary

Owner authorization: publish the current work on a review branch so it can be cloned; no deployment or live-linked merge.

Branch: `codex/completion-handoff-20261210`. Keep `main` and live configuration unchanged. No pull request or deploy workflow is dispatched as part of this publication.

Read-only checks performed for this route:

- Actual main remained `f04dd45ca0fe53f66569e19cb1dce1a1cce30829` during preparation; reviewed code checkpoint `de5545e614a6dcface2b83e4143dca98dbe31a78` was restored from its verified bundle without resetting main.
- The repository contains the isolated quality workflow and a separately manual staging deployment workflow. The deployment workflow has only `workflow_dispatch`; the codex branch push runs quality validation with synthetic loopback databases and captured authentication mail, not the deployment workflow.
- The authenticated repository Webhooks settings showed no configured repository webhooks.
- The authenticated DigitalOcean project showed a Droplet; App Platform showed its create-app landing page rather than a connected application.
- The repository's installed-app list includes Vercel and Supabase. Installed-app access is not represented as proof of a linked deployment. The owner explicitly confirmed never connecting or using Vercel. The accessible Supabase project inventory contained only an unrelated inactive project; this source has no Supabase project configuration. No PR or Supabase branch/deployment is created here.
- The public-source review found no active credentials or real customer records in the accepted code delta. Existing source documents retain the intended owner attribution and access-controlled personal file references; they are not described as anonymous documents. Raw private diagnostic files, browser sessions/cookies and credentials remain outside this commit.

Limits: the Droplet web console refused authentication, so no server commands ran and the actual currently deployed source/schema, server-side custom automation, full production recovery and operational acceptance were not independently inspected through that console. These remain separate release/operational gates; this handoff does not certify them. The publication decision is scoped to the new review ref, observed managed integration settings, reviewed workflow triggers and the owner's Vercel attestation. Recheck those settings before subsequent publication or promotion.

The owner must separately approve the exact live candidate/migration/cutover before a live-linked merge, migration/deploy, real provider or billing activation, real messages, purchases or history deletion. A successful GitHub push or CI run is not that approval. All broad field/native/provider/pilot acceptance remains tracked honestly.

The ordinary shell Git push could not authenticate. Publication therefore uses the already connected GitHub app to create blobs/tree/commit and a new review ref from unchanged current main. The published source tree is checked against the locally reviewed snapshot; no existing remote ref is rewritten. All original local commits, including the exact validated code checkpoint, are preserved in the included inert Git bundle, available to local bootstrap without a manual ZIP recovery. A new API commit identity is not represented as an earlier exact validation SHA.
