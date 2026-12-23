/*
  REPORTS & ANALYTICS PAGE
  ------------------------
  Builds the "Reports & Analytics" page for the academic year chosen in the top bar.
    - officers + events -> loaded by dashboard.js (read through utilities.js)
    - academic.js       -> events in the selected academic year

  Every chart is drawn as HTML or SVG and takes its colours from CSS variables in
  dashboard-theme.css, so the charts follow the light/dark theme automatically.
  The page can be printed or downloaded as a CSV file.
*/
import {
  academicYearSelection,
  formatAcademicYearLabel,
  getOfficerSeatsForAcademicYear,
  OFFICE_ORDER,
  getPositionTitleRank,
} from "./ay.js";
import { getEventsInAcademicYear } from "./academic.js";
import {
  escapeHtml,
  getElementById,
  getLoadedDashboardData,
  downloadCsvFile,
} from "./utilities.js";

// ==========================================
// SETTINGS
// ==========================================

// Offices shown in the "Officers per office" chart, in the fixed organization order.
const REPORT_OFFICE_NAMES = OFFICE_ORDER;

// Number of CSS colour slots available for donut-chart segments (see .donut-segment-N in the CSS).
const DONUT_COLOR_SLOT_COUNT = 5;

// Rows collected while the page is drawn; they become the CSV download.
const csvExportRows = [];

/**
 * Remembers one value so it appears in the CSV download.
 *
 * @param {string} sectionName - The report section, for example "Program".
 * @param {string} rowLabel - The label of the value.
 * @param {*} rowValue - The number or text.
 */
function addCsvRow(sectionName, rowLabel, rowValue) {
  csvExportRows.push([sectionName, rowLabel, rowValue]);
}

// ==========================================
// CHART BUILDERS
// ==========================================

/**
 * Builds horizontal bars, one per item. The longest bar fills the row.
 *
 * @param {string} sectionName - Name used in the CSV download.
 * @param {Array<[string, number]>} labelValuePairs - [label, number] for every bar.
 * @returns {string} HTML for the bars.
 */
function buildHorizontalBars(sectionName, labelValuePairs) {
  // Never divide by zero when every value is 0.
  const largestValue = Math.max(1, ...labelValuePairs.map(([, itemValue]) => itemValue));

  return (
    labelValuePairs
      .map(([itemLabel, itemValue]) => {
        addCsvRow(sectionName, itemLabel, itemValue);
        const widthPercent = (itemValue / largestValue) * 100;
        return `<div class="bar-row${itemValue ? "" : " vacant"}" data-tip="${escapeHtml(itemLabel)}: ${itemValue}"><span>${escapeHtml(itemLabel)}</span><div><b style="width:${widthPercent}%"></b></div><em>${itemValue}</em></div>`;
      })
      .join("") || '<p class="empty-line">No data.</p>'
  );
}

/**
 * Builds the "events per month" column chart for one academic year.
 * Months run August -> July and use three-letter names (Aug, Sep, ...).
 *
 * @param {string} sectionName - Name used in the CSV download.
 * @param {Array<[string, number]>} monthCounts - [three-letter month, number of events] for 12 months.
 * @returns {string} HTML for the chart.
 */
function buildMonthlyColumnChart(sectionName, monthCounts) {
  const largestCount = Math.max(1, ...monthCounts.map(([, eventCount]) => eventCount));
  const columns = monthCounts
    .map(([monthName, eventCount]) => {
      addCsvRow(sectionName, monthName, eventCount);
      return `<div data-tip="${monthName}: ${eventCount} event${eventCount === 1 ? "" : "s"}"><b style="--v:${eventCount / largestCount}" data-n="${eventCount || ""}"></b><i>${monthName}</i></div>`;
    })
    .join("");
  return `<div class="months">${columns}</div>`;
}

// ==========================================
// DATA PREPARATION
// ==========================================

/**
 * Counts events in each month of an academic year (August to July).
 *
 * @param {object[]} eventsInYear - Events that belong to the academic year.
 * @param {string} academicYear - For example "2026-2027".
 * @returns {Array<[string, number]>} Twelve [month name, count] pairs in academic-year order.
 */
function countEventsPerMonth(eventsInYear, academicYear) {
  return Array.from({ length: 12 }, (_unusedItem, monthOffset) => {
    // monthOffset 0 = August (month 8) ... 11 = July (month 7).
    const calendarMonth = ((7 + monthOffset) % 12) + 1;
    // January-July belong to the second calendar year of the academic year.
    const calendarYear = Number(academicYear.slice(0, 4)) + (calendarMonth < 8 ? 1 : 0);
    const monthKey = `${calendarYear}-${String(calendarMonth).padStart(2, "0")}`;
    const shortMonthName = new Date(`${monthKey}-01T12:00:00`).toLocaleDateString("en-US", { month: "short" });
    return [shortMonthName, eventsInYear.filter((eventRecord) => eventRecord.date.startsWith(monthKey)).length];
  });
}

// ==========================================
// PAGE RENDERING
// ==========================================

/**
 * Draws the whole Reports & Analytics page.
 * Does nothing while the page is hidden, so it costs nothing on other pages.
 */
export function renderReports() {
  const reportsView = getElementById("reports-view");
  if (!reportsView || reportsView.hidden) return;

  // Start the CSV list again so repeated drawing does not duplicate rows.
  csvExportRows.length = 0;

  const selectedAcademicYear = academicYearSelection.selected;
  const { officers: officerRecords } = getLoadedDashboardData();
  const eventsInYear = getEventsInAcademicYear(selectedAcademicYear);
  // Officers: unique people per office for the selected year (advisers excluded).
  const studentOfficerSeats = getOfficerSeatsForAcademicYear(officerRecords, selectedAcademicYear).filter(
    (seat) => !seat.isAdviser,
  );
  const officerCountsByOffice = REPORT_OFFICE_NAMES.map((officeName) => [
    officeName,
    new Set(studentOfficerSeats.filter((seat) => seat.position.office === officeName).map((seat) => seat.officer.id)).size,
  ]);

  // Every published assignment of every year, with Director first, then Assistant Director, then the rest.
  const assignmentHistory = officerRecords
    .filter((officer) => officer.status === "published")
    .flatMap((officer) =>
      (officer.positions ?? []).filter((position) => position.year).map((position) => ({ name: officer.name, ...position })),
    )
    .sort(
      (firstAssignment, secondAssignment) =>
        secondAssignment.year.localeCompare(firstAssignment.year) ||
        OFFICE_ORDER.indexOf(firstAssignment.office) - OFFICE_ORDER.indexOf(secondAssignment.office) ||
        getPositionTitleRank(firstAssignment.title) - getPositionTitleRank(secondAssignment.title) ||
        String(firstAssignment.name).localeCompare(String(secondAssignment.name)),
    );

  const assignmentRows =
    assignmentHistory
      .map((assignment) => {
        addCsvRow("Assignments", `${assignment.year} ${assignment.office} ${assignment.title}`, assignment.name);
        return `<tr><td data-label="A.Y.">${escapeHtml(assignment.year)}</td><td data-label="Office">${escapeHtml(assignment.office)}</td><td data-label="Position">${escapeHtml(assignment.title)}</td><td data-label="Officer">${escapeHtml(assignment.name)}</td></tr>`;
      })
      .join("") || '<tr><td colspan="4" class="empty-cell">No published assignments.</td></tr>';

  const vacantOfficeNames = officerCountsByOffice.filter(([, officerCount]) => !officerCount).map(([officeName]) => officeName);

  reportsView.innerHTML = `
    <div class="page-head">
      <div>
        <div class="eyebrow">Analytics</div>
        <h1>Reports &amp; Analytics</h1>
        <p class="subtitle">${formatAcademicYearLabel(selectedAcademicYear)} · change the year from the top bar.</p>
      </div>
      <div class="m-actions no-print">
        <button class="button button-light" id="rp-print"><i data-icon="printer"></i> Print</button>
        <button class="button button-primary" id="rp-csv"><i data-icon="download"></i> Download CSV</button>
      </div>
    </div>

    <h2 class="rp-h">Officers</h2>
    <div class="rp-grid">
      <section class="chart-card"><h3>Officers per office</h3>${buildHorizontalBars("Officers per office", officerCountsByOffice)}<p class="chart-note">Vacant offices: ${vacantOfficeNames.join(", ") || "none"}</p></section>
      <section class="chart-card chart-card-wide"><h3>Historical assignments</h3><div class="table-wrap rp-scroll"><table class="m-table"><thead><tr><th>A.Y.</th><th>Office</th><th>Position</th><th>Officer</th></tr></thead><tbody>${assignmentRows}</tbody></table></div></section>
    </div>

    <h2 class="rp-h">Events</h2>
    <div class="rp-grid">
      <section class="chart-card"><h3>Events per month</h3>${buildMonthlyColumnChart("Events per month", countEventsPerMonth(eventsInYear, selectedAcademicYear))}</section>
    </div>`;
}

// ==========================================
// PRINT, CSV DOWNLOAD AND REFRESH
// ==========================================

// The Print and Download buttons are created each time the page is drawn, so one
// listener on the whole document handles them (event delegation).
document.addEventListener("click", (clickEvent) => {
  if (clickEvent.target.closest("#rp-print")) {
    window.print();
  }
  if (clickEvent.target.closest("#rp-csv")) {
    downloadCsvFile(`report-${academicYearSelection.selected}.csv`, [
      ["Section", "Label", "Value"],
      ...csvExportRows,
    ]);
  }
});

// Redraw whenever the data, the selected year or the visible page changes.
// "setTimeout" waits one moment so dashboard.js has finished showing/hiding sections first.
["sbg:data", "sbg:ay", "sbg:navigate"].forEach((eventName) =>
  document.addEventListener(eventName, () => setTimeout(renderReports)),
);
