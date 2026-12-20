# Google service coverage matrix

This document tracks Google services beyond the core 12 Google adapters implemented in C5 (`packages/providers/src/adapters.ts`), alongside account eligibility, API restrictions, and required scopes.

Status legend:
- **verified (mocked)**: Adapter implemented and verified locally against mocked REST contracts; live verification requires enabled Google APIs, user consent and dedicated test accounts (see R2 in [production-handoff.md](production-handoff.md)).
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
- Note: Loomy exposes `photos_open_picker` and `photos_get_selection` via adapters and registered tools, plus a web Photos Picker handoff/polling/cancel/expiry/selection panel (`apps/web/src/components/photos-picker.tsx`) backed by owner-scoped routes under `/api/loomy/connections/:id/photos/sessions`. Verified locally against fixture and mock REST contracts; live Google Photos Picker API verification remains blocked in R2.
- References: [Photos Library list guide](https://developers.google.com/photos/library/guides/list) · [Photos Picker get started](https://developers.google.com/photos/picker/guides/get-started).

## Core 15-app operation inventory (C5 / F09)

All 15 real apps are registered in `@loomy/contracts/apps`, implemented in `packages/providers/src/adapters.ts`, and wired to typed tools (`apps/api/src/tools.ts`, Gmail in `apps/api/src/pi.ts`) and workflow DAG execution (`apps/api/src/workflows.ts`). Live external verification is **blocked** pending `COMPOSIO_API_KEY`, dedicated test accounts, and OAuth verification.

| App | Toolkit | Capabilities & tools | Fixture / Mocked REST | Live status |
| --- | --- | --- | --- | --- |
| Gmail | `gmail` | `gmail.read` (`gmail_read_inbox`), `gmail.draft.create` (`gmail_request_draft`, approval) | verified (mocked) | blocked (R2) |
| Google Drive | `googledrive` | `drive.search` (`drive_search_files`) | verified (mocked) | blocked (R2) |
| Google Docs | `googledocs` | `docs.read` (`docs_read_document`), `docs.create` (`docs_request_create`, approval) | verified (mocked) | blocked (R2) |
| Google Sheets | `googlesheets` | `sheets.read` (`sheets_read_range`), `sheets.append` (`sheets_request_append`, approval) | verified (mocked) | blocked (R2) |
| Google Slides | `googleslides` | `slides.read` (`slides_read_presentation`), `slides.create` (`slides_request_create`, approval) | verified (mocked) | blocked (R2) |
| Google Calendar | `googlecalendar` | `calendar.list` (`calendar_list_events`), `calendar.create` (`calendar_request_event`, approval) | verified (mocked) | blocked (R2) |
| Google Meet | `googlemeet` | `meet.create` (`meet_request_space`, approval + read-back) | verified (mocked) | blocked (Workspace + R2) |
| Google Photos | `googlephotos` | `photos.pick` (`photos_open_picker`), `photos.get_selection` (`photos_get_selection`), web Picker UI (`photos-picker.tsx`) | verified (mocked; handoff, polling, cancel, expiry, selection UI) | blocked (R2) |
| Google Tasks | `googletasks` | `tasks.list` (`tasks_list`), `tasks.create` (`tasks_request_create`, approval) | verified (mocked) | blocked (R2) |
| Google Contacts | `googlecontacts` | `contacts.search` (`contacts_search`) | verified (mocked) | blocked (R2) |
| Google Forms | `googleforms` | `forms.read` (`forms_read`), `forms.summarize` (`forms_summarize`, aggregates answer text) | verified (mocked) | blocked (R2) |
| Google Chat | `google_chat` | `chat.spaces.list` (`chat_list_spaces`), `chat.message.create` (`chat_request_message`, approval) | verified (mocked) | blocked (Workspace + R2) |
| Slack | `slack` | `slack.thread.read` (`slack_read_thread`), `slack.message.post` (`slack_request_post`, approval) | verified (mocked) | blocked (R2) |
| GitHub | `github` | `github.issues.list` (`github_list_issues`), `github.issue.create` (`github_request_issue`, approval) | verified (mocked) | blocked (R2) |
| Notion | `notion` | `notion.pages.search` (`notion_search_pages`), `notion.blocks.append` (`notion_request_append`, approval) | verified (mocked) | blocked (R2) |

## Workspace-only caveats in C5

- **Google Meet** (`meet.googleapis.com/v2/spaces`, `meetings.space.created`) requires a Google Workspace account and sensitive-scope OAuth verification.
- **Google Chat** (`chat.googleapis.com/v1/spaces`, `chat.spaces.readonly`, `chat.messages.create`) requires a Google Workspace account with Chat API enabled and space membership.
- All Google sensitive/restricted OAuth scopes require Google Cloud OAuth verification (and CASA security assessment where restricted scopes such as Gmail/Drive are used in production for outside users).
