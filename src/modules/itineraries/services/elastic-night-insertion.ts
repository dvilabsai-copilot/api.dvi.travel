/** Find the last consecutive overnight at the selected destination. Never
 * extend a later return to the same city or the terminal departure itself. */
export type NightInsertionRow = {
  itinerary_route_ID: number; itinerary_route_date: Date | null;
  no_of_days: number; location_name: string | null; next_visiting_location: string | null;
};
type NightPlanDates = {
  trip_start_date_and_time: Date | null; trip_end_date_and_time: Date | null;
  no_of_nights: number; no_of_days: number;
};
export const dateKey = (date: Date) => date.toISOString().slice(0, 10);
export const nextDate = (date: Date) => new Date(date.getTime() + 86_400_000);

export function selectedNightInsertion(plan: NightPlanDates, rows: NightInsertionRow[], routeId: number,
  cityKey: (value: string) => string) {
  const start = plan.trip_start_date_and_time, end = plan.trip_end_date_and_time;
  const selected = rows.findIndex(row => row.itinerary_route_ID === routeId);
  if (!start || !end || selected < 0 || selected >= rows.length - 1 ||
      rows.length >= 31 || rows.length !== plan.no_of_nights + 1 || rows.length !== plan.no_of_days ||
      rows.some((row, index) => !row.location_name || !row.next_visiting_location || !row.itinerary_route_date ||
        row.no_of_days !== index + 1 ||
        dateKey(row.itinerary_route_date) !== dateKey(new Date(Date.parse(dateKey(start)) + index * 86_400_000))) ||
      dateKey(rows.at(-1)!.itinerary_route_date!) !== dateKey(end)) return;
  const city = rows[selected].next_visiting_location!;
  const key = cityKey(city);
  if (!key) return;
  let index = selected + 1;
  while (index < rows.length - 1 && cityKey(rows[index].location_name!) === key &&
    cityKey(rows[index].next_visiting_location!) === key) index++;
  if (cityKey(rows[index].location_name!) !== key) return;
  return { index, city, date: dateKey(rows[index].itinerary_route_date!), terminal: index === rows.length - 1 };
}

export function proposedNightRows(rows: NightInsertionRow[], insertion: NonNullable<ReturnType<typeof selectedNightInsertion>>) {
  const { index, city, date } = insertion;
  return [
    ...rows.slice(0, index).map(row => ({ day: row.no_of_days, date: dateKey(row.itinerary_route_date!),
      from: row.location_name!, to: row.next_visiting_location! })),
    { day: index + 1, date, from: city, to: city, added: true as const },
    ...rows.slice(index).map(row => ({ day: row.no_of_days + 1, date: dateKey(nextDate(row.itinerary_route_date!)),
      from: row.location_name!, to: row.next_visiting_location! })),
  ];
}
