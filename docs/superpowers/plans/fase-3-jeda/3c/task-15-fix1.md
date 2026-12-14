# 3c Task 15 — fix round 1 (CR Needs fixes; AppSec changes requested)
Worktree /home/probersama/doni/pm-app-wt/f3c-l, branch feat/fase-3c-webhooks @727951a. Paths under api/internal/.

## Medium / Important
1. (AppSec M1, ruling) Events that happened while an item was in Intake are NEVER sent, also not after it was accepted: with a backlog, triage comments, file names and relations went out after accept (reproduced: an internal triage comment naming the requester and their e-mail). Pass e.CreatedAt to ListWebhookItemRefs and also set in_intake when the item has an `intake_accepted` activity with created_at LATER than the event (activities_item_idx). The accept transaction's own events (same created_at) are sent. Both ends of a relation are checked. Tests: intake item → internal comment, attachment, relation → accept → Build of each old event → send=false; TestRequesterPIIFuzz calls talk() on its accepted item before accepting; an item that was declined/snoozed and accepted later.
2. (CR 1, ruling) relations.Remove emits {"id","from_item_id","to_item_id"} (additive; web reads only id); Build uses them; drop the relation_removed activity lookup. A payload without the ids (written by a Fase 2 image after a rollback) is skipped with a WARN. Public body stays {id}. Update relations_test.go's JSONEq.
3. (CR 2) Pin values, not only keys: for every type compare each public field with the same-named field of the stored payload, plus explicit checks for derived ones (has_requester, archived, lead, url, body_*). Swapping from/to or start/target must fail a test.
4. (AppSec L2) Build returns a distinct outcome for an unreadable event (malformed payload, panic) so the worker can record it in webhook_deliveries (fixed text, no content) instead of a silent skip. Design the return type for T16 (you implement it next) and keep "DB failure = err, don't advance".

## Minor
5. (CR m1) project.resync without a known reason → sent with reason null.
6. (CR m2) notice.go:74 comment wrap. (AppSec L3) wrong comment in webhooks.sql about ListWebhookUserNames.
Carried to docs/web by the controller: AppSec L1 (verify first, then dedupe on the signed body id), L4 (member text can contain a requester's name).
