import supabase from "@server/supabase";
import { EventQuestion, EventSlot, EventSlotForm, formdata } from "@lib/constants";
import { logAttendance } from "./user";
import { filterEventsForInternalVisibility } from "@lib/internalEventVisibility";
import { normalizeEventQuestions } from "@lib/eventQuestions";
import {
  deriveAttendanceCap,
  deriveEventRange,
  localDatetimeToStorage,
  shiftSlots,
  validateEventSlots,
} from "./eventSlotUtils";

export {
  deriveAttendanceCap,
  deriveEventRange,
  shiftSlots,
  validateEventSlots,
} from "./eventSlotUtils";

/** Lean columns for bulletin list / search — excludes heavy or sensitive fields. */
const EVENT_QUESTIONS_EMBED = "event_questions(id,sort_order,prompt,type,options,required)";

const EVENT_LIST_SELECT =
  `id,created_at,end_date,location_str,start_date,tags,title,attendance,dependent_on,poster,rsvp,org_id,orgs!inner(name,pfp_str),attendance_cap,track_attendance,rsvp_required,type,food_provided,as_funding,${EVENT_QUESTIONS_EMBED}`;

/** Full columns for admin tables, edit forms, and single-event detail fetches. */
const EVENT_FULL_SELECT =
  `id,content,created_at,end_date,location_str,start_date,tags,title,dependent_on,attendance,poster,rsvp,org_id,orgs!inner(name,pfp_str),attendance_cap,track_attendance,rsvp_required,type,password,manual_attendance,attendance_token,food_provided,as_funding,${EVENT_QUESTIONS_EMBED}`;

export type CreateEventSuccess = {
  eventId: string;
  attendanceToken: string | null;
};

function generateAttendanceToken(): string {
  return crypto.randomUUID();
}

type SlotStatsRow = {
  slot_id: number;
  event_id: number;
  starts_at: string;
  ends_at: string;
  capacity: number | null;
  rsvp_count: number;
  attended_count: number;
};

async function enrichEventsWithSlotStats<T extends { id: number | string }>(events: T[]) {
  if (!events.length) return events.map((event) => ({ ...event, slots: [] as EventSlot[] }));

  const eventIds = events.map((event) => Number(event.id));
  const { data: stats, error } = await supabase
    .from("event_slot_stats")
    .select("slot_id, event_id, starts_at, ends_at, capacity, rsvp_count, attended_count")
    .in("event_id", eventIds)
    .order("starts_at", { ascending: true });

  if (error) {
    console.error("Error fetching event slot stats:", error.message);
  }

  const slotsByEvent = new Map<number, EventSlot[]>();
  for (const row of (stats ?? []) as SlotStatsRow[]) {
    const list = slotsByEvent.get(row.event_id) ?? [];
    list.push({
      id: String(row.slot_id),
      event_id: String(row.event_id),
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      capacity: row.capacity,
      rsvp_count: Number(row.rsvp_count ?? 0),
      attended_count: Number(row.attended_count ?? 0),
    });
    slotsByEvent.set(row.event_id, list);
  }

  return events.map((event) => {
    const nested = event as T & { event_questions?: unknown; questions?: unknown };
    return {
      ...event,
      slots: slotsByEvent.get(Number(event.id)) ?? [],
      questions: normalizeEventQuestions(nested.event_questions ?? nested.questions),
    };
  });
}

export async function fetchEventSlotStatsForEvent(eventId: string) {
  const { data: stats, error } = await supabase
    .from("event_slot_stats")
    .select("slot_id, event_id, starts_at, ends_at, capacity, rsvp_count, attended_count")
    .eq("event_id", Number(eventId))
    .order("starts_at", { ascending: true });

  if (error) return { slots: null as EventSlot[] | null, error };

  const slots = ((stats ?? []) as SlotStatsRow[]).map((row) => ({
    id: String(row.slot_id),
    event_id: String(row.event_id),
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    capacity: row.capacity,
    rsvp_count: Number(row.rsvp_count ?? 0),
    attended_count: Number(row.attended_count ?? 0),
  }));

  return { slots, error: null };
}

export async function fetchEventContent(eventId: string) {
  const { data, error } = await supabase
    .from("events")
    .select("content")
    .eq("id", eventId)
    .eq("deleted", false)
    .maybeSingle();

  return { content: data?.content ?? "", error };
}

async function replaceEventSlots(eventId: string, slots: EventSlotForm[]) {
  const validSlots = slots.filter((slot) => slot.starts_at && slot.ends_at);
  if (!validSlots.length) return null;

  const { error: deleteError } = await supabase
    .from("event_slots")
    .delete()
    .eq("event_id", eventId);
  if (deleteError) return deleteError;

  const { error: insertError } = await supabase.from("event_slots").insert(
    validSlots.map((slot) => ({
      event_id: Number(eventId),
      starts_at: localDatetimeToStorage(slot.starts_at),
      ends_at: localDatetimeToStorage(slot.ends_at),
      capacity:
        slot.capacity != null && slot.capacity !== ("" as unknown as number)
          ? Number(slot.capacity)
          : null,
    })),
  );
  return insertError;
}

async function upsertEventSlots(eventId: string, slots: EventSlotForm[]) {
  const validSlots = slots.filter((slot) => slot.starts_at && slot.ends_at);
  if (!validSlots.length) return null;

  const { data: reservedSlots, error: reservedError } = await supabase
    .from("events_log")
    .select("event_slot_id")
    .eq("event_id", eventId)
    .not("event_slot_id", "is", null);
  if (reservedError) return reservedError;

  const protectedIds = new Set(
    (reservedSlots ?? [])
      .map((row) => row.event_slot_id)
      .filter((slotId): slotId is number => slotId != null),
  );
  const keepIds = new Set(
    validSlots
      .map((slot) => (slot.id ? Number(slot.id) : null))
      .filter((slotId): slotId is number => slotId != null),
  );

  const { data: currentSlots, error: currentError } = await supabase
    .from("event_slots")
    .select("id")
    .eq("event_id", eventId);
  if (currentError) return currentError;

  for (const slot of currentSlots ?? []) {
    if (!keepIds.has(slot.id) && !protectedIds.has(slot.id)) {
      const { error } = await supabase.from("event_slots").delete().eq("id", slot.id);
      if (error) return error;
    }
  }

  for (const slot of validSlots) {
    const payload = {
      starts_at: localDatetimeToStorage(slot.starts_at),
      ends_at: localDatetimeToStorage(slot.ends_at),
      capacity:
        slot.capacity != null && slot.capacity !== ("" as unknown as number)
          ? Number(slot.capacity)
          : null,
    };
    if (slot.id) {
      const { error } = await supabase.from("event_slots").update(payload).eq("id", slot.id);
      if (error) return error;
    } else {
      const { error } = await supabase.from("event_slots").insert({
        event_id: Number(eventId),
        ...payload,
      });
      if (error) return error;
    }
  }

  return null;
}

async function upsertEventQuestions(eventId: string, questions: EventQuestion[] | undefined) {
  const valid = (questions ?? []).filter((question) => question.prompt.trim()).slice(0, 8);
  const { data: current, error: currentError } = await supabase
    .from("event_questions")
    .select("id")
    .eq("event_id", eventId);
  if (currentError) return currentError;

  const keepIds = new Set(
    valid
      .map((question) => (question.id ? Number(question.id) : null))
      .filter((id): id is number => id != null && Number.isFinite(id)),
  );
  const currentIds = (current ?? []).map((row) => Number(row.id));
  let answeredIds = new Set<number>();
  if (currentIds.length) {
    const { data: answered } = await supabase
      .from("event_question_answers")
      .select("question_id")
      .in("question_id", currentIds);
    answeredIds = new Set((answered ?? []).map((row) => Number(row.question_id)));
  }

  for (const row of current ?? []) {
    if (!keepIds.has(row.id) && !answeredIds.has(row.id)) {
      const { error } = await supabase.from("event_questions").delete().eq("id", row.id);
      if (error) return error;
    }
  }

  for (const [index, question] of valid.entries()) {
    const payload = {
      event_id: Number(eventId),
      sort_order: index,
      prompt: question.prompt.trim(),
      type: question.type,
      options:
        question.type === "choice"
          ? (question.options ?? []).map((option) => option.trim()).filter(Boolean)
          : null,
      required: question.required !== false,
    };
    if (question.id) {
      const { error } = await supabase
        .from("event_questions")
        .update(payload)
        .eq("id", Number(question.id));
      if (error) return error;
    } else {
      const { error } = await supabase.from("event_questions").insert(payload);
      if (error) return error;
    }
  }
  return null;
}

function generateRecurringDates(
  startDateStr: string,
  recurrenceEndStr: string,
  rate: "daily" | "weekly" | "biweekly" | "monthly",
): string[] {
  const dates: string[] = [];
  const start = new Date(startDateStr);
  const endDate = new Date(recurrenceEndStr + "T23:59:59");
  if (endDate < start) return [startDateStr];

  const current = new Date(start);

  while (current <= endDate) {
    dates.push(current.toISOString().slice(0, 16));
    switch (rate) {
      case "daily":
        current.setDate(current.getDate() + 1);
        break;
      case "weekly":
        current.setDate(current.getDate() + 7);
        break;
      case "biweekly":
        current.setDate(current.getDate() + 14);
        break;
      case "monthly":
        current.setMonth(current.getMonth() + 1);
        break;
    }
  }

  return dates;
}

const EVENT_IMAGES_BUCKET = "event.images";

/** Extract storage path from a Supabase public URL for event.images bucket, or null if not from this bucket. */
function getEventImageStoragePath(posterUrl: string): string | null {
  if (!posterUrl || typeof posterUrl !== "string") return null;
  const prefix = `/storage/v1/object/public/${EVENT_IMAGES_BUCKET}/`;
  const i = posterUrl.indexOf(prefix);
  if (i === -1) return null;
  return posterUrl.slice(i + prefix.length);
}

export const fetchEventByOrg = async (uid: string, includeAllEvents: boolean = false) => {
  if (includeAllEvents) {
    const { data, error } = await supabase
      .from("events")
      .select(EVENT_FULL_SELECT)
      .eq("deleted", false)
      .order("created_at", { ascending: false });
    if (error) return { data, error };
    const enriched = await enrichEventsWithSlotStats(data ?? []);
    return { data: enriched, error: null };
  }
  console.log("FETCH USER ORGS");
  const { data: orgs, error } = await supabase
    .from("user_org_roles")
    .select("org_uuid")
    .eq("user_uuid", uid);
  if (error) return { data: null, error };
  const { data, error: eventsError } = await supabase
    .from("events")
    .select(EVENT_FULL_SELECT)
    .in(
      "org_id",
      orgs.map((org) => org.org_uuid),
    )
    .eq("deleted", false)
    .order("created_at", { ascending: false });
  if (eventsError) return { data: null, error: eventsError };
  const enriched = await enrichEventsWithSlotStats(data ?? []);
  return { data: enriched, error: null };
};

export const fetchEventById = async (eventId: string) => {
  const { data, error } = await supabase
    .from("events")
    .select(EVENT_FULL_SELECT)
    .eq("id", eventId)
    .eq("deleted", false)
    .maybeSingle();
  if (error || !data) return { event: null, error: error ?? { message: "Event not found" } };
  const [enriched] = await enrichEventsWithSlotStats([data]);
  return { event: enriched, error: null };
};

export const fetchEventAttendanceToken = async (eventId: string) => {
  const { data, error } = await supabase
    .from("events")
    .select("attendance_token, track_attendance")
    .eq("id", eventId)
    .eq("deleted", false)
    .maybeSingle();
  if (error || !data?.attendance_token || !data.track_attendance) {
    return { token: null, error: error ?? { message: "No attendance token for this event" } };
  }
  return { token: String(data.attendance_token), error: null };
};

export const createEvent = async (formData: formdata, activeOrgName: string) => {
  const { data: org_name } = await supabase.from("orgs").select("uuid").eq("name", activeOrgName);
  if (!org_name || org_name.length === 0) return { message: "No org found" };

  const eventType = formData.type ?? "external";
  const isInternal = eventType === "internal";
  const isForum = eventType === "forum";
  const recurringRate = isForum ? "none" : (formData.recurring_rate ?? "none");
  const recurrenceEnd = formData.recurrence_end_date ?? "";

  if (!isForum) {
    const slotError = validateEventSlots(formData.slots);
    if (slotError) return { message: slotError };
  }

  const buildEventPayload = (slots: EventSlotForm[]) => {
    const slotRange = deriveEventRange(slots);
    const attendanceCap = deriveAttendanceCap(slots);
    const tracksAttendance = !isForum && (formData.track_attendance ?? false);

    return {
      title: formData.title,
      password: formData.password,
      attendance_token: tracksAttendance ? generateAttendanceToken() : null,
      start_date: isForum ? (null as unknown as string) : (slotRange?.start_date ?? null),
      end_date: isForum ? (null as unknown as string) : (slotRange?.end_date ?? null),
      location: isForum ? [] : formData.location,
      location_str: isForum ? "" : formData.location_str,
      content: formData.content,
      tags: isInternal || isForum ? [] : formData.tags,
      org_id: org_name[0].uuid,
      poster: isInternal ? "" : formData.poster,
      dependent_on: formData.dependent_on,
      attendance_cap: isForum ? null : attendanceCap,
      track_attendance: tracksAttendance,
      rsvp_required: isForum ? false : (formData.rsvp_required ?? false),
      food_provided: isForum ? null : (formData.food_provided?.trim() || null),
      as_funding: isForum ? false : (formData.as_funding ?? false),
      type: eventType,
      manual_attendance: isForum
        ? null
        : !(formData.track_attendance ?? false) &&
            formData.manual_attendance !== undefined &&
            formData.manual_attendance !== ""
          ? Number(formData.manual_attendance)
          : null,
    };
  };

  const syncSlotsForEvent = async (eventId: string, slots: EventSlotForm[]) => {
    return replaceEventSlots(eventId, slots);
  };

  const templateSlots = formData.slots ?? [];

  if (recurringRate !== "none" && recurrenceEnd && recurrenceEnd.trim() !== "") {
    const firstSlot = templateSlots[0];
    const startDates = generateRecurringDates(
      firstSlot.starts_at,
      recurrenceEnd,
      recurringRate as "daily" | "weekly" | "biweekly" | "monthly",
    );
    const templateStartMs = new Date(firstSlot.starts_at).getTime();

    if (startDates.length === 0) return { message: "No occurrences in date range" };
    if (startDates.length > 100) {
      return { message: "Too many occurrences (max 100). Please shorten the date range." };
    }

    console.log("----------INSERT RECURRING EVENTS-----------", startDates.length);
    let firstResult: CreateEventSuccess | null = null;
    for (const occurrenceStart of startDates) {
      const offsetMs = new Date(occurrenceStart).getTime() - templateStartMs;
      const occurrenceSlots = shiftSlots(templateSlots, offsetMs);
      const payload = buildEventPayload(occurrenceSlots);
      const { data: insertedEvent, error } = await supabase
        .from("events")
        .insert([payload])
        .select("id, attendance_token")
        .single();
      if (error) return error;
      if (insertedEvent?.id) {
        const slotError = await syncSlotsForEvent(String(insertedEvent.id), occurrenceSlots);
        if (slotError) return slotError;
        const questionError = await upsertEventQuestions(String(insertedEvent.id), formData.questions);
        if (questionError) return questionError;
        if (!firstResult) {
          firstResult = {
            eventId: String(insertedEvent.id),
            attendanceToken: insertedEvent.attendance_token
              ? String(insertedEvent.attendance_token)
              : null,
          };
        }
      }
    }
    return firstResult ?? { message: "No events created" };
  }

  console.log("----------INSERT NEW EVENT-----------");
  const payload = buildEventPayload(templateSlots);
  const { data: insertedEvent, error } = await supabase
    .from("events")
    .insert([payload])
    .select("id, attendance_token")
    .single();
  if (error) return error;
  if (insertedEvent?.id) {
    const slotError = await syncSlotsForEvent(String(insertedEvent.id), templateSlots);
    if (slotError) return slotError;
    const questionError = await upsertEventQuestions(String(insertedEvent.id), formData.questions);
    if (questionError) return questionError;
    return {
      eventId: String(insertedEvent.id),
      attendanceToken: insertedEvent.attendance_token
        ? String(insertedEvent.attendance_token)
        : null,
    } satisfies CreateEventSuccess;
  }
  return { message: "Event was not created" };
};

export const deleteEvent = async (id: string) => {
  console.log("-------------DELETE EVENT-------------");

  const { data: eventRow } = await supabase.from("events").select("poster").eq("id", id).single();
  const poster = (eventRow as { poster?: string } | null)?.poster;
  const storagePath = getEventImageStoragePath(poster ?? "");
  if (storagePath) {
    await supabase.storage.from(EVENT_IMAGES_BUCKET).remove([storagePath]);
  }

  const { error } = await supabase.from("events").update({ deleted: true }).eq("id", id);
  return error;
};

export const updateEvent = async (eventId: string, formData: formdata) => {
  const eventType = formData.type ?? "external";
  const isInternal = eventType === "internal";
  const isForum = eventType === "forum";

  if (!isForum) {
    const slotError = validateEventSlots(formData.slots);
    if (slotError) return { message: slotError };
  }

  const slots = formData.slots ?? [];
  const slotRange = deriveEventRange(slots);
  const attendanceCap = deriveAttendanceCap(slots);
  const tracksAttendance = !isForum && (formData.track_attendance ?? false);

  let attendanceToken: string | undefined;
  if (tracksAttendance) {
    const { data: existing } = await supabase
      .from("events")
      .select("attendance_token")
      .eq("id", eventId)
      .maybeSingle();
    if (!existing?.attendance_token) {
      attendanceToken = generateAttendanceToken();
    }
  }

  const { error } = await supabase
    .from("events")
    .update({
      title: formData.title,
      password: formData.password,
      start_date: isForum ? (null as unknown as string) : (slotRange?.start_date ?? null),
      end_date: isForum ? (null as unknown as string) : (slotRange?.end_date ?? null),
      location: isForum ? [] : formData.location,
      location_str: isForum ? "" : formData.location_str,
      content: formData.content,
      tags: isInternal || isForum ? [] : formData.tags,
      poster: isInternal ? "" : formData.poster,
      dependent_on: formData.dependent_on,
      attendance_cap: isForum ? null : attendanceCap,
      track_attendance: tracksAttendance,
      rsvp_required: isForum ? false : (formData.rsvp_required ?? false),
      ...(attendanceToken ? { attendance_token: attendanceToken } : {}),
      food_provided: isForum ? null : (formData.food_provided?.trim() || null),
      as_funding: isForum ? false : (formData.as_funding ?? false),
      type: eventType,
      manual_attendance: isForum
        ? null
        : !(formData.track_attendance ?? false) &&
            formData.manual_attendance !== undefined &&
            formData.manual_attendance !== ""
          ? Number(formData.manual_attendance)
          : null,
    })
    .eq("id", eventId);
  if (error) return error;

  if (!isForum && slots.length > 0) {
    const slotError = await upsertEventSlots(eventId, slots);
    if (slotError) return slotError;
  }
  if (!isForum) {
    return upsertEventQuestions(eventId, formData.questions);
  }
  return null;
};

export const queryEventsBySearchAndFilters = async (
  keyword: string,
  tagFilters: string[],
  orgFilters: string[],
  typeFilters: string[],
  sortMethod: string,
  userId: string | undefined,
  options?: {
    internalFilter?: boolean;
    isSuperOrg?: boolean;
    userOrgIds?: string[];
    upcomingLimit?: number;
    excludeIds?: Array<string | number>;
    eventId?: string;
  },
) => {
  const {
    internalFilter = false,
    isSuperOrg = false,
    userOrgIds,
    upcomingLimit,
    excludeIds,
    eventId,
  } = options ?? {};

  const buildQuery = () => {
    let query = supabase
      .from("events")
      .select(EVENT_LIST_SELECT)
      .ilike("title", `%${keyword}%`)
      .eq("deleted", false);

    if (internalFilter) query = query.eq("type", "internal");

    if (tagFilters.length > 0) query = query.overlaps("tags", tagFilters);

    if (orgFilters.length > 0) {
      query = query.in("orgs.name", orgFilters);
    }
    if (typeFilters.length > 0) {
      query = query.in("type", typeFilters);
    }
    if (eventId) query = query.eq("id", eventId);
    if (excludeIds?.length) {
      query = query.not("id", "in", `(${excludeIds.map(Number).join(",")})`);
    }

    if (sortMethod === "Event Name (A-Z)") query = query.order("title", { ascending: true });
    else query = query.order("start_date", { ascending: true, nullsFirst: false });
    return query;
  };

  // Filter internal events: only show to users with org membership matching event's org_id.
  // org_id is bigint from Postgres; membership ids are strings in app state — compare as strings.
  const membershipPromise = (async () => {
    let membershipOrgIds = userOrgIds ?? [];
    if (!isSuperOrg && userId && membershipOrgIds.length === 0) {
      membershipOrgIds = (
        (await supabase.from("user_org_roles").select("org_uuid").eq("user_uuid", userId)).data ?? []
      ).map((row: { org_uuid: string | number }) => String(row.org_uuid));
    }
    return membershipOrgIds;
  })();

  if (upcomingLimit) {
    const now = new Date().toISOString();
    const membershipOrgIdsPromise = membershipPromise;
    const collected: NonNullable<Awaited<ReturnType<typeof buildQuery>>["data"]> = [];
    let offset = 0;

    while (collected.length < upcomingLimit) {
      const { data, error } = await buildQuery()
        .order("id", { ascending: true })
        .or(
          `and(or(end_date.gte.${now},and(end_date.is.null,start_date.gte.${now})),or(type.is.null,type.neq.forum))`,
        )
        .range(offset, offset + upcomingLimit - 1);
      if (error) return { events: [], error };

      const membershipOrgIds = await membershipOrgIdsPromise;
      const visible = filterEventsForInternalVisibility(data ?? [], {
        isSuperOrg,
        userOrgIds: membershipOrgIds,
        userId,
      });
      collected.push(...visible.slice(0, upcomingLimit - collected.length));
      if (!data || data.length < upcomingLimit) break;
      offset += upcomingLimit;
    }

    const enriched = await enrichEventsWithSlotStats(collected);
    return { events: enriched, error: null };
  }

  const [{ data, error }, membershipOrgIds] = await Promise.all([buildQuery(), membershipPromise]);

  const filteredEvents = filterEventsForInternalVisibility(data ?? [], {
    isSuperOrg,
    userOrgIds: membershipOrgIds,
    userId,
  });

  const enriched = await enrichEventsWithSlotStats(filteredEvents);
  return { events: enriched, error };
};

export const queryPeopleBySearchAndFilters = async (
  keyword: string,
  tagFilters: string[],
  orgFilters: string[],
  sortMethod: string,
) => {
  let query = supabase
    .from("users")
    .select(
      "uuid,email,created_at,points,resume_link,resume_storage_path,expected_grad,major,first_name,last_name",
    )
    .eq("resume_visible", true)
    .or("resume_link.neq.,resume_storage_path.neq.");

  if (keyword.trim()) {
    query = query.or(
      `first_name.ilike.%${keyword}%,last_name.ilike.%${keyword}%,major.ilike.%${keyword}%`,
    );
  }
  if (tagFilters.length > 0) query = query.in("expected_grad", tagFilters);

  if (orgFilters.length > 0) {
    query = query.in("major", orgFilters);
  }

  if (sortMethod === "Events attended") query = query.order("points", { ascending: true });
  else if (sortMethod == "First Name (A-Z)")
    query = query.order("first_name", { ascending: false });
  else if (sortMethod == "Last Name (A-Z)") query = query.order("last_name", { ascending: false });
  else query = query.order("created_at", { ascending: false });

  const { data, error } = await query;
  return { People: data ?? [], error };
};

// for attended events list
export const verifyEventAttendance = async (
  eventId: string,
  userId: string,
  password: string,
  eventSlotId?: string | null,
) => {
  console.log("----------VERIFYING EVENT ATTENDANCE-----------");
  const error = await logAttendance(eventId, userId, password, eventSlotId);
  // check password, update events_log, update user points/attended list

  if (error) {
    console.log("Attendance verification failed:", error);
  } else {
    console.log("Attendance successfully logged");
  }

  return { error };
};
