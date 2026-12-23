import { getAcademicYearOfDate } from "./ay.js";
import { getLoadedDashboardData } from "./utilities.js";

export function getEventsInAcademicYear(academicYear) {
  return getLoadedDashboardData().events.filter(
    (eventRecord) =>
      eventRecord.date && getAcademicYearOfDate(eventRecord.date) === academicYear,
  );
}
