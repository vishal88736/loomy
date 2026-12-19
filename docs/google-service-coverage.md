# Google service coverage matrix

This document tracks Google services beyond the core 12 Google adapters implemented in C5 (`packages/providers/src/adapters.ts`), alongside account eligibility, API restrictions, and required scopes.

Status legend:
- **verified (mocked)**: Adapter implemented and verified locally against mocked REST contracts; live verification blocked pending `COMPOSIO_API_KEY` and dedicated test accounts (see R2 in [production-handoff.md](production-handoff.md)).
- **restricted**: Official API exists, but requires Google Workspace admin setup, sensitive/restricted OAuth verification, or paid project access.
- **blocked**: Not enabled in the current catalog because credentials, OAuth verification, or product/account eligibility are absent.
- **unavailable**: Cannot be offered to personal `@gmail.com` accounts via standard user OAuth.

## Additional Google services

| Service | Classification | Official API / Toolkit | Scopes / Auth model | Reason and eligibility |
| --- | --- | --- | --- | --- |
| **YouTube** | blocked | YouTube Data API v3 (`youtube`) | `https://www.googleapis.com/auth/youtube.readonly`, `youtube.force-ssl` (writes) | Quota-heavy (10,000 units/day default) and requires sensitive/restricted OAuth verification for public apps; not yet added to C5 adapters. |
| **Google Classroom** | restricted | Classroom API v1 (`googleclassroom`) | `classroom.courses.readonly`, `classroom.coursework.me.readonly` | Primarily useful for Google Workspace for Education accounts; requires Workspace domain admin approval and restricted-scope OAuth verification. |
| **Google Keep** | unavailable | Google Keep API v1 | `keep.readonly`, `keep` (Workspace Domain-Wide Delegation only) | Google restricts the Keep API strictly to enterprise Google Workspace accounts using service-account Domain-Wide Delegation. Personal `@gmail.com` accounts receive `invalid_scope`. Do not advertise for consumer users. |
| **Google Maps** | blocked | Maps Platform REST APIs (Places / Routes / Geocoding) | Server-side API key (`GOOGLE_MAPS_API_KEY`), not user OAuth | Billing-enabled GCP API key required; billed per request. Must be enabled with explicit spend caps and key restrictions before advertising. |
| **Google Analytics (GA4)** | blocked | Analytics Data API v1 (`googleanalytics`) | `https://www.googleapis.com/auth/analytics.readonly` | Requires user-selected GA4 property ID and sensitive-scope OAuth verification; not yet added to C5 adapters. |
| **Google Search Console** | blocked | Search Console API v1 (`googlesearchconsole`) | `https://www.googleapis.com/auth/webmasters.readonly` | Requires verified site property ownership in Search Console and sensitive-scope OAuth verification; not yet added to C5 adapters. |

## Core Google Photos access note

- **Google Photos Picker API** (`https://photospicker.googleapis.com/v1/sessions`, scope `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`) is used in Loomy's `google-photos` adapter so users can explicitly select existing photos from their library.
- Broad **Google Photos Library API** listing scopes (`photoslibrary.readonly`, `photoslibrary.sharing`, `photoslibrary`) were retired on March 31, 2025; the Library API now covers only app-created media (`appendonly`, `readonly.appcreateddata`, `edit.appcreateddata`).
- References: [Photos Library list guide](https://developers.google.com/photos/library/guides/list) · [Photos Picker get started](https://developers.google.com/photos/picker/guides/get-started).

## Workspace-only caveats in C5

- **Google Meet** (`meet.googleapis.com/v2/spaces`, `meetings.space.created`) requires a Google Workspace account and sensitive-scope OAuth verification.
- **Google Chat** (`chat.googleapis.com/v1/spaces`, `chat.spaces.readonly`, `chat.messages.create`) requires a Google Workspace account with Chat API enabled and space membership.
- All Google sensitive/restricted OAuth scopes require Google Cloud OAuth verification (and CASA security assessment where restricted scopes such as Gmail/Drive are used in production for outside users).
