import { useContext, useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import UserContext from "@lib/UserContext";
import { BulletinContext } from "@lib/hooks/useBulletin";
import { buildAsAttendanceFormUrl } from "@lib/asAttendanceForm";
import type { Event } from "@lib/constants";
import { fetchUserExpectedGrad } from "@services/user";

function AttendanceFormCard({ event, userId }: { event: Event; userId: string }) {
  const [expectedGrad, setExpectedGrad] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchUserExpectedGrad(userId)
      .then((year) => {
        if (!cancelled) setExpectedGrad(year);
      })
      .catch((error) => {
        console.error("Could not load graduation year for AS attendance form", error);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const url = buildAsAttendanceFormUrl({
    foodProvided: event.food_provided,
    expectedGrad,
  });

  return (
    <section
      aria-label="AS attendance form"
      className="flex flex-col gap-3 rounded-2xl border border-brand-100 bg-brand-50 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div>
        <h2 className="text-sm font-semibold text-navy-900">AS attendance form</h2>
        <p className="mt-1 text-sm text-ink-secondary">
          Please complete this form to finish checking in to this AS-funded event.
        </p>
      </div>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-navy-900 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-navy-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2"
      >
        Open AS attendance form
        <ExternalLink className="h-4 w-4" aria-hidden="true" />
      </a>
    </section>
  );
}

export default function AsAttendanceFormLink({ event }: { event: Event }) {
  const { User } = useContext(UserContext);
  const { attendedByEvent } = useContext(BulletinContext);
  const eventId = String(event.id);
  const attended =
    attendedByEvent != null &&
    Object.prototype.hasOwnProperty.call(attendedByEvent, eventId);

  if (!User?.id || !event.as_funding || !attended) return null;

  return (
    <AttendanceFormCard
      key={`${User.id}:${eventId}`}
      event={event}
      userId={User.id}
    />
  );
}
