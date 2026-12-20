/** Provider requests and receipt checks for workspace actions. */
import { ProviderError } from "./store.js";
import { type AdapterProxy, CALENDAR_ID_RE, ID_RE, LOOMY_ALBUMS_URL, SPACE_RE, assertMatch, asText } from "./adapter-input.js";

/** Run only after account and capability checks in invokeAdapter. */
export async function workspaceActions(
  capability: "calendar.update" | "meet.read" | "meet.update" | "photos.albums.list" | "photos.album.create" | "photos.album.update" | "tasks.update" | "contacts.create" | "contacts.update",
  args: Record<string, unknown>,
  isLive: boolean,
  proxy: AdapterProxy,
) {
  switch (capability) {
    case "calendar.update": {
      const calendarId = assertMatch(args.calendarId, CALENDAR_ID_RE, "calendarId");
      const eventId = assertMatch(args.eventId, ID_RE, "eventId");
      const summary = asText(args.summary, "summary", 1024);
      if (!isLive) {
        return { demo: true, calendarId, eventId, summary };
      }
      const result = await proxy<{
        id?: string;
        summary?: string;
        htmlLink?: string;
        status?: string;
        updated?: string;
      }>(
        "google-calendar",
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
        "PATCH",
        { summary },
      );
      if (!result || result.id !== eventId || result.summary !== summary) {
        throw new ProviderError(502, "Google Calendar did not confirm the updated event");
      }
      return {
        calendarId,
        eventId: result.id,
        summary: result.summary,
        ...(typeof result.htmlLink === "string" ? { htmlLink: result.htmlLink } : {}),
        ...(typeof result.status === "string" ? { status: result.status } : {}),
        ...(typeof result.updated === "string" ? { updated: result.updated } : {}),
      };
    }

    case "meet.read": {
      const spaceId = assertMatch(args.spaceId, /^[A-Za-z0-9_-]{3,64}$/, "spaceId");
      const spaceName = `spaces/${spaceId}`;
      if (!isLive) {
        return {
          demo: true,
          space: spaceName,
          spaceId,
          meetingCode: spaceId,
          meetingUri: `https://meet.google.com/${spaceId}`,
          accessType: "TRUSTED",
        };
      }
      const result = await proxy<{
        name?: string;
        meetingCode?: string;
        meetingUri?: string;
        config?: { accessType?: string };
      }>(
        "google-meet",
        `https://meet.googleapis.com/v2/spaces/${encodeURIComponent(spaceId)}`,
        "GET",
      );
      const isMeetingCode = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(spaceId);
      if (
        !result ||
        typeof result.name !== "string" ||
        !SPACE_RE.test(result.name) ||
        (result.name !== spaceName && !(isMeetingCode && result.meetingCode === spaceId))
      ) {
        throw new ProviderError(502, "Google Meet did not return the requested space");
      }
      return {
        space: result.name,
        spaceId: result.name.slice("spaces/".length),
        ...(typeof result.meetingCode === "string" ? { meetingCode: result.meetingCode } : {}),
        ...(typeof result.meetingUri === "string" ? { meetingUri: result.meetingUri } : {}),
        ...(typeof result.config?.accessType === "string" ? { accessType: result.config.accessType } : {}),
      };
    }

    case "meet.update": {
      const spaceId = assertMatch(args.spaceId, /^[A-Za-z0-9_-]{3,64}$/, "spaceId");
      const accessType = assertMatch(args.accessType, /^(OPEN|TRUSTED|RESTRICTED)$/, "accessType");
      const spaceName = `spaces/${spaceId}`;
      if (!isLive) {
        return { demo: true, space: spaceName, spaceId, accessType };
      }
      const result = await proxy<{
        name?: string;
        meetingCode?: string;
        meetingUri?: string;
        config?: { accessType?: string };
      }>(
        "google-meet",
        `https://meet.googleapis.com/v2/spaces/${encodeURIComponent(spaceId)}?updateMask=config.accessType`,
        "PATCH",
        { config: { accessType } },
      );
      const confirmedAccessType = result?.config?.accessType;
      if (!result || result.name !== spaceName || confirmedAccessType !== accessType) {
        throw new ProviderError(502, "Google Meet did not confirm the updated space access");
      }
      return {
        space: result.name,
        spaceId,
        accessType: confirmedAccessType,
        ...(typeof result.meetingCode === "string" ? { meetingCode: result.meetingCode } : {}),
        ...(typeof result.meetingUri === "string" ? { meetingUri: result.meetingUri } : {}),
      };
    }

    case "photos.albums.list": {
      if (!isLive) return { demo: true, albums: [{ id: "demo_album", title: "Demo project album" }] };
      const response = await proxy<{ albums?: { id?: string; title?: string }[] }>("google-photos", LOOMY_ALBUMS_URL, "GET");
      if (!response || (response.albums !== undefined && !Array.isArray(response.albums))) {
        throw new ProviderError(502, "Google Photos returned an invalid album list.");
      }
      // Keep provider URLs and cover images out of the model context and the run journal.
      return { albums: (response.albums ?? []).slice(0, 10).map(album => {
        if (typeof album?.id !== "string" || !album.id) throw new ProviderError(502, "Google Photos returned an invalid album.");
        return { id: album.id, title: typeof album.title === "string" ? album.title.slice(0, 500) : "" };
      }) };
    }

    case "photos.album.create": {
      const title = asText(args.title, "title", 500);
      if (!isLive) {
        return { demo: true, albumId: "demo_album_1", title };
      }
      const result = await proxy<{
        id?: string;
        title?: string;
        productUrl?: string;
        isWriteable?: boolean;
      }>(
        "google-photos",
        "https://photoslibrary.googleapis.com/v1/albums",
        "POST",
        { album: { title } },
      );
      if (
        !result ||
        typeof result.id !== "string" ||
        !result.id.trim() ||
        result.title !== title ||
        result.isWriteable === false
      ) {
        throw new ProviderError(502, "Google Photos did not confirm the created album");
      }
      return {
        albumId: result.id,
        title: result.title,
        ...(typeof result.productUrl === "string" ? { productUrl: result.productUrl } : {}),
        ...(typeof result.isWriteable === "boolean" ? { isWriteable: result.isWriteable } : {}),
      };
    }

    case "photos.album.update": {
      const albumId = assertMatch(args.albumId, ID_RE, "albumId");
      const title = asText(args.title, "title", 500);
      if (!isLive) {
        return { demo: true, albumId, title };
      }
      const result = await proxy<{
        id?: string;
        title?: string;
        productUrl?: string;
        isWriteable?: boolean;
      }>(
        "google-photos",
        `https://photoslibrary.googleapis.com/v1/albums/${encodeURIComponent(albumId)}?updateMask=title`,
        "PATCH",
        { id: albumId, title },
      );
      if (
        !result ||
        result.id !== albumId ||
        result.title !== title ||
        result.isWriteable === false
      ) {
        throw new ProviderError(502, "Google Photos did not confirm the updated album");
      }
      return {
        albumId: result.id,
        title: result.title,
        ...(typeof result.productUrl === "string" ? { productUrl: result.productUrl } : {}),
        ...(typeof result.isWriteable === "boolean" ? { isWriteable: result.isWriteable } : {}),
      };
    }

    case "tasks.update": {
      const taskListId = assertMatch(args.taskListId, /^(?:@default|[A-Za-z0-9_-]{3,128})$/, "taskListId");
      const taskId = assertMatch(args.taskId, ID_RE, "taskId");
      const title = asText(args.title, "title", 1024);
      if (!isLive) {
        return { demo: true, taskListId, taskId, title };
      }
      const listPath = taskListId === "@default" ? "@default" : encodeURIComponent(taskListId);
      const result = await proxy<{
        id?: string;
        title?: string;
        status?: string;
        updated?: string;
      }>(
        "google-tasks",
        `https://tasks.googleapis.com/tasks/v1/lists/${listPath}/tasks/${encodeURIComponent(taskId)}`,
        "PATCH",
        { title },
      );
      if (!result || result.id !== taskId || result.title !== title) {
        throw new ProviderError(502, "Google Tasks did not confirm the updated task");
      }
      return {
        taskListId,
        taskId: result.id,
        title: result.title,
        ...(typeof result.status === "string" ? { status: result.status } : {}),
        ...(typeof result.updated === "string" ? { updated: result.updated } : {}),
      };
    }

    case "contacts.create": {
      const givenName = asText(args.givenName, "givenName", 200);
      const familyName = asText(args.familyName, "familyName", 200);
      if (!isLive) {
        return {
          demo: true,
          resourceName: "people/demo_contact_1",
          personId: "demo_contact_1",
          givenName,
          familyName,
        };
      }
      const result = await proxy<{
        resourceName?: string;
        etag?: string;
        names?: {
          givenName?: string;
          familyName?: string;
          displayName?: string;
          metadata?: { primary?: boolean };
        }[];
      }>(
        "google-contacts",
        "https://people.googleapis.com/v1/people:createContact",
        "POST",
        { names: [{ givenName, familyName }] },
      );
      const names = Array.isArray(result?.names) ? result.names : [];
      const primaryName = names.find((n) => n && n.metadata?.primary) ?? names[0];
      if (
        !result ||
        typeof result.resourceName !== "string" ||
        !/^people\/[A-Za-z0-9_-]{3,128}$/.test(result.resourceName) ||
        !primaryName ||
        primaryName.givenName !== givenName ||
        primaryName.familyName !== familyName
      ) {
        throw new ProviderError(502, "Google Contacts did not confirm the created contact");
      }
      return {
        resourceName: result.resourceName,
        personId: result.resourceName.slice("people/".length),
        givenName: primaryName.givenName,
        familyName: primaryName.familyName,
        ...(typeof primaryName.displayName === "string" ? { displayName: primaryName.displayName } : {}),
        ...(typeof result.etag === "string" && result.etag ? { etag: result.etag } : {}),
      };
    }

    case "contacts.update": {
      const personId = assertMatch(args.personId, ID_RE, "personId");
      const givenName = asText(args.givenName, "givenName", 200);
      const familyName = asText(args.familyName, "familyName", 200);
      const resourceName = `people/${personId}`;
      if (!isLive) {
        return { demo: true, resourceName, personId, givenName, familyName };
      }
      const current = await proxy<{
        resourceName?: string;
        etag?: string;
        metadata?: { sources?: { type?: string; etag?: string; id?: string }[] };
      }>(
        "google-contacts",
        `https://people.googleapis.com/v1/people/${encodeURIComponent(personId)}?personFields=names,metadata`,
        "GET",
      );
      if (
        !current ||
        current.resourceName !== resourceName ||
        typeof current.etag !== "string" ||
        !current.etag.trim() || !current.metadata?.sources?.some(source => source.type === "CONTACT" && source.etag)
      ) {
        throw new ProviderError(502, "Google Contacts did not return the current contact etag");
      }
      const result = await proxy<{
        resourceName?: string;
        etag?: string;
        names?: {
          givenName?: string;
          familyName?: string;
          displayName?: string;
          metadata?: { primary?: boolean };
        }[];
      }>(
        "google-contacts",
        `https://people.googleapis.com/v1/people/${encodeURIComponent(personId)}:updateContact?updatePersonFields=names`,
        "PATCH",
        { etag: current.etag, metadata: { sources: current.metadata.sources.filter(source => source.type === "CONTACT") }, names: [{ givenName, familyName }] },
      );
      const names = Array.isArray(result?.names) ? result.names : [];
      const primaryName = names.find((n) => n && n.metadata?.primary) ?? names[0];
      if (
        !result ||
        result.resourceName !== resourceName ||
        !primaryName ||
        primaryName.givenName !== givenName ||
        primaryName.familyName !== familyName
      ) {
        throw new ProviderError(502, "Google Contacts did not confirm the updated contact");
      }
      return {
        resourceName: result.resourceName,
        personId,
        givenName: primaryName.givenName,
        familyName: primaryName.familyName,
        ...(typeof primaryName.displayName === "string" ? { displayName: primaryName.displayName } : {}),
        ...(typeof result.etag === "string" && result.etag ? { etag: result.etag } : {}),
      };
    }
  }
}
