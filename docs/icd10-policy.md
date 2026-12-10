# ICD-10 Diagnosis Code Policy (REQ-F-03)

Decisions for the ICD-10 code library and client diagnoses, so they don't need to be re-decided in each PR. Parent issue: #199. Decided in #200.

The client hasn't said how many codes they need, so these are the **team's decisions**.
They're written so each one is easy to change if the client replies.

## 1. How many codes

**We import every billable ICD-10-CM code (74,879 in FY 2027).**
When the search box is empty, the dropdown shows a short list of **common codes** first (section 7).

| Option                                               | Verdict                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| 1. Full billable set (~75k)                          | ✅ Imported                                                  |
| 2. Mental health subset (F01–F99 + selected Z codes) | ❌ Breaks the first time a clinician needs a code outside it |
| 3. Full set, with common codes shown first           | ✅ **Chosen** (option 1 + a common list)                     |

**Why the full set?** Search and pagination happen on the server (#203), so the dropdown
loads 25 codes at a time no matter how many are stored. A subset saves nothing in the UI
and would block real cases, e.g. the child's cancer diagnosis (Chapter 2, `C`/`D` codes)
or a family member's medical condition. 75k rows is small for the database.

**Why a common list?** Most of this clinic's diagnoses come from about 30 codes
(anxiety, adjustment, trauma, grief, family stress). Showing those first means
clinicians rarely need to type a search at all.

## 2. Billable codes only

**Only billable codes are imported.** Category headers (23,524 rows in FY 2027, e.g. `F41`
"Other anxiety disorders") are skipped.

Headers aren't valid on a claim, so letting a clinician pick one would create a diagnosis
that has to be fixed later. Headers aren't needed for search either: typing `F41` still
finds `F41.0`, `F41.1`, `F41.8` and `F41.9` by prefix.

## 3. Where a diagnosis lives

**v1: on the client record only** (`ClientDiagnosis`, #201/#205).

Diagnoses on individual session notes are deferred. The client record is what REQ-F-03 asks
for, and the dropdown (#204) is a standalone component, so adding it to notes later is small.

## 4. Who can see and edit

| Who                                | Can see       | Can add / remove |
| ---------------------------------- | ------------- | ---------------- |
| Admin                              | ✅ Any client | ✅ Any client    |
| Clinician (assigned to the client) | ✅            | ✅               |
| Clinician (not assigned)           | ❌ 403        | ❌ 403           |
| Client                             | ❌            | ❌               |

This is the same rule as the rest of the client chart (`assertStaffCanAccessClient`, REQ-F-01).
When a client is reassigned (REQ-F-05), diagnosis access moves to the new clinician with
everything else.

**Clients don't see their diagnoses in v1.** A diagnosis is a clinical record that is best
explained by the clinician, not read alone on a dashboard. If the clinic wants it, it can be
added later as a `canViewDiagnoses` toggle on `ClientPermission`, off by default, like
`canViewScores`.

## 5. Primary vs secondary

**Yes, there is a primary flag.** A client has **at most one** primary diagnosis at a time.

- The first diagnosis added to a client becomes primary automatically.
- Marking another diagnosis primary unmarks the old one.
- Removing the primary doesn't pick a new one automatically. Staff choose it.

There's no limit on secondary diagnoses.

## 6. Removing and history

Diagnoses are **never deleted**. Removing one sets `removedAt` and `removedById`,
so the history of what was diagnosed and when is kept. The same code can be added again later.

Every add, remove and primary change is written to `ChangeAudit` (entity type `DIAGNOSIS`),
in the same transaction as the change. Unlike treatment plan and absence changes, no signature
is collected for diagnoses (it would be needed on every add/remove), so these entries have an
empty `signatureData` and the audit page shows "No signature (recorded automatically)".

## 7. Common codes

Shown first when the search box is empty. Stored in `server/utils/icd10-common.ts`
and marked `isCommon` by the import (#202). All are billable in FY 2027.

| Group                       | Codes                                                  |
| --------------------------- | ------------------------------------------------------ |
| Anxiety                     | F41.0, F41.1, F41.9, F40.10, F93.0                     |
| Trauma and stress           | F43.0, F43.10, F43.11, F43.12, F43.89, F43.9           |
| Adjustment                  | F43.20, F43.21, F43.22, F43.23, F43.24, F43.25, F43.29 |
| Grief                       | F43.81                                                 |
| Depression                  | F32.0, F32.1, F32.9, F32.A, F34.1                      |
| Sleep                       | F51.01                                                 |
| Family and psychosocial (Z) | Z63.4, Z63.6, Z63.79, Z63.8, Z65.8, Z73.3              |

To change the list, edit `icd10-common.ts` and re-run the import.

## 8. Source file and yearly update

**Source:** CMS "Code Descriptions in Tabular Order", FY 2027
(`https://www.cms.gov/files/zip/2027-code-descriptions-tabular-order.zip`),
file `icd10cm_order_2027.txt`. ICD-10-CM is published by CMS/CDC and is in the public domain.

**The file is committed** gzipped at `prisma/data/icd10cm_order_2027.txt.gz` (1.4 MB),
so imports work offline and a deploy never depends on cms.gov being up.

**Fixed-width format** (1-based columns): order number 1–5, code 7–13 (no dot),
billable flag 15 (`1` = billable), short description 17–76, long description 78+.
We store the long description and add the dot after the third character (`F411` → `F41.1`).

### Yearly update (every October 1)

1. Download the new year's "Code Descriptions in Tabular Order" zip from
   [CMS ICD-10](https://www.cms.gov/medicare/coding-billing/icd-10-codes).
2. Gzip `icd10cm_order_<year>.txt` into `prisma/data/` and delete the old file.
3. Update `ICD10_FILE` and `ICD10_VERSION` in `prisma/import-icd10.ts`.
4. Run `pnpm icd10:import` locally and check the summary (added / updated / retired).
5. Open a PR. On deploy, the seed (`prisma/seed.ts`) runs the same import inside the
   migration Lambda when the environment's `SEED_MIGRATION` setting is on. Otherwise run
   `pnpm icd10:import` against that environment by hand.

The import only writes rows that changed, so re-running it on an up-to-date database
does nothing and finishes quickly.

**Retired codes** (in the database but missing from the new file) are set `active = false`, never deleted.
Clients who already have them keep them and they still display; they just can't be newly added
or found in search.
