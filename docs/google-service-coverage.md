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

## Core 15-app operation inventory

New Google grants use [direct consent](../deploy/README.md#direct-google-app-connections). Composio handles Slack, GitHub, Notion and legacy brokered accounts. The toolkit column identifies compatibility with the broker. Grants made before these operations were introduced may need reconnection.

- Drive file creation and rename use `drive.file`. Search results may include files the app cannot rename.
- Photos uses Picker for temporary selections. Background checks use [albums.list](https://developers.google.com/photos/library/reference/rest/v1/albums/list) with `photoslibrary.readonly.appcreateddata`. Loomy requests up to ten app-created albums and keeps only IDs and titles. Reconnect Photos if the existing grant lacks this scope. The two supported Library writes are [creating an album](https://developers.google.com/photos/library/reference/rest/v1/albums/create) and [changing the title of an app-created album](https://developers.google.com/photos/library/reference/rest/v1/albums/patch). These require `photoslibrary.appendonly` and `photoslibrary.edit.appcreateddata`.
- Contacts needs `contacts`, Forms needs `forms.body` and Google Chat edits need [chat.messages](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/patch). Enable the respective APIs and grant consent before running these operations.
- [Gmail edits](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/update) replace an unsent draft with the specified recipient, subject and body. No message is sent. [Meet changes](https://developers.google.com/workspace/meet/api/reference/rest/v2/spaces/patch) apply to app-created spaces. Use `TRUSTED` or `RESTRICTED`.
- Edits target specific resources. Supply identifiers such as a spreadsheet ID and single cell, message timestamp or paragraph block ID. Slides replaces all exact matches. Docs appends text. Notion replaces the paragraph contents. Confirm the target and payload before approving.

The [catalog](../packages/contracts/src/apps.ts) defines 50 operations for 15 apps. Use **Add app action** to create a branch from the workflow trigger. Each write or edit gets its own approval. The **App operation** menu switches between actions of the same kind. Changing the operation clears its fields. The tests use mocked accounts. Live checks require authorized resources and provider consent.

| App | Toolkit | Capabilities & tools | Fixture / Mocked REST | Live status |
| --- | --- | --- | --- | --- |
| Gmail | `gmail` | `gmail.read` (`gmail_read_inbox`), `gmail.draft.create` (`gmail_request_draft`, approval), `gmail.draft.update` (`gmail_draft_update`, approval) | verified (mocked) | blocked (R2) |
| Google Drive | `googledrive` | `drive.search` (`drive_search_files`), `drive.create` (`drive_create`, approval), `drive.update` (`drive_update`, approval) | verified (mocked) | blocked (R2) |
| Google Docs | `googledocs` | `docs.read` (`docs_read_document`), `docs.create` (`docs_request_create`, approval), `docs.update` (`docs_update`, approval) | verified (mocked) | blocked (R2) |
| Google Sheets | `googlesheets` | `sheets.read` (`sheets_read_range`), `sheets.append` (`sheets_request_append`, approval), `sheets.update` (`sheets_update`, approval) | verified (mocked) | blocked (R2) |
| Google Slides | `googleslides` | `slides.read` (`slides_read_presentation`), `slides.create` (`slides_request_create`, approval), `slides.update` (`slides_update`, approval) | verified (mocked) | blocked (R2) |
| Google Calendar | `googlecalendar` | `calendar.list` (`calendar_list_events`), `calendar.create` (`calendar_request_event`, approval), `calendar.update` (`calendar_update`, approval) | verified (mocked) | blocked (R2) |
| Google Meet | `googlemeet` | `meet.create` (`meet_request_space`, approval + read-back), `meet.read` (`meet_read`), `meet.update` (`meet_update`, approval) | verified (mocked) | blocked (Workspace + R2) |
| Google Photos | `googlephotos` | `photos.albums.list` (`photos_list_albums`), `photos.pick` (`photos_open_picker`), `photos.get_selection` (`photos_get_selection`), web Picker UI (`photos-picker.tsx`), `photos.album.create` (`photos_album_create`, approval), `photos.album.update` (`photos_album_update`, approval) | verified (mocked; handoff, polling, cancel, expiry, selection UI) | blocked (R2) |
| Google Tasks | `googletasks` | `tasks.list` (`tasks_list`), `tasks.create` (`tasks_request_create`, approval), `tasks.update` (`tasks_update`, approval) | verified (mocked) | blocked (R2) |
| Google Contacts | `googlecontacts` | `contacts.search` (`contacts_search`), `contacts.create` (`contacts_create`, approval), `contacts.update` (`contacts_update`, approval) | verified (mocked) | blocked (R2) |
| Google Forms | `googleforms` | `forms.read` (`forms_read`), `forms.summarize` (`forms_summarize`, aggregates answer text), `forms.create` (`forms_create`, approval), `forms.update` (`forms_update`, approval) | verified (mocked) | blocked (R2) |
| Google Chat | `google_chat` | `chat.spaces.list` (`chat_list_spaces`), `chat.message.create` (`chat_request_message`, approval), `chat.message.update` (`chat_message_update`, approval) | verified (mocked) | blocked (Workspace + R2) |
| Slack | `slack` | `slack.thread.read` (`slack_read_thread`), `slack.message.post` (`slack_request_post`, approval), `slack.message.update` (`slack_message_update`, approval) | verified (mocked) | blocked (R2) |
| GitHub | `github` | `github.repos.list` (`github_list_repos`), `github.pulls.list` (`github_list_pulls`), `github.issues.list` (`github_list_issues`), `github.issue.create` (`github_request_issue`, approval), `github.issue.update` (`github_issue_update`, approval) | verified (mocked) | blocked (R2) |
| Notion | `notion` | `notion.pages.search` (`notion_search_pages`), `notion.blocks.append` (`notion_request_append`, approval), `notion.block.update` (`notion_block_update`, approval) | verified (mocked) | blocked (R2) |

## Workspace-only caveats in C5

- **Google Meet** (`meet.googleapis.com/v2/spaces`, `meetings.space.created`) requires a Google Workspace account and sensitive-scope OAuth verification.
- **Google Chat** (`chat.googleapis.com/v1/spaces`, `chat.spaces.readonly`, `chat.messages.create`) requires a Google Workspace account with Chat API enabled and space membership.
- All Google sensitive/restricted OAuth scopes require Google Cloud OAuth verification (and CASA security assessment where restricted scopes such as Gmail/Drive are used in production for outside users).
