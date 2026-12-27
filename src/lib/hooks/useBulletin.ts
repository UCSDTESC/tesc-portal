import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

import { fetchGradYears, fetchOrgs } from "@services/organization";
import { editRSVP, fetchRSVPAndAttended, fetchUserExpectedGrad, logAttendance } from "@services/user";
import {
  fetchEventSlotStatsForEvent,
  queryEventsBySearchAndFilters,
  queryPeopleBySearchAndFilters,
} from "@services/event";
import UserContext, { User } from "@lib/UserContext";
import { Event, Member, PortalMode, canAccessRecruiterData } from "@lib/constants";
import { useDebouncedValue } from "@lib/hooks/useDebouncedValue";
import DisplayToast from "@lib/hooks/useToast";
import { buildAsAttendanceFormUrl } from "@lib/asAttendanceForm";
import { SIDEBAR_PAGE_SIZE } from "@lib/sidebarPage";
import { parseEventTime } from "@lib/eventListOrder";
import { hasEventPoster } from "@lib/eventPoster";
import type { EventQuestion } from "@lib/constants";
import type { EventQuestionAnswers } from "@lib/eventQuestions";
import { saveEventQuestionAnswers } from "@services/eventQuestions";

function preloadEventPosters(events: Event[]) {
  for (const event of events) {
    if (hasEventPoster(event.poster)) {
      const image = new Image();
      image.src = event.poster;
    }
  }
}

// custom hook for bulletin component
export function useBulletin(
  User: User | null,
  portalMode: PortalMode,
  onAsAttendanceForm?: (url: string) => void,
  view?: { selectedId: string; upcoming: boolean },
) {
  const { setShowLoginModal, setLoginModalContext, activeOrgName, userOrgIds } = useContext(UserContext);
  const [data, setData] = useState<Event[]>();
  const [isLoadingRemaining, setIsLoadingRemaining] = useState(false);
  const requestIdRef = useRef(0);
  const hasCompleteDataRef = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [People, setPeople] = useState<Member[]>();
  const [isLoading, setIsLoading] = useState(true);
  const [rsvpByEvent, setRsvpByEvent] = useState<Record<string, string> | null>(null);
  const [attendedByEvent, setAttendedByEvent] = useState<Record<string, string> | null>(null);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 400);
  const [orgs, setOrgs] = useState<string[]>([]);
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [orgFilters, setOrgFilters] = useState<string[]>([]);
  const [typeFilters, setTypeFilters] = useState<string[]>([]);
  const [internalFilter, setInternalFilter] = useState<boolean>(false);
  const [sortMethod, setSortMethod] = useState<string>("");
  const [gradYears, setGradYears] = useState<string[]>([]);

  useEffect(() => {
    const getGradYears = async () => {
      const { gradYears, error } = await fetchGradYears();
      if (gradYears) {
        setGradYears(gradYears);
      } else {
        console.error(error?.message);
        DisplayToast("Error Fetching Grad Years", "error");
      }
    };
    const getOrgs = async () => {
      const { events, error } = await fetchOrgs();
      if (events) {
        setOrgs(events);
      } else if (error) {
        console.error(error.message);
        DisplayToast("Error fetching organizations", "error");
      }
    };
    getOrgs();
    getGradYears();
  }, []);

  const patchEventSlotStats = useCallback(async (eventId: string) => {
    const { slots, error } = await fetchEventSlotStatsForEvent(eventId);
    if (error || !slots) return;
    setData((prev) =>
      prev?.map((event) => (String(event.id) === String(eventId) ? { ...event, slots } : event)),
    );
  }, []);

  const fetchData = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const isCurrentRequest = () => requestId === requestIdRef.current;
    const recruiterView = portalMode === "recruiter";
    const recruiterAccess = recruiterView && canAccessRecruiterData(User?.role);

    if (!User) {
      setIsLoading(false);
      if (recruiterView) {
        setPeople(undefined);
      }
      return;
    }

    if (recruiterView && !recruiterAccess) {
      setIsLoading(false);
      setPeople(undefined);
      return;
    }

    setIsLoading(true);
    setIsLoadingRemaining(false);

    const isSuperOrg = activeOrgName === "super_org";
    if (recruiterAccess) {
      const { People, error } = await queryPeopleBySearchAndFilters(
        debouncedSearch,
        tagFilters,
        orgFilters,
        sortMethod,
      );
      if (!isCurrentRequest()) return;
      if (People) {
        setPeople(People as unknown as Member[]);
      } else {
        console.error(error?.message);
      }
      setIsLoading(false);
    } else {
      const options = { internalFilter, isSuperOrg, userOrgIds };
      const loadEvents = (extra: Partial<NonNullable<Parameters<typeof queryEventsBySearchAndFilters>[6]>> = {}) =>
        queryEventsBySearchAndFilters(
          debouncedSearch,
          tagFilters,
          orgFilters,
          typeFilters,
          sortMethod,
          User?.id,
          { ...options, ...extra },
        );

      const currentView = viewRef.current;
      const progressive =
        currentView !== undefined &&
        currentView.upcoming &&
        !hasCompleteDataRef.current &&
        sortMethod !== "Event Name (A-Z)";

      if (progressive) {
        const selectedId = currentView.selectedId;
        let linkedEvent: Event | null = null;
        let initialPublished = false;

        if (selectedId && selectedId !== "-1") {
          void loadEvents({ eventId: selectedId }).then((result) => {
            if (!isCurrentRequest() || result.error || !result.events.length) return;
            linkedEvent = result.events[0] as unknown as Event;
            if (initialPublished) {
              const linked = linkedEvent;
              setData((prev) => {
                if (!prev || prev.some((event) => String(event.id) === String(linked.id))) {
                  return prev;
                }
                return [...prev, linked];
              });
            }
          });
        }

        const initial = await loadEvents({ upcomingLimit: SIDEBAR_PAGE_SIZE });
        if (!isCurrentRequest()) return;

        if (!initial.error && initial.events.length > 0) {
          const firstEvents = initial.events as unknown as Event[];
          const linked = linkedEvent as Event | null;
          const initialData =
            linked && !firstEvents.some((event) => String(event.id) === String(linked.id))
              ? [...firstEvents, linked]
              : firstEvents;

          preloadEventPosters(firstEvents);
          setData(initialData);
          initialPublished = true;
          setIsLoading(false);
          setIsLoadingRemaining(true);

          void loadEvents({ excludeIds: firstEvents.map((event) => event.id) })
            .then((remaining) => {
              if (!isCurrentRequest()) return;
              if (remaining.error) {
                console.error(remaining.error.message);
                DisplayToast("Error fetching events", "error");
                return;
              }
              const rest = remaining.events as unknown as Event[];
              hasCompleteDataRef.current = true;
              setData((prev) => {
                // Keep the initially rendered events and any slot updates made while loading.
                const firstIds = new Set(firstEvents.map((event) => String(event.id)));
                const currentFirst = (prev ?? initialData).filter((event) =>
                  firstIds.has(String(event.id)),
                );
                const merged = [...currentFirst, ...rest];
                if (sortMethod === "Event Name (A-Z)") return merged;
                return merged.sort((a, b) => {
                  const aTime = parseEventTime(a.start_date);
                  const bTime = parseEventTime(b.start_date);
                  if (aTime === null) return bTime === null ? 0 : 1;
                  if (bTime === null) return -1;
                  return aTime - bTime;
                });
              });
            })
            .catch((error) => {
              if (!isCurrentRequest()) return;
              console.error(error);
              DisplayToast("Error fetching events", "error");
            })
            .finally(() => {
              if (isCurrentRequest()) {
                initialPublished = false;
                setIsLoadingRemaining(false);
              }
            });
          return;
        }
      }

      const { events, error } = await loadEvents();
      if (!isCurrentRequest()) return;
      if (!error && events) {
        hasCompleteDataRef.current = true;
        setData(events as unknown as Event[]);
      } else {
        console.error(error?.message);
        DisplayToast("Error fetching events", "error");
      }
      setIsLoading(false);
    }
  }, [
    debouncedSearch,
    tagFilters,
    orgFilters,
    typeFilters,
    sortMethod,
    User?.id,
    User?.role,
    internalFilter,
    activeOrgName,
    portalMode,
    userOrgIds,
  ]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const refreshUserEventStatus = useCallback(async () => {
    if (!User?.email) {
      setRsvpByEvent(null);
      setAttendedByEvent(null);
      return;
    }

    const { rsvpByEvent: rsvpMap, attendedByEvent: attendedMap, error } =
      await fetchRSVPAndAttended(User.email);
    if (rsvpMap && attendedMap) {
      setRsvpByEvent(rsvpMap);
      setAttendedByEvent(attendedMap);
    } else if (error) {
      console.error(error.message);
      DisplayToast("Error fetching user history", "error");
    }
  }, [User?.email]);

  useEffect(() => {
    refreshUserEventStatus();
  }, [refreshUserEventStatus]);

  const refreshEventView = useCallback(
    async (eventId?: string) => {
      await refreshUserEventStatus();
      if (eventId) {
        await patchEventSlotStats(eventId);
      }
    },
    [refreshUserEventStatus, patchEventSlotStats],
  );

  const applyUserRsvp = useCallback((eventId: string, slotId: string) => {
    setRsvpByEvent((prev) => ({ ...(prev ?? {}), [eventId]: slotId }));
  }, []);

  const clearUserRsvp = useCallback((eventId: string) => {
    setRsvpByEvent((prev) => {
      if (!prev?.[eventId]) return prev;
      const next = { ...prev };
      delete next[eventId];
      return next;
    });
  }, []);

  const applyUserAttendance = useCallback(
    (eventId: string, slotId: string) => {
      setAttendedByEvent((prev) => ({ ...(prev ?? {}), [eventId]: slotId }));
      clearUserRsvp(eventId);
    },
    [clearUserRsvp],
  );

  const handleRSVP = async (
    eventId: string,
    slotId: string,
    action: "rsvp" | "cancel" | "switch",
    answers?: EventQuestionAnswers,
    questions?: EventQuestion[],
  ) => {
    if (!User?.id) {
      setLoginModalContext("Sign in to RSVP for this event");
      setShowLoginModal(true);
      return false;
    }

    const error = await editRSVP(eventId, slotId, action);
    if (error) {
      console.error(error.message);
      DisplayToast(
        error.message ||
          (action === "cancel" ? "Unable to remove RSVP" : "Unable to RSVP for this slot"),
        "error",
      );
      return false;
    }

    if (action === "rsvp" && answers && questions?.length) {
      const saveError = await saveEventQuestionAnswers(eventId, User.id, questions, answers);
      if (saveError) {
        DisplayToast(saveError.message ?? "Registered, but answers could not be saved", "error");
      }
    }

    setRsvpByEvent((prev) => {
      const next = { ...(prev ?? {}) };
      if (action === "cancel") {
        delete next[eventId];
      } else {
        next[eventId] = slotId;
      }
      return next;
    });
    await refreshEventView(eventId);
    DisplayToast(
      action === "cancel"
        ? "Succesfully removed RSVP"
        : action === "switch"
          ? "Succesfully switched time slot. An updated confirmation email is on the way."
          : "Succesfully RSVP'd. A confirmation email is on the way.",
      "success",
    );
    return true;
  };

  const handleAttendance = async (
    eventId: string,
    slotId?: string,
    answers?: EventQuestionAnswers,
    questions?: EventQuestion[],
  ) => {
    if (!User?.id) {
      setLoginModalContext("Sign in to check in for this event");
      setShowLoginModal(true);
      return false;
    }

    const userInput = prompt("Please enter password:", "password");
    if (!userInput) return false;

    const error = await logAttendance(eventId, User.id, userInput, slotId);
    if (error) {
      console.error(error.message);
      DisplayToast(error.message || "Error logging attendance", "error");
      return false;
    }

    if (answers && questions?.length) {
      const saveError = await saveEventQuestionAnswers(eventId, User.id, questions, answers);
      if (saveError) {
        DisplayToast(saveError.message ?? "Checked in, but answers could not be saved", "error");
      }
    }

    setAttendedByEvent((prev) => ({
      ...(prev ?? {}),
      [eventId]: slotId ?? "",
    }));
    clearUserRsvp(eventId);
    await refreshEventView(eventId);
    DisplayToast("Succesfully logged attendance", "success");

    const event = data?.find((row) => String(row.id) === String(eventId));
    if (event?.as_funding && onAsAttendanceForm) {
      const expectedGrad = await fetchUserExpectedGrad(User.id);
      onAsAttendanceForm(
        buildAsAttendanceFormUrl({
          foodProvided: event.food_provided,
          expectedGrad,
        }),
      );
    }
    return true;
  };

  return {
    data,
    People,
    isLoading,
    isLoadingRemaining,
    tagFilters,
    gradYears,
    rsvpByEvent,
    attendedByEvent,
    handleAttendance,
    handleRSVP,
    setTagFilters,
    setSearch,
    orgFilters,
    setOrgFilters,
    typeFilters,
    setTypeFilters,
    orgs,
    internalFilter,
    setInternalFilter,
    sortMethod,
    setSortMethod,
    fetchData,
    refreshEventView,
    applyUserRsvp,
    applyUserAttendance,
    activeOrgName,
  };
}

export interface BulletinContextProps {
  data: Event[] | undefined;
  People: Member[] | undefined;
  isLoading?: boolean;
  isLoadingRemaining?: boolean;
  tagFilters: string[];
  gradYears: string[];
  rsvpByEvent: Record<string, string> | null;
  attendedByEvent: Record<string, string> | null;
  handleAttendance: (
    eventId: string,
    slotId?: string,
    answers?: EventQuestionAnswers,
    questions?: EventQuestion[],
  ) => Promise<boolean | void> | void;
  handleRSVP: (
    eventId: string,
    slotId: string,
    action: "rsvp" | "cancel" | "switch",
    answers?: EventQuestionAnswers,
    questions?: EventQuestion[],
  ) => Promise<boolean | void> | void;
  promptRegistrationQuestions?: (options: {
    questions: EventQuestion[];
    initialAnswers?: EventQuestionAnswers;
    submitLabel?: string;
    onSubmit: (answers: EventQuestionAnswers) => Promise<void>;
  }) => void;
  setTagFilters: (tags: string[]) => void;
  setSearch: (search: string) => void;
  orgFilters: string[];
  setOrgFilters: (orgs: string[]) => void;
  typeFilters: string[];
  setTypeFilters: (types: string[]) => void;
  orgs: string[];
  internalFilter: boolean;
  setInternalFilter: (value: boolean) => void;
  sortMethod: string;
  setSortMethod: (sortMethod: string) => void;
  portalMode: PortalMode;
  setPortalMode: (mode: PortalMode) => void;
  eventTimeFilter?: "current" | "past";
  forumMode?: boolean;
  openEditModal?: (event: Event) => void;
  showEditModal?: boolean;
  setShowEditModal?: (show: boolean) => void;
  isSuperOrg?: boolean;
  activeOrgName?: string;
  qrBanner?: { type: "success" | "info" | "error"; message: string } | null;
}

export const BulletinContext = createContext<BulletinContextProps>({
  data: [],
  People: [],
  isLoading: false,
  tagFilters: [],
  gradYears: [],
  rsvpByEvent: {},
  attendedByEvent: {},
  handleAttendance: () => {},
  handleRSVP: () => {},
  promptRegistrationQuestions: () => {},
  setTagFilters: () => {},
  setSearch: () => {},
  orgFilters: [],
  setOrgFilters: () => {},
  typeFilters: [],
  setTypeFilters: () => {},
  orgs: [],
  internalFilter: false,
  setInternalFilter: () => {},
  sortMethod: "",
  setSortMethod: () => {},
  portalMode: "events",
  setPortalMode: () => {},
  eventTimeFilter: "current",
  forumMode: false,
  openEditModal: () => {},
  showEditModal: false,
  setShowEditModal: () => {},
  isSuperOrg: false,
  activeOrgName: "",
  qrBanner: null,
} as BulletinContextProps);
