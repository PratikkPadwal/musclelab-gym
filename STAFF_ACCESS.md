# MuscleLab staff access

## Daily use

An admin manages logins in **Settings → User Management**. The separate **Staff** page holds employee details and salaries. Adding or editing a staff card does not grant a login.

| Role | Access |
| --- | --- |
| Admin | Manages logins, staff, assignments, plans, discounts, deletions, reports, exports, expenses and all front desk work. |
| Receptionist | Registers members, edits contact details, views plans, records payments and renewals, collects dues, issues receipts and handles PT and enquiries. Unpaid fees remain due. |
| Manager | All receptionist tasks plus viewing and adding expenses. Only admins may change or delete expenses. |
| Trainer | Sees their own assigned PT records on the dashboard. Each row contains client name, record date and session count. |

To share an existing or new PT record, open **Personal Training → Assign** as an admin. Choose the correct login by email and save. The typed trainer name is only a label. No record is shared by name matching. Use **Change access** to select another login or **No trainer access** to remove the assignment. Changing a trainer’s role or revoking their access keeps existing assignments for a later return. Remove those assignments separately if needed.

Revoking access or changing roles signs out connected sessions when the update arrives. A previously viewed screen on an offline device can remain visible until reconnection. Use **Logout** on shared computers.

## Deployment

Vercel publishes the web app. The database policy in `firestore.rules` requires a separate Firebase deployment. Before enabling staff access, compare the live policy with the version here, save a rollback copy, account for any other database clients, and confirm an existing admin profile. The rules deny unlisted paths. The browser has no public first-admin registration flow.

A login needs a `users/{uid}` document with the exact role `admin`, `receptionist`, `manager` or `trainer` and `active: true`. If present, its `uid` field must equal the document ID. The original setup created admins without an `active` field. Those admins remain enabled. Missing, invalid, explicitly revoked or unreadable profiles do not grant gym access.

Trainers read only their own profile and `users/{uid}/sessions`. Admin assignment writes a limited copy and updates the billing record in one transaction. A receptionist can read transaction details to issue receipts. Restricting the reports screen and CSV controls cannot prevent someone from adding up transactions they can already read.

Registration and renewal store `membershipPaymentId` and `membershipDueId` on the member. Collecting a due stores `lastCollectionId` on that due. Firestore uses those links to check full-price transactions for receptionists. Reload older app tabs before using the new policy. Login no longer reconstructs historical dues from current prices. Existing balances are unchanged.

## Local verification

Run the unit tests from the repository root. For the integration tests, use Node 24 and Java 21 or newer. The test command starts a local Firestore emulator with the demo project `demo-musclelab` and a synthetic dataset.

```sh
node --test tests/*.test.*
npm install --prefix tests/emulator
npm test --prefix tests/emulator
```
