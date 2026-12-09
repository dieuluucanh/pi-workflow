# Journal store qualification (Windows)

This is the operator procedure for proving a journal store. It is **not** a release
record. Production capture/input stays blocked until a proof record exists and the live
store re-attests it at admission.

## What the code proves automatically

- `AppPilot.JournalHost` is bound to a canonical store root (`--root`). Every path
  operation must stay under it; reparse points on the store or its ancestors are refused.
- The owner must be the current user and every write-granting ACE must be limited to the
  owner or an allowlisted OS principal (SYSTEM, Administrators, LOCAL/NETWORK SERVICE).
  A null/absent DACL is never accepted. The DACL is read from an opened directory handle.
- A supplied `JournalQualification` is accepted only when its OS build, filesystem,
  fixed-volume identity and volume hash match a live host `probe`, and the live owner/DACL
  proof succeeds. Otherwise admission fails `JOURNAL_QUALIFICATION_MISMATCH`.
- `ownerAclVerified` is a live host result, never a configuration value.

## NOT RUN here: second-principal negative proof

A real negative proof needs a second, unprivileged local account and a disposable store.
Run this only on a disposable machine:

1. Create a disposable local fixed-NTFS directory outside the repo and the agent dir.
2. Apply an owner-only DACL: disable inheritance, grant the current user full control,
   grant no write/delete/change-permissions to `Users`, `Authenticated Users` or `Everyone`.
3. As a *second* unprivileged account, attempt: create a record, overwrite an existing
   record, rename within the store, delete the lock, create a junction inside the store,
   and redirect an ancestor. Every attempt must fail; record the exit codes and DACL.
4. Run the host `acl` probe as the owner and require `ownerAclVerified: true`.
5. Record owner SID, DACL, volume hash, OS build, host binary SHA-256 and the raw results
   in the external proof record (see the qualification runbook in the plan, row 10).

The automated suite covers root containment, reparse refusal, tuple mismatch and the
owner/DACL positive path, but it cannot substitute for the second-principal negatives.

## Beta mode is separate

`mode: "beta"` narrows only the external `JournalQualification` requirement. It still requires
the packaged win32 journal host with live `writeThrough`, `noReplace`, `lockFilePersistent` and
`ownerAclVerified`, and it keeps every effect-authority check (closed, fenced, stale receipt,
drained, intent expiry). Beta receipts remain `durable:false`/`qualified:false`; it is not a
qualification, not a durability claim, and not production readiness. The production procedure
above is unchanged.

## NOT RUN here: crash/power-cut proof

Crash durability (torn intent, held custody, no manufactured qualified ACK, drain release,
no replay) is proved only by hard cuts in a disposable VM at the publication points listed
in the plan. Passing the primitive tests is not that proof.
